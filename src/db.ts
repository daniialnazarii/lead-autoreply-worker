// D1 queries. Parameterised only (.prepare().bind()), never string-built SQL.
import type { LeadInput } from "./validate";

export const DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export const OWNER_ACTIONS = ["replied", "booked", "lost"] as const;
export type OwnerAction = (typeof OWNER_ACTIONS)[number];

export interface NewLead extends LeadInput {
  source: string | null;
}

export interface InsertParams {
  now: string; // ISO UTC
  nextFollowupAt: string | null; // ISO UTC; null = no follow-ups (e.g. unverified)
  verified: boolean; // false = Turnstile was unreachable
}

export type InsertResult = { inserted: true; id: string; unsubToken: string } | { inserted: false };

/**
 * Inserts a lead unless the same email + pest already arrived in the last 10 minutes.
 * One statement (INSERT ... SELECT ... WHERE NOT EXISTS) so two simultaneous
 * double-clicks can't both pass the check: SQLite runs it atomically.
 */
export async function insertLead(db: D1Database, lead: NewLead, p: InsertParams): Promise<InsertResult> {
  const id = crypto.randomUUID();
  const unsubToken = crypto.randomUUID(); // separate random value: not guessable from id or email
  const dedupeSince = new Date(Date.parse(p.now) - DEDUPE_WINDOW_MS).toISOString();

  const res = await db
    .prepare(
      `INSERT INTO leads
         (id, created_at, name, email, phone, postcode, pest, message,
          status, followups_sent, next_followup_at, unsub_token, source, updated_at, verified)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'new', 0, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM leads WHERE email = ? AND pest = ? AND created_at > ?
       )`,
    )
    .bind(
      id, p.now, lead.name, lead.email, lead.phone, lead.postcode, lead.pest, lead.message,
      p.nextFollowupAt, unsubToken, lead.source, p.now, p.verified ? 1 : 0,
      lead.email, lead.pest, dedupeSince,
    )
    .run();

  return res.meta.changes === 1 ? { inserted: true, id, unsubToken } : { inserted: false };
}

export interface LeadRow {
  id: string;
  created_at: string;
  name: string;
  email: string;
  phone: string | null;
  postcode: string;
  pest: string;
  message: string | null;
  status: string;
  followups_sent: number;
  next_followup_at: string | null;
  source: string | null;
  updated_at: string;
  reply_sent_at: string | null;
  owner_alerted_at: string | null;
  verified: number;
  reply_email_id: string | null;
  reply_message_id: string | null;
  followup_failures: number;
  status_changed_at: string | null;
}

// Every column except unsub_token, which never leaves the database except inside emails.
const PUBLIC_COLUMNS = `id, created_at, name, email, phone, postcode, pest, message, status,
  followups_sent, next_followup_at, source, updated_at, reply_sent_at, owner_alerted_at, verified,
  reply_email_id, reply_message_id, followup_failures, status_changed_at`;

/** Newest first. Deliberately leaves out unsub_token. */
export async function listLeads(db: D1Database, limit: number): Promise<LeadRow[]> {
  const { results } = await db
    .prepare(`SELECT ${PUBLIC_COLUMNS} FROM leads ORDER BY created_at DESC LIMIT ?`)
    .bind(limit)
    .all<LeadRow>();
  return results;
}

export async function getLead(db: D1Database, id: string): Promise<LeadRow | null> {
  return db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM leads WHERE id = ?`).bind(id).first<LeadRow>();
}

/** Record when something was sent. Column name is from a fixed list, never user input. */
export async function markSent(
  db: D1Database,
  id: string,
  column: "reply_sent_at" | "owner_alerted_at",
  now: string,
): Promise<void> {
  const sql =
    column === "reply_sent_at"
      ? "UPDATE leads SET reply_sent_at = ?, updated_at = ? WHERE id = ?"
      : "UPDATE leads SET owner_alerted_at = ?, updated_at = ? WHERE id = ?";
  await db.prepare(sql).bind(now, now, id).run();
}

/** Instant reply accepted by Resend: record when, Resend's id, and our Message-ID (for threading). */
export async function recordReply(
  db: D1Database,
  id: string,
  now: string,
  emailId: string,
  messageId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE leads SET reply_sent_at = ?, reply_email_id = ?, reply_message_id = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(now, emailId, messageId, now, id)
    .run();
}

// ---------- Follow-ups ----------

export interface DueLead {
  id: string;
  created_at: string;
  name: string;
  email: string;
  phone: string | null;
  postcode: string;
  pest: string;
  followups_sent: number;
  followup_failures: number;
  unsub_token: string;
  reply_message_id: string | null;
}

/** Leads due a follow-up: still 'new', verified, first email delivered, and due by `now`. */
export async function findDueLeads(db: D1Database, now: string, limit: number): Promise<DueLead[]> {
  const { results } = await db
    .prepare(
      `SELECT id, created_at, name, email, phone, postcode, pest, followups_sent,
              followup_failures, unsub_token, reply_message_id
       FROM leads
       WHERE status = 'new'
         AND verified = 1
         AND reply_sent_at IS NOT NULL
         AND followups_sent < 3
         AND next_followup_at IS NOT NULL
         AND next_followup_at <= ?
       ORDER BY next_followup_at
       LIMIT ?`,
    )
    .bind(now, limit)
    .all<DueLead>();
  return results;
}

/**
 * Claim follow-up n+1 BEFORE sending: bump the counter and move the due time in one UPDATE.
 * Only one cron run can win (the WHERE checks the old counter), so no double sends.
 */
export async function claimFollowup(
  db: D1Database,
  id: string,
  sentSoFar: number,
  next: string | null,
  now: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE leads SET followups_sent = followups_sent + 1, next_followup_at = ?, updated_at = ?
       WHERE id = ? AND followups_sent = ? AND status = 'new'`,
    )
    .bind(next, now, id, sentSoFar)
    .run();
  return res.meta.changes === 1;
}

/** Send worked: clear the failure counter. */
export async function followupSucceeded(db: D1Database, id: string, sentNow: number): Promise<void> {
  await db
    .prepare("UPDATE leads SET followup_failures = 0 WHERE id = ? AND followups_sent = ?")
    .bind(id, sentNow)
    .run();
}

/**
 * Send failed: undo the claim (counter back to `sentSoFar`) and count the failure.
 * - retry: next_followup_at = retryAt, only while still 'new' (owner may have pressed a button meanwhile).
 * - give up (retryAt = null): next_followup_at = NULL, sequence stops.
 */
export async function followupFailed(
  db: D1Database,
  id: string,
  sentSoFar: number,
  retryAtIso: string | null,
  now: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE leads
       SET followups_sent = ?, followup_failures = followup_failures + 1,
           next_followup_at = CASE WHEN status = 'new' THEN ? ELSE NULL END, updated_at = ?
       WHERE id = ? AND followups_sent = ?`,
    )
    .bind(sentSoFar, retryAtIso, now, id, sentSoFar + 1)
    .run();
}

/**
 * Owner pressed Replied / Booked / Lost: set status and stop follow-ups.
 * Never overrides an unsubscribe. Returns the updated lead, or null if not found.
 */
export async function setOwnerStatus(
  db: D1Database,
  id: string,
  action: OwnerAction,
  now: string,
): Promise<{ lead: LeadRow | null; changed: boolean }> {
  const res = await db
    .prepare(
      `UPDATE leads SET status = ?, next_followup_at = NULL, updated_at = ?, status_changed_at = ?
       WHERE id = ? AND status != 'unsubscribed'`,
    )
    .bind(action, now, now, id)
    .run();
  return { lead: await getLead(db, id), changed: res.meta.changes === 1 };
}

export type UnsubLookup = { found: false } | { found: true; alreadyUnsubscribed: boolean };

export async function findByUnsubToken(db: D1Database, token: string): Promise<UnsubLookup> {
  const row = await db.prepare("SELECT status FROM leads WHERE unsub_token = ?").bind(token).first<{ status: string }>();
  if (!row) return { found: false };
  return { found: true, alreadyUnsubscribed: row.status === "unsubscribed" };
}

/** Returns the lead id if the token matched (already-unsubscribed counts as success), else null. */
export async function unsubscribe(db: D1Database, token: string, now: string): Promise<string | null> {
  await db
    .prepare(
      `UPDATE leads SET status = 'unsubscribed', next_followup_at = NULL, updated_at = ?, status_changed_at = ?
       WHERE unsub_token = ? AND status != 'unsubscribed'`,
    )
    .bind(now, now, token)
    .run();
  const row = await db.prepare("SELECT id FROM leads WHERE unsub_token = ?").bind(token).first<{ id: string }>();
  return row?.id ?? null;
}

// ---------- Sheet mirror reads ----------

/** Current rows for the given ids (chunked: D1 allows ~100 bound parameters per query). */
export async function getLeadsByIds(db: D1Database, ids: string[]): Promise<LeadRow[]> {
  const unique = [...new Set(ids)];
  const out: LeadRow[] = [];
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    // Only "?" placeholders are built here; every value is still bound.
    const placeholders = chunk.map(() => "?").join(",");
    const { results } = await db
      .prepare(`SELECT ${PUBLIC_COLUMNS} FROM leads WHERE id IN (${placeholders}) ORDER BY created_at`)
      .bind(...chunk)
      .all<LeadRow>();
    out.push(...results);
  }
  return out;
}

export async function allLeads(db: D1Database): Promise<LeadRow[]> {
  const { results } = await db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM leads ORDER BY created_at`).all<LeadRow>();
  return results;
}

// ---------- Daily summary counts ----------

export interface DailyCounts {
  newToday: number;
  bookedToday: number;
  lostToday: number;
  unsubscribedToday: number;
  open: number; // status 'new' (still waiting on the owner)
  followupsPending: number; // open leads with a follow-up still scheduled
}

export async function dailyCounts(db: D1Database, start: string, end: string): Promise<DailyCounts> {
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(created_at >= ?1 AND created_at < ?2), 0) AS newToday,
         COALESCE(SUM(status = 'booked' AND status_changed_at >= ?1 AND status_changed_at < ?2), 0) AS bookedToday,
         COALESCE(SUM(status = 'lost' AND status_changed_at >= ?1 AND status_changed_at < ?2), 0) AS lostToday,
         COALESCE(SUM(status = 'unsubscribed' AND status_changed_at >= ?1 AND status_changed_at < ?2), 0) AS unsubscribedToday,
         COALESCE(SUM(status = 'new'), 0) AS open,
         COALESCE(SUM(status = 'new' AND next_followup_at IS NOT NULL), 0) AS followupsPending
       FROM leads`,
    )
    .bind(start, end)
    .first<DailyCounts>();
  return row!;
}

// ---------- meta: once-per-day and once-per-hour claims ----------

/**
 * Claim `key` for `day` (e.g. the daily summary). Atomic: the upsert only changes a row
 * if the stored day differs, so two overlapping runs can't both win.
 */
export async function claimDaily(db: D1Database, key: string, day: string, now: string): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO meta (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE meta.value <> excluded.value`,
    )
    .bind(key, day, now)
    .run();
  return res.meta.changes === 1;
}

/** Give a daily claim back (e.g. the summary couldn't be sent) so the next hourly run retries. */
export async function releaseDaily(db: D1Database, key: string, day: string): Promise<void> {
  await db.prepare("DELETE FROM meta WHERE key = ? AND value = ?").bind(key, day).run();
}

/** Claim `key` unless it was claimed less than `windowMs` ago (rate limit). Atomic. */
export async function claimRateLimit(db: D1Database, key: string, now: Date, windowMs: number): Promise<boolean> {
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - windowMs).toISOString();
  const res = await db
    .prepare(
      `INSERT INTO meta (key, value, updated_at) VALUES (?1, ?2, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE meta.value <= ?3`,
    )
    .bind(key, nowIso, cutoff)
    .run();
  return res.meta.changes === 1;
}
