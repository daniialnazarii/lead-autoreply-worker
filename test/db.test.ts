import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { insertLead, listLeads, type NewLead } from "../src/db";

const lead: NewLead = {
  name: "Jane Smith",
  email: "jane@example.com",
  phone: "+447700900123",
  postcode: "N1 9GU",
  pest: "wasps",
  message: null,
  source: "/",
};

const T0 = "2026-12-05T10:00:00.000Z";
const at = (minutesAfterT0: number) => new Date(Date.parse(T0) + minutesAfterT0 * 60_000).toISOString();
const params = (now: string) => ({ now, nextFollowupAt: "2026-12-07T10:00:00.000Z", verified: true });

async function count(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM leads").first<{ n: number }>())!.n;
}

describe("insertLead", () => {
  it("stores a lead with status new, 0 follow-ups and the given times", async () => {
    const r = await insertLead(env.DB, lead, params(T0));
    expect(r.inserted).toBe(true);
    const row = await env.DB.prepare("SELECT * FROM leads").first<Record<string, unknown>>();
    expect(row).toMatchObject({
      created_at: T0,
      updated_at: T0,
      email: "jane@example.com",
      status: "new",
      followups_sent: 0,
      next_followup_at: "2026-12-07T10:00:00.000Z",
      source: "/",
    });
  });

  it("unsub_token is a random UUID, not the id, and unique per lead", async () => {
    await insertLead(env.DB, lead, params(T0));
    await insertLead(env.DB, { ...lead, email: "other@example.com" }, params(T0));
    const { results } = await env.DB.prepare("SELECT id, unsub_token FROM leads").all<{
      id: string;
      unsub_token: string;
    }>();
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.unsub_token).toMatch(uuid);
      expect(r.unsub_token).not.toBe(r.id);
      expect(r.unsub_token).not.toContain("jane");
    }
    expect(results[0]!.unsub_token).not.toBe(results[1]!.unsub_token);
  });

  describe("duplicate guard (same email + pest within 10 minutes)", () => {
    it("skips a resubmit 9 minutes later", async () => {
      await insertLead(env.DB, lead, params(T0));
      expect((await insertLead(env.DB, lead, params(at(9)))).inserted).toBe(false);
      expect(await count()).toBe(1);
    });

    it("allows the same email + pest after 10 minutes", async () => {
      await insertLead(env.DB, lead, params(T0));
      expect((await insertLead(env.DB, lead, params(at(11)))).inserted).toBe(true);
      expect(await count()).toBe(2);
    });

    it("allows the same email with a different pest", async () => {
      await insertLead(env.DB, lead, params(T0));
      expect((await insertLead(env.DB, { ...lead, pest: "bed_bugs" }, params(at(1)))).inserted).toBe(true);
      expect(await count()).toBe(2);
    });

    it("holds under simultaneous double-submits", async () => {
      const results = await Promise.all([1, 2, 3].map(() => insertLead(env.DB, lead, params(T0))));
      expect(results.filter((r) => r.inserted)).toHaveLength(1);
      expect(await count()).toBe(1);
    });
  });
});

describe("listLeads", () => {
  it("returns newest first, respects limit, and never includes unsub_token", async () => {
    await insertLead(env.DB, { ...lead, email: "a@example.com" }, params(at(0)));
    await insertLead(env.DB, { ...lead, email: "b@example.com" }, params(at(1)));
    await insertLead(env.DB, { ...lead, email: "c@example.com" }, params(at(2)));
    const rows = await listLeads(env.DB, 2);
    expect(rows.map((r) => r.email)).toEqual(["c@example.com", "b@example.com"]);
    expect(rows[0]).not.toHaveProperty("unsub_token");
  });
});
