import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { alertError } from "./alerts";
import { secretEquals } from "./auth";
import { runCron } from "./cron";
import { resyncAll, syncLeads } from "./sheet";
import { findByUnsubToken, insertLead, listLeads, setOwnerStatus, unsubscribe, type LeadRow } from "./db";
import { firstFollowupAt, parseUnit } from "./followups";
import { escapeHtml, pestLabel } from "./html";
import { notifyNewLead } from "./notify";
import { unsubAlreadyPage, unsubConfirmPage, unsubDonePage, unsubErrorPage, unsubInvalidPage } from "./pages";
import {
  formatLeadAlert,
  leadKeyboard,
  parseCallbackData,
  sendPlainAlert,
  tgCall,
  type ReplyStatus,
  type TgUpdate,
} from "./telegram";
import { verifyTurnstile } from "./turnstile";
import { normaliseSource, validateLead } from "./validate";

// `Env` is generated from wrangler.toml + .dev.vars by `npm run types` (worker-configuration.d.ts).
type AppEnv = { Bindings: Env };
const app = new Hono<AppEnv>();

// Not exported: the entry module may only export handlers/classes, or workerd refuses to start.
const MAX_BODY_BYTES = 10 * 1024;
const THANK_YOU = "Thanks! We've got your request and will be in touch within 1 working day.";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Base URL for links in emails: the configured one, else wherever this request arrived. */
function baseUrl(c: Context<AppEnv>): string {
  return c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin;
}

// Health check (the form lives at "/", served from public/).
app.get("/health", (c) => c.text("ok"));

app.post(
  "/api/lead",
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ ok: false, errors: { form: "Request is too large." } }, 400),
  }),
  async (c) => {
    // 1. Parse JSON ourselves so bad JSON gets a clean 400, not a 500.
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return c.json({ ok: false, errors: { form: "Invalid JSON." } }, 400);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return c.json({ ok: false, errors: { form: "Invalid request body." } }, 400);
    }
    const input = body as Record<string, unknown>;

    // 2. Honeypot: humans never see this field. Pretend success, do nothing.
    if (typeof input.website === "string" && input.website.trim() !== "") {
      return c.json({ ok: true, message: THANK_YOU });
    }

    // 3. Validate before Turnstile, so junk never costs an API call.
    const result = validateLead(input);
    if (!result.ok) return c.json({ ok: false, errors: result.errors }, 400);

    // 4. Turnstile: missing token is rejected without calling Cloudflare.
    const token = typeof input.turnstileToken === "string" ? input.turnstileToken : "";
    if (!token) {
      return c.json({ ok: false, errors: { turnstile: "Please complete the spam check." } }, 400);
    }
    const outcome = await verifyTurnstile(token, c.env.TURNSTILE_SECRET, c.req.header("CF-Connecting-IP"));
    if (outcome === "fail") {
      return c.json({ ok: false, errors: { turnstile: "Spam check failed. Please try again." } }, 400);
    }
    // "unreachable": keep the lead, but mark it unverified -> no automated emails at all.
    const verified = outcome === "pass";

    // 5. Save. A duplicate (same email + pest in the last 10 min) is a silent 200.
    const now = new Date().toISOString();
    const lead = { ...result.data, source: normaliseSource(input.source) };
    let saved;
    try {
      saved = await insertLead(c.env.DB, lead, {
        now,
        nextFollowupAt: verified ? firstFollowupAt(now, parseUnit(c.env.FOLLOWUP_UNIT)) : null,
        verified,
      });
    } catch (err) {
      console.error("D1 insert failed:", err instanceof Error ? err.message : err);
      // Don't lose the lead: send its details to the owner instead.
      c.executionCtx.waitUntil(alertUnsavedLead(c.env, lead));
      return c.json({ ok: false, errors: { form: "Sorry, something went wrong. Please call us." } }, 500);
    }

    // 6. Reply now; email + owner alert run in the background (customer doesn't wait).
    if (saved.inserted) {
      c.executionCtx.waitUntil(
        notifyNewLead(
          c.env,
          { ...lead, id: saved.id, unsubToken: saved.unsubToken, status: "new", verified: verified ? 1 : 0 },
          baseUrl(c),
        ),
      );
    } else {
      console.log("Duplicate lead ignored (same email + pest within 10 min)");
    }
    return c.json({ ok: true, message: THANK_YOU });
  },
);

async function alertUnsavedLead(env: Env, lead: { name: string; email: string; phone: string | null; postcode: string; pest: string }) {
  const html =
    `⚠️ <b>Lead NOT saved</b> (database error). No email was sent. Contact them directly:\n\n` +
    `<b>Name:</b> ${escapeHtml(lead.name)}\n<b>Email:</b> ${escapeHtml(lead.email)}\n` +
    `<b>Phone:</b> ${lead.phone ? escapeHtml(lead.phone) : "—"}\n<b>Postcode:</b> ${escapeHtml(lead.postcode)}\n` +
    `<b>Pest:</b> ${escapeHtml(pestLabel(lead.pest))}`;
  const r = await sendPlainAlert(env.TELEGRAM_TOKEN, env.OWNER_CHAT_ID, html);
  if (!r.ok) console.error(`Unsaved-lead alert failed: ${r.error}`);
}

// ---------- Telegram webhook: owner presses Replied / Booked / Lost ----------

function replyFromRow(lead: LeadRow): ReplyStatus {
  if (lead.verified === 0) return { kind: "skipped_unverified" };
  if (lead.reply_sent_at) return { kind: "sent" };
  return { kind: "failed", reason: "not sent" };
}

app.post("/telegram", async (c) => {
  // Only Telegram knows this secret (set via setWebhook). Constant-time compare.
  if (!(await secretEquals(c.req.header("X-Telegram-Bot-Api-Secret-Token"), c.env.TELEGRAM_WEBHOOK_SECRET))) {
    return c.text("Unauthorised", 401);
  }

  let update: TgUpdate;
  try {
    update = await c.req.json<TgUpdate>();
  } catch {
    return c.text("ok"); // 200 so Telegram doesn't keep retrying garbage
  }
  const cq = update.callback_query;
  if (!cq) return c.text("ok"); // plain messages etc. are ignored

  const tgToken = c.env.TELEGRAM_TOKEN;
  const answer = async (text: string) => {
    const r = await tgCall(tgToken, "answerCallbackQuery", { callback_query_id: cq.id, text });
    if (!r.ok) console.error(r.error);
  };

  // Only the owner's presses count (e.g. if the alert is ever forwarded to a group).
  if (String(cq.from?.id) !== c.env.OWNER_CHAT_ID.trim()) {
    console.warn(`Ignored button press from non-owner Telegram user ${cq.from?.id}`);
    await answer("Not allowed.");
    return c.text("ok");
  }

  const parsed = parseCallbackData(cq.data);
  if (!parsed) {
    await answer("Unknown button.");
    return c.text("ok");
  }

  try {
    const { lead, changed } = await setOwnerStatus(c.env.DB, parsed.leadId, parsed.action, new Date().toISOString());
    if (!lead) {
      await answer("Lead not found.");
      return c.text("ok");
    }
    await answer(changed ? `Marked as ${parsed.action}. Follow-ups stopped.` : "Customer unsubscribed — status unchanged.");

    // Re-draw the alert with the new status; buttons stay so a mis-tap can be corrected.
    if (cq.message) {
      const r = await tgCall(tgToken, "editMessageText", {
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: formatLeadAlert(lead, replyFromRow(lead)),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: leadKeyboard(lead.id),
      });
      // Pressing the same button twice gives "message is not modified": harmless.
      if (!r.ok && !r.error.includes("not modified")) console.error(r.error);
    }
    // Mirror the new status (awaited: Telegram doesn't mind, and the toast was already shown).
    await syncLeads(c.env, [lead.id]);
  } catch (err) {
    const msg = `Telegram button handling failed: ${err instanceof Error ? err.message : "unknown error"}`;
    console.error(msg);
    await answer("Something went wrong — please try again.");
    await alertError(c.env, "webhook", msg);
  }
  return c.text("ok");
});

// ---------- Unsubscribe: GET shows a confirm button, POST does it ----------
// (Mail scanners open every link in an email; a GET that unsubscribed would fire by itself.)

function unsubHeaders(c: Context<AppEnv>) {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer"); // the token is in the URL
}

app.get("/unsubscribe", async (c) => {
  unsubHeaders(c);
  const t = c.req.query("t") ?? "";
  if (!UUID_RE.test(t)) return c.html(unsubInvalidPage(), 404);
  const found = await findByUnsubToken(c.env.DB, t);
  if (!found.found) return c.html(unsubInvalidPage(), 404);
  if (found.alreadyUnsubscribed) return c.html(unsubAlreadyPage());
  return c.html(unsubConfirmPage(t));
});

// Handles our confirm button AND Gmail/Outlook one-click (RFC 8058) POSTs.
app.post("/unsubscribe", async (c) => {
  unsubHeaders(c);
  const t = c.req.query("t") ?? "";
  if (!UUID_RE.test(t)) return c.html(unsubInvalidPage(), 404);
  let leadId: string | null;
  try {
    leadId = await unsubscribe(c.env.DB, t, new Date().toISOString());
  } catch (err) {
    const msg = `Unsubscribe failed: ${err instanceof Error ? err.message : "unknown error"}`;
    console.error(msg);
    c.executionCtx.waitUntil(alertError(c.env, "unsubscribe", msg));
    return c.html(unsubErrorPage(), 500);
  }
  if (!leadId) return c.html(unsubInvalidPage(), 404);
  c.executionCtx.waitUntil(syncLeads(c.env, [leadId])); // page returns immediately
  return c.html(unsubDonePage());
});

// ---------- Admin ----------

app.get("/api/leads", async (c) => {
  if (!(await secretEquals(c.req.header("X-Admin-Key"), c.env.ADMIN_KEY))) {
    return c.json({ ok: false, error: "Unauthorised" }, 401);
  }
  const raw = Number.parseInt(c.req.query("limit") ?? "", 10);
  const limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 200) : 50;
  const leads = await listLeads(c.env.DB, limit);
  return c.json({ ok: true, count: leads.length, leads });
});

// Force a full D1 -> sheet resync (normally done by the 18:00 run).
app.post("/api/admin/resync", async (c) => {
  if (!(await secretEquals(c.req.header("X-Admin-Key"), c.env.ADMIN_KEY))) {
    return c.json({ ok: false, error: "Unauthorised" }, 401);
  }
  const r = await resyncAll(c.env);
  return c.json(r, r.ok ? 200 : 502);
});

export default {
  fetch: app.fetch,
  // Cron (hourly in production): follow-ups + sheet sync, and from 18:00 UK the daily
  // resync + summary. Uses the trigger's own time, so a delayed run behaves as scheduled.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runCron(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
