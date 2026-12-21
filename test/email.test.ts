import { afterEach, describe, expect, it, vi } from "vitest";
import { instantReply, sendEmail } from "../src/email";
import { escapeHtml } from "../src/html";
import { captureLogs, leakedSecrets, mockServices } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const base = {
  name: "Jane",
  pest: "rats_mice",
  postcode: "N1 9GU",
  hasPhone: true,
  businessName: "Shield Pest Control",
  unsubUrl: "https://shield.test/unsubscribe?t=abc",
};

describe("escapeHtml", () => {
  it("escapes the five HTML special characters", () => {
    expect(escapeHtml(`<a href="x">Tom & 'Jerry'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;",
    );
  });
});

describe("instantReply (template 1)", () => {
  it("uses the spec wording with a readable pest name", () => {
    const e = instantReply(base);
    expect(e.text).toContain("Thanks Jane, we've got your request about rats or mice in N1 9GU.");
    expect(e.text).toContain("We'll call you within 1 working day. Urgent? Call 020 0000 0000.");
    expect(e.subject).toContain("Shield Pest Control");
  });

  it("doesn't promise a call when no phone was given", () => {
    const e = instantReply({ ...base, hasPhone: false });
    expect(e.text).toContain("We'll be in touch within 1 working day.");
    expect(e.text).not.toContain("call you");
  });

  it("has an unsubscribe link in both HTML and text", () => {
    const e = instantReply(base);
    expect(e.html).toContain('href="https://shield.test/unsubscribe?t=abc"');
    expect(e.text).toContain("Unsubscribe: https://shield.test/unsubscribe?t=abc");
  });

  it("escapes customer text in the HTML version", () => {
    const e = instantReply({ ...base, name: `<script>alert("x")</script>` });
    expect(e.html).not.toContain("<script>");
    expect(e.html).toContain("&lt;script&gt;");
  });
});

describe("sendEmail", () => {
  const params = {
    apiKey: "test-resend-key",
    from: "Shield <onboarding@resend.dev>",
    replyTo: "owner@example.com",
    to: "jane@example.com",
    content: instantReply(base),
    unsubUrl: base.unsubUrl,
    idempotencyKey: "reply-123",
  };

  it("sends the right payload: reply-to, idempotency key, one-click unsubscribe headers", async () => {
    const m = mockServices();
    const r = await sendEmail(params);
    expect(r).toEqual({ ok: true, id: "email_test_123" });
    const body = m.of("resend")[0]!.body as Record<string, any>;
    expect(body.to).toEqual(["jane@example.com"]);
    expect(body.reply_to).toBe("owner@example.com");
    expect(body._headers["idempotency-key"]).toBe("reply-123");
    expect(body.headers["List-Unsubscribe"]).toBe(`<${base.unsubUrl}>`);
    expect(body.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });

  it("sends only the expected fields — no tracking options of any kind", async () => {
    const m = mockServices();
    await sendEmail({ ...params, extraHeaders: { "Message-ID": "<x@y>" } });
    const body = m.of("resend")[0]!.body as Record<string, any>;
    const { _headers, ...payload } = body; // _headers = HTTP headers recorded by the test fake
    expect(Object.keys(payload).sort()).toEqual(["from", "headers", "html", "reply_to", "subject", "text", "to"]);
    expect(Object.keys(body.headers).sort()).toEqual(["List-Unsubscribe", "List-Unsubscribe-Post", "Message-ID"]);
    expect(JSON.stringify(payload)).not.toMatch(/track/i);
  });

  it("returns an error with status + message, never the API key", async () => {
    mockServices({ resend: "fail" });
    const r = await sendEmail(params);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("403");
      expect(r.error).toContain("only send testing emails");
      expect(leakedSecrets(r.error)).toEqual([]);
    }
  });

  it("never throws on network errors", async () => {
    captureLogs();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const r = await sendEmail(params);
    expect(r).toEqual({ ok: false, error: "Resend request failed: network down" });
  });
});
