// Follow-up schedule + quiet-hours logic. Pure functions — no DB, no network.

export type FollowupUnit = "days" | "minutes";

const UNIT_MS: Record<FollowupUnit, number> = {
  days: 24 * 60 * 60 * 1000,
  minutes: 60 * 1000,
};

/** Follow-up n (1..3) is due this many units after the lead was created. */
export const FOLLOWUP_OFFSETS = [2, 5, 10] as const;
export const MAX_FOLLOWUPS = FOLLOWUP_OFFSETS.length;
/** Retries per follow-up after the first failed attempt (so 3 attempts in total). */
export const MAX_RETRIES = 2;

/** Anything other than "minutes" means production behaviour (days). */
export function parseUnit(raw: string | undefined): FollowupUnit {
  return raw === "minutes" ? "minutes" : "days";
}

export function isTrue(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "true";
}

/** Follow-up 1 is due 2 units after the lead was created. */
export function firstFollowupAt(createdAtIso: string, unit: FollowupUnit): string {
  return new Date(Date.parse(createdAtIso) + FOLLOWUP_OFFSETS[0] * UNIT_MS[unit]).toISOString();
}

/**
 * When the NEXT follow-up is due, after `sentSoFar` follow-ups have gone out.
 * - null once all 3 are sent (sequence ends).
 * - Normally created + 2/5/10 units. But if quiet hours delayed this one, the next
 *   is pushed to at least 1 unit from now, so two never go out back to back.
 */
export function nextFollowupAt(createdAtIso: string, sentSoFar: number, unit: FollowupUnit, now: Date): string | null {
  if (sentSoFar >= MAX_FOLLOWUPS) return null;
  const offset = FOLLOWUP_OFFSETS[sentSoFar]!;
  const scheduled = Date.parse(createdAtIso) + offset * UNIT_MS[unit];
  const earliest = now.getTime() + UNIT_MS[unit];
  return new Date(Math.max(scheduled, earliest)).toISOString();
}

/**
 * When to retry a failed send: 1 hour (days mode) / 1 minute (minutes mode).
 * Deliberately well under Resend's 24-hour idempotency-key window, so a retry of an
 * email that actually did go out is de-duplicated by Resend rather than sent twice.
 */
export function retryAt(now: Date, unit: FollowupUnit): string {
  const delay = unit === "days" ? 60 * 60 * 1000 : 60 * 1000;
  return new Date(now.getTime() + delay).toISOString();
}

const londonHour = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "numeric",
  hourCycle: "h23",
});

/** Hour of day (0–23) in London — handles GMT/BST automatically. */
export function hourInLondon(now: Date): number {
  return Number(londonHour.formatToParts(now).find((p) => p.type === "hour")!.value);
}

/** Emails only go out 09:00–17:59 UK time. */
export function isSendingHours(now: Date): boolean {
  const h = hourInLondon(now);
  return h >= 9 && h < 18;
}
