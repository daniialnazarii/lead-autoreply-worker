import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatDailySummary, maybeDailySummary } from "../src/daily";
import { insertLead, setOwnerStatus, unsubscribe } from "../src/db";
import { captureLogs, mockServices } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const withEnv = (over: Partial<Env>) => ({ ...env, ...over }) as Env;
const WINTER_18 = new Date("2026-12-05T18:00:00Z"); // 18:00 GMT

async function seed(email: string, createdAt: string, opts: { followup?: boolean } = {}) {
  const r = await insertLead(
    env.DB,
    { name: "X", email, phone: null, postcode: "N1 9GU", pest: "wasps", message: null, source: null },
    { now: createdAt, nextFollowupAt: opts.followup === false ? null : "2026-12-07T10:00:00.000Z", verified: true },
  );
  if (!r.inserted) throw new Error("seed failed");
  return r;
}

describe("maybeDailySummary: timing", () => {
  it("does nothing before 18:00 UK", async () => {
    const m = mockServices();
    expect(await maybeDailySummary(env, new Date("2026-12-05T17:59:00Z"))).toBe("not-time");
    expect(m.calls).toHaveLength(0);
  });

  it("sends once at 18:00, resyncs the sheet, and never again that day", async () => {
    const m = mockServices();
    expect(await maybeDailySummary(env, WINTER_18)).toBe("sent");
    expect(await maybeDailySummary(env, WINTER_18)).toBe("already-sent");
    expect(await maybeDailySummary(env, new Date("2026-12-05T19:00:00Z"))).toBe("already-sent");
    expect(await maybeDailySummary(env, new Date("2026-12-05T23:00:00Z"))).toBe("already-sent");

    expect(m.of("telegram", "sendMessage")).toHaveLength(1);
    expect(m.of("sheet", "POST")).toHaveLength(1);
    expect(m.of("sheet", "POST")[0]!.body.action).toBe("replace");
  });

  it("next day: sends again", async () => {
    const m = mockServices();
    await maybeDailySummary(env, WINTER_18);
    expect(await maybeDailySummary(env, new Date("2026-12-06T18:00:00Z"))).toBe("sent");
    expect(m.of("telegram", "sendMessage")).toHaveLength(2);
  });

  it("summer (BST): 17:00 UTC is 18:00 UK -> sends; 16:59 UTC doesn't", async () => {
    mockServices();
    expect(await maybeDailySummary(env, new Date("2026-07-01T16:59:00Z"))).toBe("not-time");
    expect(await maybeDailySummary(env, new Date("2026-07-01T17:00:00Z"))).toBe("sent");
  });

  it("two overlapping runs -> one summary", async () => {
    const m = mockServices();
    const out = await Promise.all([maybeDailySummary(env, WINTER_18), maybeDailySummary(env, WINTER_18)]);
    expect(out.sort()).toEqual(["already-sent", "sent"]);
    expect(m.of("telegram", "sendMessage")).toHaveLength(1);
  });

  it("Telegram fails at 18:00 -> released, retried and sent at 19:00", async () => {
    captureLogs();
    mockServices({ telegram: "fail" });
    expect(await maybeDailySummary(env, WINTER_18)).toBe("send-failed");

    vi.restoreAllMocks();
    const m = mockServices();
    expect(await maybeDailySummary(env, new Date("2026-12-05T19:00:00Z"))).toBe("sent");
    expect(m.of("telegram", "sendMessage")).toHaveLength(1);
  });
});

describe("maybeDailySummary: content", () => {
  it("counts today's new / booked / lost / unsubscribed and what's still waiting", async () => {
    const m = mockServices();
    const today = "2026-12-05T10:00:00.000Z";
    const yesterday = "2026-12-04T10:00:00.000Z";

    await seed("new1@example.com", today); // new today, open, follow-up pending
    const b = await seed("booked@example.com", today); // new today, booked today
    await setOwnerStatus(env.DB, b.id, "booked", "2026-12-05T11:00:00.000Z");
    const l = await seed("lost@example.com", yesterday); // lost today
    await setOwnerStatus(env.DB, l.id, "lost", "2026-12-05T12:00:00.000Z");
    await seed("old-open@example.com", yesterday, { followup: false }); // open, no follow-up pending
    const u = await seed("unsub@example.com", yesterday); // unsubscribed YESTERDAY -> not counted
    await unsubscribe(env.DB, u.unsubToken, "2026-12-04T20:00:00.000Z");
    const b2 = await seed("booked-yday@example.com", yesterday); // booked YESTERDAY -> not counted
    await setOwnerStatus(env.DB, b2.id, "booked", "2026-12-04T15:00:00.000Z");

    await maybeDailySummary(env, WINTER_18);
    const text = m.of("telegram", "sendMessage")[0]!.body.text as string;
    expect(text).toContain("Daily summary — Sat 5 Dec");
    expect(text).toContain("New today: 2");
    expect(text).toContain("Booked today: 1");
    expect(text).toContain("Lost today: 1");
    expect(text).toContain("Unsubscribed today: 0");
    expect(text).toContain("Waiting (still open): 2 — 1 with follow-ups pending");
    expect(text).toContain("Sheet: ✅ resynced");
  });

  it("reports a failed resync but still sends the summary", async () => {
    captureLogs();
    const m = mockServices({ sheet: "fail" });
    await maybeDailySummary(env, WINTER_18);
    expect(m.of("telegram", "sendMessage")[0]!.body.text).toContain("Sheet: ⚠️ failed");
  });

  it("sheet not configured -> says so", async () => {
    const m = mockServices();
    await maybeDailySummary(withEnv({ SHEET_WEBHOOK_URL: "" }), WINTER_18);
    expect(m.of("telegram", "sendMessage")[0]!.body.text).toContain("Sheet: — not configured");
  });

  it("formatDailySummary is plain and complete", () => {
    const t = formatDailySummary(
      "Sat 5 Dec",
      { newToday: 3, bookedToday: 1, lostToday: 0, unsubscribedToday: 1, open: 4, followupsPending: 2 },
      { ok: true },
    );
    expect(t.split("\n")).toEqual([
      "📊 <b>Daily summary — Sat 5 Dec</b>",
      "",
      "🆕 New today: 3",
      "✅ Booked today: 1",
      "❌ Lost today: 0",
      "🚫 Unsubscribed today: 1",
      "⏳ Waiting (still open): 4 — 2 with follow-ups pending",
      "",
      "Sheet: ✅ resynced",
    ]);
  });
});
