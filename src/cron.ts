// Cron job: send due follow-ups (templates 2–4).
// Flow per lead: claim (DB) -> send (Resend) -> success: reset failures | failure: undo claim, retry or give up.
import { alertError } from "./alerts";
import { maybeDailySummary } from "./daily";
import { claimFollowup, findDueLeads, followupFailed, followupSucceeded, type DueLead } from "./db";
import { syncLeads } from "./sheet";
import { followupEmail, sendEmail, threadHeaders } from "./email";
import {
  isSendingHours,
  isTrue,
  MAX_FOLLOWUPS,
  MAX_RETRIES,
  nextFollowupAt,
  parseUnit,
  retryAt,
  type FollowupUnit,
} from "./followups";
import { escapeHtml } from "./html";
import { unsubUrl } from "./notify";
import { sendNoReplyAlert, sendPlainAlert } from "./telegram";

/**
 * Max leads per run. Free plan: ~50 subrequests and 50 D1 queries per invocation;
 * each lead costs ~1 email + ~3 queries (+1 Telegram at the end). Leftovers wait an hour.
 */
export const BATCH_LIMIT = 10;

export interface RunSummary {
  quietHours: boolean;
  due: number;
  sent: number;
  retrying: number;
  gaveUp: number;
  skipped: number; // lost the claim (another run got it, or status changed)
  touched: string[]; // lead ids whose row changed -> synced to the sheet in one request
}

/** Everything the hourly cron does. Each part is isolated so one failure can't stop the others. */
export async function runCron(env: Env, now: Date): Promise<void> {
  try {
    const s = await processFollowups(env, now);
    if (s.touched.length) await syncLeads(env, s.touched); // one batched request
  } catch (err) {
    const msg = `Follow-up run failed: ${err instanceof Error ? err.message : "unknown error"}`;
    console.error(msg);
    await alertError(env, "cron", msg);
  }
  try {
    await maybeDailySummary(env, now);
  } catch (err) {
    const msg = `Daily summary failed: ${err instanceof Error ? err.message : "unknown error"}`;
    console.error(msg);
    await alertError(env, "cron", msg);
  }
}

export async function processFollowups(env: Env, now: Date): Promise<RunSummary> {
  const summary: RunSummary = { quietHours: false, due: 0, sent: 0, retrying: 0, gaveUp: 0, skipped: 0, touched: [] };

  if (!isTrue(env.IGNORE_QUIET_HOURS) && !isSendingHours(now)) {
    summary.quietHours = true;
    return summary;
  }

  const unit = parseUnit(env.FOLLOWUP_UNIT);
  const due = await findDueLeads(env.DB, now.toISOString(), BATCH_LIMIT);
  summary.due = due.length;

  // One at a time: keeps us well inside the per-invocation limits.
  for (const lead of due) {
    try {
      const outcome = await processOne(env, lead, unit, now);
      summary[outcome]++;
      if (outcome !== "skipped") summary.touched.push(lead.id);
    } catch (err) {
      console.error(`Follow-up for lead ${lead.id} crashed:`, err instanceof Error ? err.message : err);
    }
  }

  if (summary.due) console.log(`Follow-ups: ${JSON.stringify({ ...summary, touched: summary.touched.length })}`);
  return summary;
}

async function processOne(
  env: Env,
  lead: DueLead,
  unit: FollowupUnit,
  now: Date,
): Promise<"sent" | "retrying" | "gaveUp" | "skipped"> {
  const sentSoFar = lead.followups_sent;
  const step = (sentSoFar + 1) as 1 | 2 | 3;
  const nowIso = now.toISOString();

  // 1. Claim before sending. Lost the race (or owner pressed a button)? Do nothing.
  const next = nextFollowupAt(lead.created_at, step, unit, now);
  if (!(await claimFollowup(env.DB, lead.id, sentSoFar, next, nowIso))) return "skipped";

  // 2. Send, as a reply in the same thread as the instant reply.
  const base = env.PUBLIC_BASE_URL;
  const url = unsubUrl(base, lead.unsub_token);
  const result = await sendEmail({
    apiKey: env.RESEND_API_KEY,
    from: env.FROM_EMAIL,
    replyTo: env.REPLY_TO,
    to: lead.email,
    content: followupEmail({
      step,
      name: lead.name,
      pest: lead.pest,
      businessName: env.BUSINESS_NAME,
      unsubUrl: url,
      bookUrl: `${base.replace(/\/+$/, "")}/?utm_source=followup${step}`,
    }),
    unsubUrl: url,
    idempotencyKey: `followup-${step}-${lead.id}`, // same key on retries -> Resend never sends twice
    extraHeaders: threadHeaders(lead.reply_message_id),
  });

  // 3a. Success: clear failures; after the last one, tell the owner.
  if (result.ok) {
    await followupSucceeded(env.DB, lead.id, step);
    if (step === MAX_FOLLOWUPS) {
      const r = await sendNoReplyAlert(env.TELEGRAM_TOKEN, env.OWNER_CHAT_ID, lead.id, lead.name);
      if (!r.ok) console.error(`No-reply alert failed for lead ${lead.id}: ${r.error}`);
    }
    return "sent";
  }

  // 3b. Failure: undo the claim. Retry (max 2 times), then give up and tell the owner once.
  const failures = lead.followup_failures + 1;
  if (failures <= MAX_RETRIES) {
    console.error(`Follow-up ${step} for lead ${lead.id} failed (attempt ${failures}), will retry: ${result.error}`);
    await followupFailed(env.DB, lead.id, sentSoFar, retryAt(now, unit), nowIso);
    return "retrying";
  }

  console.error(`Follow-up ${step} for lead ${lead.id} failed ${failures} times, giving up: ${result.error}`);
  await followupFailed(env.DB, lead.id, sentSoFar, null, nowIso);
  const alert = await sendPlainAlert(
    env.TELEGRAM_TOKEN,
    env.OWNER_CHAT_ID,
    `⚠️ Gave up on follow-up ${step} to <b>${escapeHtml(lead.name)}</b> (${escapeHtml(lead.email)}) after ${failures} attempts. ` +
      `No more automated emails for this lead.\n\nLast error: ${escapeHtml(result.error)}`,
  );
  if (!alert.ok) console.error(`Give-up alert failed for lead ${lead.id}: ${alert.error}`);
  return "gaveUp";
}
