// Shared test helpers: fake external services, capture logs, check for leaked secrets.
import { vi } from "vitest";

export type Service = "turnstile" | "resend" | "telegram" | "sheet";

export interface Call {
  service: Service;
  method: string; // Telegram method (sendMessage, ...), or the HTTP method
  body: Record<string, unknown>; // parsed JSON body ({} for form data / GET)
  url?: string; // sheet calls only (to check the redirect target)
}

export interface ServiceOptions {
  turnstile?: "pass" | "fail" | "unreachable";
  resend?: "ok" | "fail";
  telegram?: "ok" | "fail";
  /** ok | script says {ok:false} | HTML page instead of JSON | network error | redirect to a non-Google host */
  sheet?: "ok" | "fail" | "html" | "down" | "evil-redirect";
}

export const SHEET_ECHO_URL = "https://script.googleusercontent.com/macros/echo?user_content_key=TESTKEY";

/**
 * Replaces fetch with fakes for Turnstile, Resend and Telegram.
 * Responses are built inside each call: Workers forbid reading a body created
 * in another request's context (the test's), so a shared Response would fail.
 */
export function mockServices(opts: ServiceOptions = {}) {
  const { turnstile = "pass", resend = "ok", telegram = "ok", sheet = "ok" } = opts;
  const calls: Call[] = [];
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    // Only parse JSON bodies (Resend, Telegram); Turnstile sends multipart form data.
    let body: Record<string, unknown> = {};
    if (req.headers.get("Content-Type")?.includes("application/json")) {
      body = (await req.json()) as Record<string, unknown>;
    }

    if (url.host === "challenges.cloudflare.com") {
      calls.push({ service: "turnstile", method: "POST", body });
      if (turnstile === "unreachable") throw new Error("network down");
      return json({ success: turnstile === "pass" });
    }
    if (url.host === "api.resend.com") {
      calls.push({ service: "resend", method: "POST", body: { ...body, _headers: Object.fromEntries(req.headers) } });
      return resend === "ok"
        ? json({ id: "email_test_123" })
        : json({ statusCode: 403, name: "validation_error", message: "You can only send testing emails to your own email address" }, 403);
    }
    if (url.host === "api.telegram.org") {
      const method = url.pathname.split("/").pop() ?? "";
      calls.push({ service: "telegram", method, body });
      return telegram === "ok"
        ? json({ ok: true, result: { message_id: 42 } })
        : json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, 400);
    }
    // Apps Script web app: POST -> 302 to googleusercontent.com -> GET returns the JSON result.
    if (url.host === "script.google.com") {
      calls.push({ service: "sheet", method: req.method, body, url: req.url });
      if (sheet === "down") throw new Error("network down");
      const location = sheet === "evil-redirect" ? "https://evil.example/steal" : SHEET_ECHO_URL;
      return new Response(null, { status: 302, headers: { Location: location } });
    }
    if (url.host === "script.googleusercontent.com") {
      calls.push({ service: "sheet", method: req.method, body, url: req.url });
      if (sheet === "html") return new Response("<html>Sign in to continue</html>", { headers: { "Content-Type": "text/html" } });
      return sheet === "fail" ? json({ ok: false, error: "unauthorized" }) : json({ ok: true, updated: 1 });
    }
    throw new Error(`Unexpected network call to ${url.host}`);
  });

  return {
    spy,
    calls,
    of: (service: Service, method?: string) =>
      calls.filter((c) => c.service === service && (method === undefined || c.method === method)),
  };
}

/** Silences console output and records it so tests can inspect it. */
export function captureLogs() {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(record);
  }
  return { lines, text: () => lines.join("\n") };
}

// The fake secret values configured in vitest.config.ts.
export const TEST_SECRETS = [
  "test-resend-key",
  "test-telegram-token",
  "test-webhook-secret",
  "test-admin-key",
  "test-turnstile-secret",
  "test-sheet-secret",
  "TEST-SHEET-ID", // the unique part of the (secret) sheet web-app URL
];

export function leakedSecrets(text: string): string[] {
  return TEST_SECRETS.filter((s) => text.includes(s));
}
