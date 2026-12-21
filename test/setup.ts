import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeAll, beforeEach, vi } from "vitest";

// Safety net: tests must never reach the real Resend/Telegram/Turnstile.
// Tests mock fetch on top of this (vi.spyOn); restoring a spy falls back to this guard.
beforeAll(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).host;
    throw new Error(`Unexpected real network call to ${host} in tests`);
  });
});

// Every test starts with an empty database built from the real migrations/.
beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
