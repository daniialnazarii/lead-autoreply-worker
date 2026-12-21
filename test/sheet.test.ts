import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { alertError } from "../src/alerts";
import { getLead, insertLead, recordReply, type LeadRow } from "../src/db";
import { dateCell, postToSheet, safeCell, SHEET_HEADERS, syncLeads, toSheetRow } from "../src/sheet";
import { captureLogs, leakedSecrets, mockServices, SHEET_ECHO_URL } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const withEnv = (over: Partial<Env>) => ({ ...env, ...over }) as Env;

async function seed(email = "jane@example.com", name = "Jane Smith") {
  const r = await insertLead(
    env.DB,
    { name, email, phone: "+447700900123", postcode: "N1 9GU", pest: "rats_mice", message: "Scratching in loft", source: "/" },
    { now: "2026-12-05T14:32:00.000Z", nextFollowupAt: "2026-12-07T14:32:00.000Z", verified: true },
  );
  if (!r.inserted) throw new Error("seed failed");
  await recordReply(env.DB, r.id, "2026-12-05T14:32:05.000Z", "email_secret_id", `<reply.${r.id}@shield.test>`);
  return { ...r, row: (await getLead(env.DB, r.id)) as LeadRow };
}

describe("cells", () => {
  it.each([
    ["=IMPORTXML(\"https://evil.example\",\"//a\")", "'=IMPORTXML(\"https://evil.example\",\"//a\")"],
    ["+447700900123", "'+447700900123"],
    ["-1", "'-1"],
    ["@here", "'@here"],
    ["Jane Smith", "Jane Smith"],
    [null, ""],
  ])("safeCell(%j) -> %j", (input, out) => expect(safeCell(input)).toBe(out));

  it("dates are TEXT, day first: 5 Dec -> '05/12/2026 (Sheets can't read it as 12 May)", () => {
    expect(dateCell("2026-12-05T14:32:00.000Z")).toBe("'05/12/2026 14:32");
    expect(dateCell(null)).toBe("");
  });
});

describe("toSheetRow", () => {
  it("one cell per header, owner-friendly values, hidden ISO last", async () => {
    const { row } = await seed();
    const r = toSheetRow(row);
    expect(r.cells).toHaveLength(SHEET_HEADERS.length);
    const byHeader = Object.fromEntries(SHEET_HEADERS.map((h, i) => [h, r.cells[i]]));
    expect(byHeader).toMatchObject({
      "Lead ID": row.id,
      Received: "'05/12/2026 14:32",
      Name: "Jane Smith",
      Phone: "'+447700900123",
      Pest: "rats or mice",
      Status: "New",
      "Follow-ups sent": 0,
      "Next follow-up": "'07/12/2026 14:32",
      "Reply sent": "'05/12/2026 14:32",
      Verified: "Yes",
    });
    expect(SHEET_HEADERS.at(-1)).toBe("updated_iso");
    expect(r.cells.at(-1)).toBe(`'${row.updated_at}`);
    expect(r.updatedIso).toBe(row.updated_at);
  });

  it("never includes unsub_token, message/email ids or failure counters", async () => {
    const { row, unsubToken } = await seed();
    const json = JSON.stringify(toSheetRow(row));
    expect(json).not.toContain(unsubToken);
    expect(json).not.toContain("email_secret_id");
    expect(json).not.toContain("<reply.");
    expect(SHEET_HEADERS.join(",")).not.toMatch(/token|failure|message_id/i);
  });
});

describe("postToSheet (Apps Script redirect dance)", () => {
  it("POSTs JSON with the secret in the body, then GETs the 302 target without body or secret", async () => {
    const m = mockServices();
    const { row } = await seed();
    const r = await postToSheet(env, "upsert", [toSheetRow(row)]);
    expect(r).toEqual({ ok: true });

    const [post, get] = m.of("sheet");
    expect(post!.method).toBe("POST");
    expect(post!.body).toMatchObject({ secret: "test-sheet-secret", action: "upsert", columns: SHEET_HEADERS.length });
    expect((post!.body.rows as unknown[]).length).toBe(1);
    expect(get!.method).toBe("GET");
    expect(get!.url).toBe(SHEET_ECHO_URL);
    expect(get!.body).toEqual({});
  });

  it.each([
    ["fail", /script said "unauthorized"/],
    ["html", /not JSON/],
    ["down", /request failed: network down/],
    ["evil-redirect", /unexpected redirect host evil\.example/],
  ] as const)("sheet=%s -> error %s, never leaking the URL or secret", async (mode, msg) => {
    const m = mockServices({ sheet: mode });
    const r = await postToSheet(env, "upsert", []);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(msg);
      expect(leakedSecrets(r.error)).toEqual([]);
    }
    if (mode === "evil-redirect") expect(m.of("sheet")).toHaveLength(1); // never followed
  });

  it("not configured -> skipped, no network", async () => {
    const m = mockServices();
    expect(await postToSheet(withEnv({ SHEET_WEBHOOK_URL: "" }), "upsert", [])).toEqual({ ok: true, skipped: true });
    expect(m.calls).toHaveLength(0);
  });
});

describe("syncLeads", () => {
  it("sends the current D1 state of each lead once, even if ids repeat", async () => {
    const m = mockServices();
    const a = await seed("a@example.com");
    const b = await seed("b@example.com");
    await syncLeads(env, [a.id, b.id, a.id]);
    const rows = m.of("sheet", "POST")[0]!.body.rows as { id: string }[];
    expect(rows.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("failure -> logged + one owner alert", async () => {
    const logs = captureLogs();
    const m = mockServices({ sheet: "fail" });
    const { id } = await seed();
    await syncLeads(env, [id]);
    const alerts = m.of("telegram", "sendMessage");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.body.text).toContain("sheet_sync");
    expect(leakedSecrets(logs.text() + JSON.stringify(alerts))).toEqual([]);
  });
});

describe("alertError (max one per type per hour)", () => {
  it("rate-limits per type, independently, and allows again after an hour", async () => {
    captureLogs();
    const m = mockServices();
    const t0 = new Date("2026-12-05T10:00:00Z");
    const later = (min: number) => new Date(t0.getTime() + min * 60_000);

    await alertError(env, "sheet_sync", "first", t0);
    await alertError(env, "sheet_sync", "second", later(10)); // muted
    await alertError(env, "sheet_sync", "third", later(59)); // muted
    await alertError(env, "cron", "other type", later(5)); // separate type -> sent
    await alertError(env, "sheet_sync", "after an hour", later(61)); // sent again

    const texts = m.of("telegram", "sendMessage").map((c) => c.body.text as string);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toContain("first");
    expect(texts[1]).toContain("other type");
    expect(texts[2]).toContain("after an hour");
  });

  it("two simultaneous errors of one type -> one alert", async () => {
    captureLogs();
    const m = mockServices();
    const now = new Date("2026-12-05T10:00:00Z");
    await Promise.all([alertError(env, "webhook", "a", now), alertError(env, "webhook", "b", now)]);
    expect(m.of("telegram", "sendMessage")).toHaveLength(1);
  });
});

describe("POST /api/admin/resync", () => {
  const resync = (key?: string) =>
    exports.default.fetch("http://example.com/api/admin/resync", {
      method: "POST",
      headers: key ? { "X-Admin-Key": key } : {},
    });

  it("401 without the admin key", async () => {
    const m = mockServices();
    expect((await resync()).status).toBe(401);
    expect((await resync("wrong")).status).toBe(401);
    expect(m.calls).toHaveLength(0);
  });

  it("replaces the whole sheet with every lead in D1", async () => {
    const m = mockServices();
    await seed("a@example.com");
    await seed("b@example.com");
    await seed("c@example.com");
    const res = await resync("test-admin-key");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rows: 3 });
    const post = m.of("sheet", "POST")[0]!.body;
    expect(post.action).toBe("replace");
    expect((post.rows as unknown[]).length).toBe(3);
  });

  it("502 if the sheet refuses", async () => {
    captureLogs();
    mockServices({ sheet: "fail" });
    expect((await resync("test-admin-key")).status).toBe(502);
  });
});
