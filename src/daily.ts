// Daily 18:00 UK run: full sheet resync (self-heal) + one Telegram summary. Never twice a day.
import { claimDaily, dailyCounts, releaseDaily, type DailyCounts } from "./db";
import { hourInLondon } from "./followups";
import { resyncAll, type SheetResult } from "./sheet";
import { sendPlainAlert } from "./telegram";
import { londonDate, londonDayBounds, ukDayLabel } from "./time";

export const SUMMARY_HOUR = 18;
const KEY = "daily_summary";

export function formatDailySummary(day: string, c: DailyCounts, resync: SheetResult): string {
  const sheet = !resync.ok ? "⚠️ failed (see logs)" : resync.skipped ? "— not configured" : "✅ resynced";
  return [
    `📊 <b>Daily summary — ${day}</b>`,
    "",
    `🆕 New today: ${c.newToday}`,
    `✅ Booked today: ${c.bookedToday}`,
    `❌ Lost today: ${c.lostToday}`,
    `🚫 Unsubscribed today: ${c.unsubscribedToday}`,
    `⏳ Waiting (still open): ${c.open} — ${c.followupsPending} with follow-ups pending`,
    "",
    `Sheet: ${sheet}`,
  ].join("\n");
}

export type SummaryOutcome = "not-time" | "already-sent" | "sent" | "send-failed";

/**
 * Runs from the hourly cron. From 18:00 London (until midnight) it claims today once;
 * if the Telegram message fails, the claim is released so the next hour retries.
 */
export async function maybeDailySummary(env: Env, now: Date): Promise<SummaryOutcome> {
  if (hourInLondon(now) < SUMMARY_HOUR) return "not-time";

  const day = londonDate(now);
  if (!(await claimDaily(env.DB, KEY, day, now.toISOString()))) return "already-sent";

  const resync = await resyncAll(env);
  const { start, end } = londonDayBounds(now);
  const counts = await dailyCounts(env.DB, start, end);

  const r = await sendPlainAlert(env.TELEGRAM_TOKEN, env.OWNER_CHAT_ID, formatDailySummary(ukDayLabel(now), counts, resync));
  if (!r.ok) {
    console.error(`Daily summary not sent, will retry next hour: ${r.error}`);
    await releaseDaily(env.DB, KEY, day);
    return "send-failed";
  }
  return "sent";
}
