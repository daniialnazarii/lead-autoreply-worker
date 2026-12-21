/**
 * Shield Pest Control — Google Sheet mirror (owner's read-only view of D1).
 *
 * The Worker POSTs JSON: { secret, action: "upsert" | "replace", columns, rows: [{ id, updatedIso, cells }] }
 *   upsert  : update rows by Lead ID (column A), append new ones; skip a row if the incoming
 *             updatedIso is OLDER than the hidden updated_iso already in the sheet.
 *   replace : rewrite every data row (daily resync) so the sheet matches D1 exactly.
 *
 * Security: deployed as "Execute as: Me", "Who has access: Anyone". The shared secret in the
 * body is what protects it (doPost can't read custom headers). The secret lives in
 * Project Settings -> Script properties -> SHEET_SECRET, never in this file.
 *
 * Setup: see README. After editing this file: Deploy -> Manage deployments ->
 * Edit -> Version: New version -> Deploy (otherwise the old version keeps running).
 */

const SHEET_NAME = "Leads";

// Must match SHEET_HEADERS in src/sheet.ts (the Worker sends `columns` and we check it).
const HEADERS = [
  "Lead ID", "Received", "Name", "Phone", "Email", "Postcode", "Pest", "Message",
  "Status", "Follow-ups sent", "Next follow-up", "Reply sent", "Verified", "Source",
  "Last updated", "updated_iso",
];
const ISO_COL = HEADERS.length; // last column, hidden

/** Run once from the editor (select "setup" -> Run). */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.setSpreadsheetLocale("en_GB");
  ss.setSpreadsheetTimeZone("Europe/London");

  const sh = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight("bold");
  sh.setFrozenRows(1);
  sh.hideColumns(ISO_COL);

  if (!PropertiesService.getScriptProperties().getProperty("SHEET_SECRET")) {
    throw new Error("Add SHEET_SECRET under Project Settings -> Script properties, then run setup again.");
  }
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json({ ok: false, error: "bad json" });
  }

  const secret = PropertiesService.getScriptProperties().getProperty("SHEET_SECRET");
  if (!secret || !safeEquals(String(req.secret || ""), secret)) {
    return json({ ok: false, error: "unauthorized" });
  }
  if (req.columns !== HEADERS.length) {
    return json({ ok: false, error: "column mismatch - update and redeploy mirror.gs" });
  }
  if (!Array.isArray(req.rows)) return json({ ok: false, error: "rows missing" });

  // One writer at a time: two simultaneous upserts can't both append the same lead.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return json({ ok: false, error: "busy" });
  try {
    const sh = getSheet();
    if (req.action === "upsert") return json(upsert(sh, req.rows));
    if (req.action === "replace") return json(replaceAll(sh, req.rows));
    return json({ ok: false, error: "unknown action" });
  } finally {
    lock.releaseLock();
  }
}

function doGet() {
  return json({ ok: false, error: "POST only" });
}

function upsert(sh, rows) {
  const last = sh.getLastRow();
  const n = Math.max(last - 1, 0);
  const ids = n ? sh.getRange(2, 1, n, 1).getValues().map(function (r) { return String(r[0]); }) : [];
  const isos = n ? sh.getRange(2, ISO_COL, n, 1).getValues().map(function (r) { return toIso(r[0]); }) : [];
  const index = {};
  ids.forEach(function (id, i) { index[id] = i; });

  let updated = 0, skipped = 0;
  const toAppend = [];
  rows.forEach(function (r) {
    const cells = clean(r.cells);
    const i = index[r.id];
    if (i === undefined) {
      toAppend.push(cells);
    } else if (isos[i] && isos[i] > String(r.updatedIso)) {
      skipped++; // the sheet already has a newer version of this lead
    } else {
      sh.getRange(i + 2, 1, 1, cells.length).setValues([cells]);
      updated++;
    }
  });
  if (toAppend.length) sh.getRange(last + 1, 1, toAppend.length, HEADERS.length).setValues(toAppend);
  return { ok: true, updated: updated, appended: toAppend.length, skipped: skipped };
}

function replaceAll(sh, rows) {
  const last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, HEADERS.length).clearContent();
  if (rows.length) {
    sh.getRange(2, 1, rows.length, HEADERS.length).setValues(rows.map(function (r) { return clean(r.cells); }));
  }
  return { ok: true, rows: rows.length };
}

function getSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) throw new Error('Sheet "' + SHEET_NAME + '" missing - run setup()');
  return sh;
}

/** Second line of defence (the Worker already does this): force text for formula-like values. */
function clean(cells) {
  return cells.slice(0, HEADERS.length).map(function (v) {
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(v)) return "'" + v;
    return v === null || v === undefined ? "" : v;
  });
}

function toIso(v) {
  if (v instanceof Date) return v.toISOString();
  return String(v || "").replace(/^'/, "");
}

/** Compare SHA-256 digests so timing doesn't reveal how much of the secret matched. */
function safeEquals(a, b) {
  const da = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, a, Utilities.Charset.UTF_8);
  const db = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, b, Utilities.Charset.UTF_8);
  let diff = 0;
  for (let i = 0; i < da.length; i++) diff |= da[i] ^ db[i];
  return diff === 0;
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
