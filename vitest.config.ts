import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs tests inside the real Workers runtime (Miniflare), using wrangler.toml for bindings.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        // Fake values for EVERY secret, so real ones from .dev.vars never reach tests.
        bindings: {
          TURNSTILE_SECRET: "test-turnstile-secret",
          ADMIN_KEY: "test-admin-key",
          RESEND_API_KEY: "test-resend-key",
          TELEGRAM_TOKEN: "123456:test-telegram-token",
          TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
          OWNER_CHAT_ID: "111",
          REPLY_TO: "owner@example.com",
          PUBLIC_BASE_URL: "https://shield.test",
          SHEET_WEBHOOK_URL: "https://script.google.com/macros/s/TEST-SHEET-ID/exec",
          SHEET_SECRET: "test-sheet-secret",
          // Read in Node, applied inside the Worker by test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
