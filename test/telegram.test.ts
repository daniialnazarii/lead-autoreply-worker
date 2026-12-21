import { afterEach, describe, expect, it, vi } from "vitest";
import { formatLeadAlert, leadKeyboard, parseCallbackData, tgCall, type AlertLead } from "../src/telegram";
import { leakedSecrets, mockServices } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const ID = "9f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const lead: AlertLead = {
  id: ID,
  name: "Jane Smith",
  email: "jane@example.com",
  phone: "+447700900123",
  postcode: "N1 9GU",
  pest: "wasps",
  message: "Nest under the roof",
  source: "/?utm_source=google",
  status: "new",
  verified: 1,
};

describe("formatLeadAlert", () => {
  it("shows the lead details, reply result and status", () => {
    const t = formatLeadAlert(lead, { kind: "sent" });
    expect(t).toContain("New lead — wasps");
    expect(t).toContain("Jane Smith");
    expect(t).toContain("+447700900123");
    expect(t).toContain("✉️ Instant reply: sent");
    expect(t).toContain("🆕 New");
  });

  it("escapes customer text so it can't inject Telegram HTML", () => {
    const t = formatLeadAlert(
      { ...lead, name: "<b>Boss</b>", message: `<a href="https://evil.example">click</a> & more` },
      { kind: "sent" },
    );
    expect(t).not.toContain("<b>Boss</b>");
    expect(t).not.toContain('<a href="https://evil.example">');
    expect(t).toContain("&lt;b&gt;Boss&lt;/b&gt;");
    expect(t).toContain("&amp; more");
  });

  it("flags a failed reply with the (escaped) reason", () => {
    const t = formatLeadAlert(lead, { kind: "failed", reason: "Resend HTTP 403: <nope>" });
    expect(t).toContain("<b>FAILED</b>");
    expect(t).toContain("&lt;nope&gt;");
  });

  it("warns about unverified leads", () => {
    const t = formatLeadAlert({ ...lead, verified: 0 }, { kind: "skipped_unverified" });
    expect(t).toContain("UNVERIFIED");
    expect(t).toContain("skipped (unverified)");
  });

  it("shows the current status after a button press", () => {
    expect(formatLeadAlert({ ...lead, status: "booked" }, { kind: "unknown" })).toContain("✅ Booked");
  });
});

describe("leadKeyboard", () => {
  it("has Replied / Booked / Lost carrying action + lead id, within Telegram's 64-byte limit", () => {
    const buttons = leadKeyboard(ID).inline_keyboard[0]!;
    expect(buttons.map((b) => b.callback_data)).toEqual([`replied:${ID}`, `booked:${ID}`, `lost:${ID}`]);
    for (const b of buttons) expect(new TextEncoder().encode(b.callback_data).length).toBeLessThanOrEqual(64);
  });
});

describe("parseCallbackData", () => {
  it.each(["replied", "booked", "lost"])("accepts %s", (action) => {
    expect(parseCallbackData(`${action}:${ID}`)).toEqual({ action, leadId: ID });
  });

  it.each([
    undefined,
    42,
    "",
    "booked",
    `deleted:${ID}`, // not an owner action
    `unsubscribed:${ID}`, // owner can't fake an unsubscribe
    "booked:not-a-uuid",
    `booked:${ID}:extra`,
    `booked:${ID.toUpperCase()}`,
  ])("rejects %j", (data) => {
    expect(parseCallbackData(data)).toBe(null);
  });
});

describe("tgCall", () => {
  it("returns the API's description on failure, never the token", async () => {
    mockServices({ telegram: "fail" });
    const r = await tgCall("123456:test-telegram-token", "sendMessage", { chat_id: 1, text: "hi" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("chat not found");
      expect(leakedSecrets(r.error)).toEqual([]);
    }
  });
});
