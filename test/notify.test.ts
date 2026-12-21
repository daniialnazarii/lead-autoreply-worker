import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLead, insertLead } from "../src/db";
import { notifyNewLead, unsubUrl, type SavedLead } from "../src/notify";
import { captureLogs, leakedSecrets, mockServices } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const NOW = "2026-12-05T10:00:00.000Z";

async function saveLead(verified = true, email = "jane@example.com"): Promise<SavedLead> {
  const data = {
    name: "Jane <b>Smith</b>",
    email,
    phone: "+447700900123",
    postcode: "N1 9GU",
    pest: "wasps" as const,
    message: null,
    source: "/",
  };
  const r = await insertLead(env.DB, data, { now: NOW, nextFollowupAt: verified ? NOW : null, verified });
  if (!r.inserted) throw new Error("insert failed");
  return { ...data, id: r.id, unsubToken: r.unsubToken, status: "new", verified: verified ? 1 : 0 };
}

describe("unsubUrl", () => {
  it("builds the link and tolerates a trailing slash", () => {
    expect(unsubUrl("https://x.test/", "tok")).toBe("https://x.test/unsubscribe?t=tok");
  });
});

describe("notifyNewLead", () => {
  it("happy path: emails the customer, alerts the owner, records both", async () => {
    const m = mockServices();
    const lead = await saveLead();
    await notifyNewLead(env, lead, "https://shield.test");

    const [email] = m.of("resend");
    expect(email!.body.to).toEqual(["jane@example.com"]);
    expect(email!.body.html).toContain(`https://shield.test/unsubscribe?t=${lead.unsubToken}`);
    expect(email!.body.html).not.toContain("<b>Smith</b>"); // escaped

    const [alert] = m.of("telegram", "sendMessage");
    expect(alert!.body.chat_id).toBe("111");
    expect(alert!.body.parse_mode).toBe("HTML");
    expect(alert!.body.text).toContain("Instant reply: sent");
    expect(alert!.body.text).not.toContain("<b>Smith</b>");
    expect(alert!.body.text).not.toContain(lead.unsubToken); // token stays out of Telegram

    const row = (await getLead(env.DB, lead.id))!;
    expect(row.reply_sent_at).not.toBe(null);
    expect(row.owner_alerted_at).not.toBe(null);

    // Threading: our own Message-ID on the first email, stored with Resend's id.
    const messageId = `<reply.${lead.id}@shield.test>`;
    expect((email!.body.headers as Record<string, string>)["Message-ID"]).toBe(messageId);
    expect(row.reply_message_id).toBe(messageId);
    expect(row.reply_email_id).toBe("email_test_123");
  });

  it("Resend fails: owner is still alerted, with FAILED and the reason", async () => {
    const logs = captureLogs();
    const m = mockServices({ resend: "fail" });
    const lead = await saveLead();
    await notifyNewLead(env, lead, "https://shield.test");

    expect(m.of("telegram", "sendMessage")[0]!.body.text).toContain("FAILED");
    const row = (await getLead(env.DB, lead.id))!;
    expect(row.reply_sent_at).toBe(null);
    expect(row.owner_alerted_at).not.toBe(null);
    expect(logs.text()).toContain("Instant reply failed");
  });

  it("Telegram fails: email still sent, failure logged, owner_alerted_at stays NULL", async () => {
    const logs = captureLogs();
    mockServices({ telegram: "fail" });
    const lead = await saveLead();
    await notifyNewLead(env, lead, "https://shield.test");

    const row = (await getLead(env.DB, lead.id))!;
    expect(row.reply_sent_at).not.toBe(null);
    expect(row.owner_alerted_at).toBe(null);
    expect(logs.text()).toContain("Owner alert failed");
  });

  it("unverified lead: no customer email, owner gets an UNVERIFIED alert", async () => {
    const m = mockServices();
    const lead = await saveLead(false);
    await notifyNewLead(env, lead, "https://shield.test");

    expect(m.of("resend")).toHaveLength(0);
    const text = m.of("telegram", "sendMessage")[0]!.body.text as string;
    expect(text).toContain("UNVERIFIED");
    expect(text).toContain("skipped (unverified)");
    expect((await getLead(env.DB, lead.id))!.reply_sent_at).toBe(null);
  });

  it("never logs secret values, even when everything fails", async () => {
    const logs = captureLogs();
    const m = mockServices({ resend: "fail", telegram: "fail" });
    await notifyNewLead(env, await saveLead(), "https://shield.test"); // APIs answer with errors
    m.spy.mockRejectedValue(new Error("network down"));
    await notifyNewLead(env, await saveLead(true, "b@example.com"), "https://shield.test"); // network errors

    expect(logs.lines.length).toBeGreaterThan(0);
    expect(leakedSecrets(logs.text())).toEqual([]);
  });
});
