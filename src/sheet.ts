// Google Sheet mirror (owner's read-only view). D1 is the source of truth; the sheet only
// ever receives FULL snapshots of rows read from D1, so it can't drift from partial updates.
import { alertError } from "./alerts";
import { allLeads, getLeadsByIds, type LeadRow } from "./db";
import { pestLabel } from "./html";
import { formatUk } from "./time";

/** Must match HEADERS in apps-script/mirror.gs (checked by the script). Last column is hidden. */
export const SHEET_HEADERS = [
  "Lead ID",
  "Received",
  "Name",
  "Phone",
  "Email",
  "Postcode",
  "Pest",
  "Message",
  "Status",
  "Follow-ups sent",
  "Next follow-up",
  "Reply sent",
  "Verified",
  "Source",
  "Last updated",
  "updated_iso", // hidden; exact ISO time used for the "is it older?" check
] as const;

const STATUS_LABEL: Record<string, string> = {
  new: "New",
  replied: "Replied",
  booked: "Booked",
  lost: "Lost",
  unsubscribed: "Unsubscribed",
};

/**
 * Text that Sheets must never interpret: a leading ' marks a cell as plain text.
 * - Formula injection: a customer "name" like =IMPORTXML(...) would otherwise run in the owner's sheet.
 * - Phone numbers: "+447..." would otherwise become a number.
 */
export function safeCell(v: string | null | undefined): string {
  const s = v ?? "";
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

/** A UK date as TEXT ("'05/12/2026 14:32"), so Sheets can't misread 05/12 as 12 May in any locale. */
export function dateCell(iso: string | null): string {
  const s = formatUk(iso);
  return s ? `'${s}` : "";
}

export interface SheetRow {
  id: string;
  updatedIso: string; // compared by the script to skip out-of-order (older) updates
  cells: (string | number)[];
}

export function toSheetRow(l: LeadRow): SheetRow {
  return {
    id: l.id,
    updatedIso: l.updated_at,
    cells: [
      l.id,
      dateCell(l.created_at),
      safeCell(l.name),
      safeCell(l.phone),
      safeCell(l.email),
      safeCell(l.postcode),
      pestLabel(l.pest),
      safeCell(l.message),
      STATUS_LABEL[l.status] ?? safeCell(l.status),
      l.followups_sent,
      dateCell(l.next_followup_at),
      dateCell(l.reply_sent_at),
      l.verified ? "Yes" : "No",
      safeCell(l.source),
      dateCell(l.updated_at),
      `'${l.updated_at}`, // text, so Sheets never turns it into a date
    ],
  };
}

export type SheetResult = { ok: true; skipped?: boolean } | { ok: false; error: string };

const ALLOWED_REDIRECT_HOSTS = /(^|\.)googleusercontent\.com$|^script\.google\.com$/;

/**
 * POST to the Apps Script web app. Apps Script answers a POST with a 302 to
 * script.googleusercontent.com, where the result must be fetched with a GET.
 * We do that by hand (redirect: "manual") so each step is explicit and testable.
 * Never throws; error strings never contain the URL, the secret, or the body.
 */
export async function postToSheet(env: Env, action: "upsert" | "replace", rows: SheetRow[]): Promise<SheetResult> {
  const url = env.SHEET_WEBHOOK_URL;
  if (!url) return { ok: true, skipped: true }; // not configured (local dev / tests without a sheet)

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The secret travels in the body: Apps Script's doPost can't read custom headers.
      body: JSON.stringify({ secret: env.SHEET_SECRET, action, columns: SHEET_HEADERS.length, rows }),
      redirect: "manual",
    });

    let final = res;
    if (res.status === 302 || res.status === 303) {
      const location = res.headers.get("Location");
      if (!location) return { ok: false, error: "Sheet sync: redirect without Location" };
      const next = new URL(location, url);
      if (next.protocol !== "https:" || !ALLOWED_REDIRECT_HOSTS.test(next.hostname)) {
        return { ok: false, error: `Sheet sync: unexpected redirect host ${next.hostname}` };
      }
      final = await fetch(next.toString(), { method: "GET", redirect: "manual" }); // GET, no body, no secret
    }

    if (final.status !== 200) return { ok: false, error: `Sheet sync HTTP ${final.status}` };
    const data = (await final.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!data) return { ok: false, error: "Sheet sync: response was not JSON (is access set to 'Anyone'?)" };
    if (data.ok !== true) return { ok: false, error: `Sheet sync: script said "${data.error ?? "unknown error"}"` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Sheet sync request failed: ${err instanceof Error ? err.message : "unknown error"}` };
  }
}

/** Upsert the current D1 state of these leads. Failures: logged + (rate-limited) owner alert. */
export async function syncLeads(env: Env, ids: string[]): Promise<SheetResult> {
  if (!env.SHEET_WEBHOOK_URL || ids.length === 0) return { ok: true, skipped: true };
  try {
    const rows = (await getLeadsByIds(env.DB, ids)).map(toSheetRow);
    if (rows.length === 0) return { ok: true };
    const r = await postToSheet(env, "upsert", rows);
    if (!r.ok) {
      console.error(r.error);
      await alertError(env, "sheet_sync", `${r.error} (the 18:00 resync will fix the sheet)`);
    }
    return r;
  } catch (err) {
    const error = `Sheet sync failed: ${err instanceof Error ? err.message : "unknown error"}`;
    console.error(error);
    await alertError(env, "sheet_sync", error);
    return { ok: false, error };
  }
}

/** Rewrite the whole sheet from D1 (daily self-heal + /api/admin/resync). */
export async function resyncAll(env: Env): Promise<SheetResult & { rows?: number }> {
  if (!env.SHEET_WEBHOOK_URL) return { ok: true, skipped: true };
  try {
    const rows = (await allLeads(env.DB)).map(toSheetRow);
    const r = await postToSheet(env, "replace", rows);
    if (!r.ok) console.error(r.error);
    return r.ok ? { ...r, rows: rows.length } : r;
  } catch (err) {
    const error = `Sheet resync failed: ${err instanceof Error ? err.message : "unknown error"}`;
    console.error(error);
    return { ok: false, error };
  }
}
