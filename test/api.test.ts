import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLead, insertLead, type LeadRow } from "../src/db";
import { captureLogs, leakedSecrets, mockServices, type ServiceOptions } from "./helpers";

const BASE = "http://example.com";

const validLead = {
  name: "Jane Smith",
  email: "jane@example.com",
  phone: "07700 900123",
  postcode: "N1 9GU",
  pest: "wasps",
  message: "",
  consent: true,
  website: "", // honeypot
  turnstileToken: "test-token",
};

function post(body: string, headers: Record<string, string> = {}) {
  return exports.default.fetch(`${BASE}/api/lead`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

async function rowCount(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM leads").first<{ n: number }>())!.n;
}

async function rows(): Promise<LeadRow[]> {
  return (await env.DB.prepare("SELECT * FROM leads ORDER BY created_at").all<LeadRow>()).results;
}

/** The email + alert run after the response (waitUntil); wait for them to finish. */
async function waitForBackground(expectedAlerts: number) {
  await vi.waitFor(() => expect(m.of("telegram", "sendMessage").length).toBeGreaterThanOrEqual(expectedAlerts), {
    timeout: 3000,
  });
  // ...and for the DB write that follows the alert.
  await vi.waitFor(async () => {
    const pending = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM leads WHERE owner_alerted_at IS NULL",
    ).first<{ n: number }>();
    expect(pending!.n).toBe(0);
  });
  // ...and for the sheet sync that runs last.
  await waitForSheet(expectedAlerts);
}

/** Wait until at least `n` sheet upserts have finished (POST + redirected GET). */
async function waitForSheet(n: number) {
  await vi.waitFor(() => expect(m.of("sheet", "GET").length).toBeGreaterThanOrEqual(n), { timeout: 3000 });
}

/** Lead ids sent to the sheet, across all upserts so far. */
function sheetIds(): string[] {
  return m.of("sheet", "POST").flatMap((c) => (c.body.rows as { id: string }[]).map((r) => r.id));
}

function sheetStatus(id: string): unknown {
  const posts = m.of("sheet", "POST");
  const rows = posts.flatMap((c) => c.body.rows as { id: string; cells: unknown[] }[]).filter((r) => r.id === id);
  return rows.at(-1)?.cells[8]; // "Status" column
}

let m: ReturnType<typeof mockServices>;
function services(opts: ServiceOptions = {}) {
  vi.restoreAllMocks();
  m = mockServices(opts);
}

beforeEach(() => services());
afterEach(() => vi.restoreAllMocks());

describe("GET /health", () => {
  it("returns ok", async () => {
    const res = await exports.default.fetch(`${BASE}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
});

describe("POST /api/lead", () => {
  it("valid submit -> 200 and verifies Turnstile once", async () => {
    const res = await post(JSON.stringify(validLead));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(m.of("turnstile")).toHaveLength(1);
    await waitForBackground(1);
  });

  it("valid submit -> exactly one row, normalised, follow-up due in 2 days", async () => {
    await post(JSON.stringify({ ...validLead, email: " Jane@Example.COM ", postcode: "n19gu", source: "/?utm_source=google" }));
    await waitForBackground(1);
    const all = await rows();
    expect(all).toHaveLength(1);
    const row = all[0]!;
    expect(row).toMatchObject({
      email: "jane@example.com",
      postcode: "N1 9GU",
      phone: "+447700900123",
      pest: "wasps",
      message: null,
      status: "new",
      followups_sent: 0,
      source: "/?utm_source=google",
      verified: 1,
    });
    expect(Date.parse(row.next_followup_at!) - Date.parse(row.created_at)).toBe(2 * 24 * 60 * 60 * 1000);
  });

  it("valid submit -> instant reply to the customer + owner alert in the background, both recorded", async () => {
    const res = await post(JSON.stringify(validLead));
    expect(res.status).toBe(200);
    await waitForBackground(1);

    expect(m.of("resend")).toHaveLength(1);
    expect(m.of("resend")[0]!.body.to).toEqual(["jane@example.com"]);
    // PUBLIC_BASE_URL (https://shield.test in tests) is used for the unsubscribe link.
    expect(m.of("resend")[0]!.body.html).toContain("https://shield.test/unsubscribe?t=");
    const row = (await rows())[0]!;
    expect(row.reply_sent_at).not.toBe(null);
    expect(row.owner_alerted_at).not.toBe(null);

    // Mirrored to the sheet after the email + alert, so the row already shows the reply time.
    expect(sheetIds()).toEqual([row.id]);
    const cells = (m.of("sheet", "POST")[0]!.body.rows as { cells: string[] }[])[0]!.cells;
    expect(cells[11]).toMatch(/^'\d\d\/\d\d\/\d{4} \d\d:\d\d$/); // "Reply sent"
  });

  it("Resend fails -> customer still gets 200, owner alert says FAILED", async () => {
    services({ resend: "fail" });
    const logs = captureLogs();
    const res = await post(JSON.stringify(validLead));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    await waitForBackground(1);
    expect(m.of("telegram", "sendMessage")[0]!.body.text).toContain("FAILED");
    expect((await rows())[0]!.reply_sent_at).toBe(null);
    expect(leakedSecrets(logs.text())).toEqual([]);
  });

  it("double submit (same email + pest) -> both 200, only one row, one email", async () => {
    const first = await post(JSON.stringify(validLead));
    const second = await post(JSON.stringify({ ...validLead, email: "JANE@example.com" }));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true });
    await waitForBackground(1);
    expect(await rowCount()).toBe(1);
    expect(m.of("resend")).toHaveLength(1);
  });

  it("database failure -> 500, and the owner gets the customer's details so the lead isn't lost", async () => {
    captureLogs();
    await env.DB.exec("DROP TABLE leads");
    const res = await post(JSON.stringify(validLead));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, errors: { form: expect.any(String) } });
    await vi.waitFor(() => expect(m.of("telegram", "sendMessage")).toHaveLength(1));
    const text = m.of("telegram", "sendMessage")[0]!.body.text as string;
    expect(text).toContain("NOT saved");
    expect(text).toContain("jane@example.com");
    expect(m.of("resend")).toHaveLength(0);
  });

  it("bad email -> 400 with an email error, no external calls", async () => {
    const res = await post(JSON.stringify({ ...validLead, email: "nope" }));
    expect(res.status).toBe(400);
    const json = (await res.json()) as { ok: boolean; errors: Record<string, string> };
    expect(json.ok).toBe(false);
    expect(json.errors.email).toBeTruthy();
    expect(m.calls).toHaveLength(0);
    expect(await rowCount()).toBe(0);
  });

  it("filled honeypot -> 200 and does nothing", async () => {
    const res = await post(JSON.stringify({ ...validLead, website: "http://spam.example" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(m.calls).toHaveLength(0);
    expect(await rowCount()).toBe(0);
  });

  it("missing Turnstile token -> 400 without calling the API", async () => {
    const res = await post(JSON.stringify({ ...validLead, turnstileToken: "" }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: object }).errors).toHaveProperty("turnstile");
    expect(m.calls).toHaveLength(0);
  });

  it("failed Turnstile check -> 400, nothing saved or sent", async () => {
    services({ turnstile: "fail" });
    const errSpy = vi.spyOn(console, "error");
    const res = await post(JSON.stringify(validLead));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: object }).errors).toHaveProperty("turnstile");
    expect(m.of("turnstile")).toHaveLength(1);
    expect(errSpy).not.toHaveBeenCalled(); // a real "success: false", not a crash
    expect(await rowCount()).toBe(0);
    expect(m.of("resend")).toHaveLength(0);
  });

  it("Turnstile unreachable -> 200, saved as unverified, no follow-ups, no customer email, owner warned", async () => {
    services({ turnstile: "unreachable" });
    captureLogs();
    const res = await post(JSON.stringify(validLead));
    expect(res.status).toBe(200);
    await waitForBackground(1);

    const row = (await rows())[0]!;
    expect(row.verified).toBe(0);
    expect(row.next_followup_at).toBe(null);
    expect(row.reply_sent_at).toBe(null);
    expect(m.of("resend")).toHaveLength(0);
    expect(m.of("telegram", "sendMessage")[0]!.body.text).toContain("UNVERIFIED");
  });

  it.each(["{not json", "", "null", "[]", '"a string"'])("invalid JSON body %j -> 400", async (body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: object }).errors).toHaveProperty("form");
  });

  it("body over 10 KB -> 400", async () => {
    const res = await post(JSON.stringify({ ...validLead, message: "x".repeat(11 * 1024) }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: { form: string } }).errors.form).toMatch(/too large/i);
    expect(m.calls).toHaveLength(0);
  });

  it("does not send CORS headers (same-origin only)", async () => {
    const res = await post(JSON.stringify(validLead), { Origin: "https://evil.example" });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(null);
    await waitForBackground(1);
  });
});

describe("GET /api/leads (admin)", () => {
  const get = (headers: Record<string, string> = {}, qs = "") =>
    exports.default.fetch(`${BASE}/api/leads${qs}`, { headers });

  it("401 without a key", async () => {
    expect((await get()).status).toBe(401);
  });

  it("401 with a wrong key", async () => {
    expect((await get({ "X-Admin-Key": "wrong" })).status).toBe(401);
  });

  it("200 with the right key: newest first, no unsub_token, tracking columns included", async () => {
    await post(JSON.stringify({ ...validLead, email: "first@example.com" }));
    await post(JSON.stringify({ ...validLead, email: "second@example.com" }));
    await waitForBackground(2);
    const res = await get({ "X-Admin-Key": "test-admin-key" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { count: number; leads: Record<string, unknown>[] };
    expect(json.count).toBe(2);
    expect(json.leads.map((l) => l.email)).toEqual(["second@example.com", "first@example.com"]);
    expect(json.leads[0]).not.toHaveProperty("unsub_token");
    expect(json.leads[0]).toHaveProperty("reply_sent_at");
    expect(json.leads[0]).toHaveProperty("owner_alerted_at");
  });

  it("respects ?limit=", async () => {
    await post(JSON.stringify({ ...validLead, email: "a@example.com" }));
    await post(JSON.stringify({ ...validLead, email: "b@example.com" }));
    await waitForBackground(2);
    const json = (await (await get({ "X-Admin-Key": "test-admin-key" }, "?limit=1")).json()) as { count: number };
    expect(json.count).toBe(1);
  });
});

// ---------- helpers for webhook + unsubscribe tests ----------

async function seedLead(email = "jane@example.com") {
  const r = await insertLead(
    env.DB,
    { name: "Jane", email, phone: null, postcode: "N1 9GU", pest: "wasps", message: null, source: null },
    { now: new Date().toISOString(), nextFollowupAt: "2030-01-01T00:00:00.000Z", verified: true },
  );
  if (!r.inserted) throw new Error("seed failed");
  return r;
}

function press(data: string, opts: { fromId?: number; secret?: string | null } = {}) {
  const { fromId = 111, secret = "test-webhook-secret" } = opts;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (secret !== null) headers["X-Telegram-Bot-Api-Secret-Token"] = secret;
  return exports.default.fetch(`${BASE}/telegram`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      update_id: 1,
      callback_query: { id: "cbq1", from: { id: fromId }, message: { message_id: 42, chat: { id: fromId } }, data },
    }),
  });
}

describe("POST /telegram (owner buttons)", () => {
  it("401 without the secret token header", async () => {
    const { id } = await seedLead();
    expect((await press(`booked:${id}`, { secret: null })).status).toBe(401);
    expect((await getLead(env.DB, id))!.status).toBe("new");
    expect(m.calls).toHaveLength(0);
  });

  it("401 with a wrong secret token", async () => {
    const { id } = await seedLead();
    expect((await press(`booked:${id}`, { secret: "wrong" })).status).toBe(401);
    expect((await getLead(env.DB, id))!.status).toBe("new");
  });

  it("owner presses Booked -> status booked, follow-ups stopped, toast + message updated", async () => {
    const { id } = await seedLead();
    const res = await press(`booked:${id}`);
    expect(res.status).toBe(200);

    const lead = (await getLead(env.DB, id))!;
    expect(lead.status).toBe("booked");
    expect(lead.next_followup_at).toBe(null);

    expect(m.of("telegram", "answerCallbackQuery")[0]!.body.text).toContain("booked");
    const edit = m.of("telegram", "editMessageText")[0]!.body;
    expect(edit.message_id).toBe(42);
    expect(edit.text).toContain("✅ Booked");

    // The sheet gets the new status (awaited inside the webhook).
    expect(sheetStatus(id)).toBe("Booked");
  });

  it.each(["replied", "lost"])("owner presses %s -> status updated, follow-ups stopped", async (action) => {
    const { id } = await seedLead();
    await press(`${action}:${id}`);
    const lead = (await getLead(env.DB, id))!;
    expect(lead.status).toBe(action);
    expect(lead.next_followup_at).toBe(null);
  });

  it("owner can correct a mis-tap (replied -> booked)", async () => {
    const { id } = await seedLead();
    await press(`replied:${id}`);
    await press(`booked:${id}`);
    expect((await getLead(env.DB, id))!.status).toBe("booked");
  });

  it("presses from anyone else are ignored", async () => {
    captureLogs();
    const { id } = await seedLead();
    const res = await press(`booked:${id}`, { fromId: 999 });
    expect(res.status).toBe(200);
    expect((await getLead(env.DB, id))!.status).toBe("new");
    expect(m.of("telegram", "answerCallbackQuery")[0]!.body.text).toBe("Not allowed.");
    expect(m.of("telegram", "editMessageText")).toHaveLength(0);
  });

  it("garbage button data -> 200, nothing changes", async () => {
    const { id } = await seedLead();
    expect((await press(`delete:${id}`)).status).toBe(200);
    expect((await getLead(env.DB, id))!.status).toBe("new");
    expect(m.of("telegram", "answerCallbackQuery")[0]!.body.text).toBe("Unknown button.");
  });

  it("unknown lead id -> 'Lead not found'", async () => {
    await press("booked:00000000-0000-4000-8000-000000000000");
    expect(m.of("telegram", "answerCallbackQuery")[0]!.body.text).toBe("Lead not found.");
  });

  it("never overrides an unsubscribe", async () => {
    const { id, unsubToken } = await seedLead();
    await exports.default.fetch(`${BASE}/unsubscribe?t=${unsubToken}`, { method: "POST" });
    await waitForSheet(1);
    await press(`booked:${id}`);
    expect((await getLead(env.DB, id))!.status).toBe("unsubscribed");
    expect(m.of("telegram", "answerCallbackQuery")[0]!.body.text).toContain("unsubscribed");
    expect(sheetStatus(id)).toBe("Unsubscribed");
  });

  it("non-button updates and invalid JSON -> 200, ignored", async () => {
    const headers = { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test-webhook-secret" };
    const msg = await exports.default.fetch(`${BASE}/telegram`, {
      method: "POST",
      headers,
      body: JSON.stringify({ update_id: 2, message: { text: "/start" } }),
    });
    const bad = await exports.default.fetch(`${BASE}/telegram`, { method: "POST", headers, body: "{oops" });
    expect(msg.status).toBe(200);
    expect(bad.status).toBe(200);
    expect(m.calls).toHaveLength(0);
  });
});

describe("unsubscribe", () => {
  it("GET shows a confirm button and changes nothing (mail scanners open links)", async () => {
    const { id, unsubToken } = await seedLead();
    const res = await exports.default.fetch(`${BASE}/unsubscribe?t=${unsubToken}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('method="post"');
    expect(html).toContain(`/unsubscribe?t=${unsubToken}`);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect((await getLead(env.DB, id))!.status).toBe("new");
  });

  it("POST unsubscribes and stops follow-ups", async () => {
    const { id, unsubToken } = await seedLead();
    const res = await exports.default.fetch(`${BASE}/unsubscribe?t=${unsubToken}`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("You're unsubscribed");
    const lead = (await getLead(env.DB, id))!;
    expect(lead.status).toBe("unsubscribed");
    expect(lead.next_followup_at).toBe(null);
    await waitForSheet(1); // mirrored in the background
    expect(sheetStatus(id)).toBe("Unsubscribed");
  });

  it("works with Gmail/Outlook one-click POSTs (RFC 8058) and is safe to repeat", async () => {
    const { id, unsubToken } = await seedLead();
    const oneClick = () =>
      exports.default.fetch(`${BASE}/unsubscribe?t=${unsubToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      });
    expect((await oneClick()).status).toBe(200);
    expect((await oneClick()).status).toBe(200);
    expect((await getLead(env.DB, id))!.status).toBe("unsubscribed");
    await waitForSheet(2);
  });

  it("GET after unsubscribing says so", async () => {
    const { unsubToken } = await seedLead();
    await exports.default.fetch(`${BASE}/unsubscribe?t=${unsubToken}`, { method: "POST" });
    await waitForSheet(1);
    const res = await exports.default.fetch(`${BASE}/unsubscribe?t=${unsubToken}`);
    expect(await res.text()).toContain("already unsubscribed");
  });

  it.each(["", "?t=", "?t=not-a-uuid", "?t=00000000-0000-4000-8000-000000000000"])(
    "bad or unknown token %j -> friendly 404, nothing changes",
    async (qs) => {
      const { id } = await seedLead();
      for (const method of ["GET", "POST"]) {
        const res = await exports.default.fetch(`${BASE}/unsubscribe${qs}`, { method });
        expect(res.status).toBe(404);
        expect(await res.text()).toContain("isn't valid");
      }
      expect((await getLead(env.DB, id))!.status).toBe("new");
    },
  );

  it("the lead id doesn't work as an unsubscribe token", async () => {
    const { id } = await seedLead();
    const res = await exports.default.fetch(`${BASE}/unsubscribe?t=${id}`, { method: "POST" });
    expect(res.status).toBe(404);
    expect((await getLead(env.DB, id))!.status).toBe("new");
  });
});
