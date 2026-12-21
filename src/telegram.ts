// Owner alerts on Telegram: message formatting, buttons, API calls, webhook parsing.
import { OWNER_ACTIONS, type LeadRow, type OwnerAction } from "./db";
import { escapeHtml, pestLabel } from "./html";

// ---------- Formatting (pure) ----------

export type ReplyStatus =
  | { kind: "sent" }
  | { kind: "failed"; reason: string }
  | { kind: "skipped_unverified" }
  | { kind: "unknown" }; // re-rendered from the DB after a button press

export type AlertLead = Pick<
  LeadRow,
  "id" | "name" | "email" | "phone" | "postcode" | "pest" | "message" | "source" | "status" | "verified"
>;

const STATUS_LABEL: Record<string, string> = {
  new: "🆕 New",
  replied: "💬 Replied",
  booked: "✅ Booked",
  lost: "❌ Lost",
  unsubscribed: "🚫 Unsubscribed",
};

function replyLine(r: ReplyStatus): string {
  switch (r.kind) {
    case "sent":
      return "✉️ Instant reply: sent";
    case "failed":
      return `⚠️ Instant reply: <b>FAILED</b> — ${escapeHtml(r.reason)}`;
    case "skipped_unverified":
      return "⏸ Instant reply: skipped (unverified)";
    case "unknown":
      return "";
  }
}

/** Alert text in Telegram HTML. Every customer-supplied value is escaped. */
export function formatLeadAlert(lead: AlertLead, reply: ReplyStatus): string {
  const lines = [
    `<b>New lead — ${escapeHtml(pestLabel(lead.pest))}</b>`,
    "",
    `<b>Name:</b> ${escapeHtml(lead.name)}`,
    `<b>Postcode:</b> ${escapeHtml(lead.postcode)}`,
    `<b>Phone:</b> ${lead.phone ? escapeHtml(lead.phone) : "—"}`,
    `<b>Email:</b> ${escapeHtml(lead.email)}`,
  ];
  if (lead.message) lines.push(`<b>Message:</b> ${escapeHtml(lead.message)}`);
  if (lead.source) lines.push(`<b>Source:</b> ${escapeHtml(lead.source)}`);
  lines.push("");
  if (lead.verified === 0) {
    lines.push("⚠️ <b>UNVERIFIED</b> — spam check was unreachable. No automated emails will be sent; call if genuine.");
  }
  const r = replyLine(reply);
  if (r) lines.push(r);
  lines.push(`<b>Status:</b> ${STATUS_LABEL[lead.status] ?? escapeHtml(lead.status)}`);
  return lines.join("\n");
}

export function leadKeyboard(leadId: string) {
  return {
    inline_keyboard: [
      [
        { text: "💬 Replied", callback_data: `replied:${leadId}` },
        { text: "✅ Booked", callback_data: `booked:${leadId}` },
        { text: "❌ Lost", callback_data: `lost:${leadId}` },
      ],
    ],
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** "booked:<uuid>" -> { action, leadId }, or null for anything else. */
export function parseCallbackData(data: unknown): { action: OwnerAction; leadId: string } | null {
  if (typeof data !== "string") return null;
  const [action, leadId, ...rest] = data.split(":");
  if (rest.length || !action || !leadId) return null;
  if (!(OWNER_ACTIONS as readonly string[]).includes(action) || !UUID_RE.test(leadId)) return null;
  return { action: action as OwnerAction, leadId };
}

// ---------- API calls ----------

export type TgResult = { ok: true; result: unknown } | { ok: false; error: string };

/**
 * Calls a Telegram Bot API method. Never throws.
 * The token is part of the URL, so the URL is NEVER logged or returned.
 */
export async function tgCall(token: string, method: string, payload: unknown): Promise<TgResult> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
    if (!res.ok || !data.ok) {
      return { ok: false, error: `Telegram ${method} HTTP ${res.status}: ${data.description ?? "no description"}` };
    }
    return { ok: true, result: data.result };
  } catch (err) {
    return { ok: false, error: `Telegram ${method} request failed: ${err instanceof Error ? err.message : "unknown error"}` };
  }
}

export function sendLeadAlert(token: string, chatId: string, lead: AlertLead, reply: ReplyStatus) {
  return tgCall(token, "sendMessage", {
    chat_id: chatId,
    text: formatLeadAlert(lead, reply),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: leadKeyboard(lead.id),
  });
}

/** End of sequence: "No reply from {name} after 3 follow-ups." — with buttons so the lead can still be closed. */
export function formatNoReply(name: string): string {
  return `📭 No reply from ${escapeHtml(name)} after 3 follow-ups.`;
}

export function sendNoReplyAlert(token: string, chatId: string, leadId: string, name: string) {
  return tgCall(token, "sendMessage", {
    chat_id: chatId,
    text: formatNoReply(name),
    parse_mode: "HTML",
    reply_markup: leadKeyboard(leadId),
  });
}

export function sendPlainAlert(token: string, chatId: string, html: string) {
  return tgCall(token, "sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  });
}

// ---------- Webhook payload (only the parts we use) ----------

export interface TgCallbackQuery {
  id: string;
  from: { id: number };
  message?: { message_id: number; chat: { id: number } };
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  callback_query?: TgCallbackQuery;
}
