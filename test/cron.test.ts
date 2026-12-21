import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BATCH_LIMIT, processFollowups, runCron } from "../src/cron";
import { claimFollowup, followupFailed, getLead, insertLead, recordReply, type LeadRow } from "../src/db";
import { firstFollowupAt, type FollowupUnit } from "../src/followups";
import { captureLogs, leakedSecrets, mockServices } from "./helpers";

afterEach(() => vi.restoreAllMocks());

// Tue 1 Dec 2026, 10:00 GMT — inside sending hours.
const T0 = "2026-12-01T10:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number, hourUtc = 10) => {
  const t = new Date(Date.parse(T0) + days * DAY);
  t.setUTCHours(hourUtc, 0, 0, 0);
  return t;
};
const mins = (m: number) => new Date(Date.parse(T0) + m * 60_000);

async function seed(opts: { email?: string; verified?: boolean; replied?: boolean; unit?: FollowupUnit } = {}) {
  const { email = "jane@example.com", verified = true, replied = true, unit = "days" } = opts;
  const r = await insertLead(
    env.DB,
    { name: "Jane <Smith>", email, phone: null, postcode: "N1 9GU", pest: "wasps", message: null, source: null },
    { now: T0, nextFollowupAt: verified ? firstFollowupAt(T0, unit) : null, verified },
  );
  if (!r.inserted) throw new Error("seed failed");
  if (replied) await recordReply(env.DB, r.id, T0, "email_1", `<reply.${r.id}@shield.test>`);
  return r;
}

const lead = async (id: string) => (await getLead(env.DB, id)) as LeadRow;
const withEnv = (over: Partial<Env>) => ({ ...env, ...over }) as Env;

describe("processFollowups: schedule", () => {
  it("sends nothing before day 2", async () => {
    const m = mockServices();
    await seed();
    const s = await processFollowups(env, at(1));
    expect(s.due).toBe(0);
    expect(m.calls).toHaveLength(0);
  });

  it("full sequence: exactly 3 follow-ups on day 2/5/10, then one 'No reply' message, then nothing", async () => {
    const m = mockServices();
    const { id } = await seed();

    for (const day of [2, 5, 10]) await processFollowups(env, at(day));
    for (const day of [10, 11, 20]) await processFollowups(env, at(day)); // nothing more

    const emails = m.of("resend");
    expect(emails).toHaveLength(3);
    expect(emails.map((e) => (e.body._headers as Record<string, string>)["idempotency-key"])).toEqual([
      `followup-1-${id}`,
      `followup-2-${id}`,
      `followup-3-${id}`,
    ]);
    expect(emails[0]!.body.text).toContain("Just checking you got our reply");
    expect(emails[1]!.body.text).toContain("Quick tip: please don't block or spray a wasp nest");
    expect(emails[1]!.body.text).toContain("book here: https://shield.test/?utm_source=followup2");
    expect(emails[2]!.body.text).toContain("Last check-in.");

    const noReply = m.of("telegram", "sendMessage");
    expect(noReply).toHaveLength(1);
    expect(noReply[0]!.body.text).toBe("📭 No reply from Jane &lt;Smith&gt; after 3 follow-ups.");
    expect(JSON.stringify(noReply[0]!.body.reply_markup)).toContain(`booked:${id}`);

    const row = await lead(id);
    expect(row.followups_sent).toBe(3);
    expect(row.next_followup_at).toBe(null);
    expect(row.status).toBe("new"); // sequence ended, status unchanged
  });

  it("every follow-up is a reply in the same thread, with an unsubscribe link + headers", async () => {
    const m = mockServices();
    const { id, unsubToken } = await seed();
    await processFollowups(env, at(2));
    const e = m.of("resend")[0]!.body as Record<string, any>;
    expect(e.subject).toBe("Re: We've got your request — Shield Pest Control");
    expect(e.headers["In-Reply-To"]).toBe(`<reply.${id}@shield.test>`);
    expect(e.headers.References).toBe(`<reply.${id}@shield.test>`);
    expect(e.headers["List-Unsubscribe"]).toBe(`<https://shield.test/unsubscribe?t=${unsubToken}>`);
    expect(e.text).toContain(`https://shield.test/unsubscribe?t=${unsubToken}`);
    expect(e.html).toContain("Jane &lt;Smith&gt;"); // escaped
  });

  it("older leads without a stored Message-ID still get follow-ups, just unthreaded", async () => {
    const m = mockServices();
    const { id } = await seed();
    await env.DB.prepare("UPDATE leads SET reply_message_id = NULL WHERE id = ?").bind(id).run();
    await processFollowups(env, at(2));
    const headers = m.of("resend")[0]!.body.headers as Record<string, string>;
    expect(headers).not.toHaveProperty("In-Reply-To");
  });

  it("minutes mode: follow-ups at minute 2, 5 and 10", async () => {
    const m = mockServices();
    await seed({ unit: "minutes" });
    const testEnv = withEnv({ FOLLOWUP_UNIT: "minutes", IGNORE_QUIET_HOURS: "true" });
    for (const minute of [1, 2, 3, 4, 5, 6, 9, 10, 11, 15]) await processFollowups(testEnv, mins(minute));
    expect(m.of("resend")).toHaveLength(3);
  });
});

describe("processFollowups: quiet hours", () => {
  it("does nothing outside 09:00–18:00 UK, then sends at the next run inside hours", async () => {
    const m = mockServices();
    const { id } = await seed();
    expect((await processFollowups(env, at(2, 20))).quietHours).toBe(true); // 20:00 GMT
    expect((await processFollowups(env, at(3, 8))).quietHours).toBe(true); // 08:00 GMT
    expect(m.calls).toHaveLength(0);
    await processFollowups(env, at(3, 9)); // 09:00 GMT
    expect(m.of("resend")).toHaveLength(1);
    expect((await lead(id)).followups_sent).toBe(1);
  });

  it("uses UK time in summer (BST): 08:00 UTC = 09:00 UK is allowed", async () => {
    const m = mockServices();
    await env.DB.exec("DELETE FROM leads");
    const { id } = await seed();
    await env.DB.prepare("UPDATE leads SET next_followup_at = '2026-07-01T07:00:00.000Z' WHERE id = ?").bind(id).run();
    expect((await processFollowups(env, new Date("2026-07-01T07:00:00Z"))).quietHours).toBe(true); // 08:00 BST
    await processFollowups(env, new Date("2026-07-01T08:00:00Z")); // 09:00 BST
    expect(m.of("resend")).toHaveLength(1);
  });

  it("IGNORE_QUIET_HOURS=true sends at any time", async () => {
    const m = mockServices();
    await seed();
    await processFollowups(withEnv({ IGNORE_QUIET_HOURS: "true" }), at(2, 23));
    expect(m.of("resend")).toHaveLength(1);
  });
});

describe("processFollowups: who gets follow-ups", () => {
  it.each(["replied", "booked", "lost", "unsubscribed"])("status %s -> none", async (status) => {
    const m = mockServices();
    const { id } = await seed();
    await env.DB.prepare("UPDATE leads SET status = ? WHERE id = ?").bind(status, id).run();
    await processFollowups(env, at(2));
    expect(m.calls).toHaveLength(0);
  });

  it("unverified lead -> none (even if a due date somehow exists)", async () => {
    const m = mockServices();
    const { id } = await seed({ verified: false, replied: false });
    await env.DB.prepare("UPDATE leads SET next_followup_at = ? WHERE id = ?").bind(T0, id).run();
    await processFollowups(env, at(2));
    expect(m.calls).toHaveLength(0);
  });

  it("first email failed (reply_sent_at NULL) -> none", async () => {
    const m = mockServices();
    await seed({ replied: false });
    await processFollowups(env, at(2));
    expect(m.calls).toHaveLength(0);
  });

  it(`handles at most ${BATCH_LIMIT} leads per run; the rest go next run`, async () => {
    const m = mockServices();
    for (let i = 0; i < BATCH_LIMIT + 2; i++) await seed({ email: `lead${i}@example.com` });
    expect((await processFollowups(env, at(2))).sent).toBe(BATCH_LIMIT);
    expect((await processFollowups(env, at(2, 11))).sent).toBe(2);
    expect(m.of("resend")).toHaveLength(BATCH_LIMIT + 2);
  });
});

describe("processFollowups: no double sends", () => {
  it("two overlapping runs -> one email", async () => {
    const m = mockServices();
    const { id } = await seed();
    const [a, b] = await Promise.all([processFollowups(env, at(2)), processFollowups(env, at(2))]);
    expect(a.sent + b.sent).toBe(1);
    expect(m.of("resend")).toHaveLength(1);
    expect((await lead(id)).followups_sent).toBe(1);
  });

  it("claim fails if the counter already moved or the owner closed the lead", async () => {
    const { id } = await seed();
    expect(await claimFollowup(env.DB, id, 0, null, T0)).toBe(true);
    expect(await claimFollowup(env.DB, id, 0, null, T0)).toBe(false); // already claimed
    await env.DB.prepare("UPDATE leads SET status = 'booked' WHERE id = ?").bind(id).run();
    expect(await claimFollowup(env.DB, id, 1, null, T0)).toBe(false);
  });
});

describe("processFollowups: retries", () => {
  it("fail -> undo claim, retry after 1 hour with the SAME idempotency key", async () => {
    const logs = captureLogs();
    const m = mockServices({ resend: "fail" });
    const { id } = await seed();

    const s = await processFollowups(env, at(2));
    expect(s.retrying).toBe(1);
    let row = await lead(id);
    expect(row.followups_sent).toBe(0); // claim undone
    expect(row.followup_failures).toBe(1);
    expect(row.next_followup_at).toBe(new Date(at(2).getTime() + 3600_000).toISOString());

    await processFollowups(env, new Date(at(2).getTime() + 30 * 60_000)); // not yet
    expect(m.of("resend")).toHaveLength(1);

    await processFollowups(env, at(2, 11));
    const keys = m.of("resend").map((e) => (e.body._headers as Record<string, string>)["idempotency-key"]);
    expect(keys).toEqual([`followup-1-${id}`, `followup-1-${id}`]);
    expect(m.of("telegram")).toHaveLength(0); // no alert while still retrying
    expect(leakedSecrets(logs.text())).toEqual([]);
  });

  it("retry succeeds -> counted once, failures reset to 0, schedule continues", async () => {
    captureLogs();
    mockServices({ resend: "fail" });
    const { id } = await seed();
    await processFollowups(env, at(2));

    vi.restoreAllMocks();
    captureLogs();
    const m = mockServices();
    await processFollowups(env, at(2, 11));
    const row = await lead(id);
    expect(m.of("resend")).toHaveLength(1);
    expect(row.followups_sent).toBe(1);
    expect(row.followup_failures).toBe(0);
    expect(row.next_followup_at).toBe("2026-12-06T10:00:00.000Z"); // day 5
  });

  it("gives up after 2 retries: stops the sequence and alerts the owner exactly once", async () => {
    captureLogs();
    const m = mockServices({ resend: "fail" });
    const { id } = await seed();

    const runs = [at(2, 10), at(2, 11), at(2, 12)];
    const results = [];
    for (const t of runs) results.push(await processFollowups(env, t));
    expect(results.map((r) => [r.retrying, r.gaveUp])).toEqual([
      [1, 0],
      [1, 0],
      [0, 1],
    ]);

    for (const t of [at(2, 13), at(5), at(10)]) await processFollowups(env, t); // nothing more
    expect(m.of("resend")).toHaveLength(3); // 1 attempt + 2 retries

    const alerts = m.of("telegram", "sendMessage");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.body.text).toContain("Gave up on follow-up 1");
    expect(alerts[0]!.body.text).toContain("Jane &lt;Smith&gt;");

    const row = await lead(id);
    expect(row.followups_sent).toBe(0);
    expect(row.next_followup_at).toBe(null);
    expect(row.status).toBe("new");
  });

  it("a failure never re-schedules a lead the owner closed in the meantime", async () => {
    const { id } = await seed();
    await claimFollowup(env.DB, id, 0, "2026-12-06T10:00:00.000Z", T0);
    await env.DB.prepare("UPDATE leads SET status = 'booked', next_followup_at = NULL WHERE id = ?").bind(id).run();
    await followupFailed(env.DB, id, 0, "2026-12-03T11:00:00.000Z", T0);
    expect((await lead(id)).next_followup_at).toBe(null);
  });
});

describe("scheduled() handler", () => {
  it("runs the follow-up engine on the cron trigger", async () => {
    const m = mockServices();
    const { id } = await seed();
    const controller = createScheduledController({ scheduledTime: at(2), cron: "0 * * * *" });
    const ctx = createExecutionContext();
    await worker.scheduled(controller, env, ctx);
    await waitOnExecutionContext(ctx); // the engine runs inside ctx.waitUntil
    expect((await lead(id)).followups_sent).toBe(1);
    expect(m.of("resend")).toHaveLength(1);
    expect(m.of("telegram")).toHaveLength(0); // 10:00 -> no daily summary
  });

  it("syncs every lead it touched to the sheet in ONE request", async () => {
    const m = mockServices();
    const ids = [];
    for (const e of ["a@example.com", "b@example.com", "c@example.com"]) ids.push((await seed({ email: e })).id);
    await runCron(env, at(2));
    const posts = m.of("sheet", "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.action).toBe("upsert");
    const rows = posts[0]!.body.rows as { id: string; cells: unknown[] }[];
    expect(rows.map((r) => r.id).sort()).toEqual(ids.sort());
    expect(rows.every((r) => r.cells[9] === 1)).toBe(true); // "Follow-ups sent" = 1
  });

  it("at 18:00 UK the cron also sends the daily summary (follow-ups wait: outside hours)", async () => {
    const m = mockServices();
    await seed();
    await runCron(env, new Date("2026-12-03T18:00:00Z"));
    expect(m.of("resend")).toHaveLength(0);
    expect(m.of("telegram", "sendMessage")[0]!.body.text).toContain("Daily summary");
    expect(m.of("sheet", "POST")[0]!.body.action).toBe("replace");
  });
});
