// Owner error alerts on Telegram — at most ONE per error type per hour (the rest are only logged).
// Not used for alerts that carry a specific customer's details (those must always go out).
import { claimRateLimit } from "./db";
import { escapeHtml } from "./html";
import { sendPlainAlert } from "./telegram";

export const ALERT_WINDOW_MS = 60 * 60 * 1000;

export type ErrorType = "sheet_sync" | "cron" | "webhook" | "unsubscribe";

export async function alertError(env: Env, type: ErrorType, message: string, now = new Date()): Promise<void> {
  try {
    if (!(await claimRateLimit(env.DB, `alert:${type}`, now, ALERT_WINDOW_MS))) {
      console.warn(`Alert "${type}" suppressed (already alerted in the last hour): ${message}`);
      return;
    }
    const r = await sendPlainAlert(
      env.TELEGRAM_TOKEN,
      env.OWNER_CHAT_ID,
      `⚠️ <b>Problem: ${escapeHtml(type)}</b>\n${escapeHtml(message)}\n\n<i>Further "${escapeHtml(type)}" alerts are muted for 1 hour; check the logs.</i>`,
    );
    if (!r.ok) console.error(`Error alert "${type}" could not be sent: ${r.error}`);
  } catch (err) {
    console.error(`Error alert "${type}" failed:`, err instanceof Error ? err.message : err);
  }
}
