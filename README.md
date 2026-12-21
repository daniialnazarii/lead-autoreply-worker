# Instant enquiry reply and quote follow-ups

Small businesses lose work when they reply to enquiries too slowly or forget to follow up. This project handles both: it answers a quote request by email within a minute, alerts the owner on Telegram, and follows up until someone deals with the lead.

Built with TypeScript, Hono, Cloudflare Workers, D1 (SQLite), Resend, the Telegram Bot API and Google Apps Script. It runs on free tiers only.

> "Shield Pest Control, North London" is a made-up business. This is a portfolio project. **A live demo is available on request.**

## What it does

1. A customer fills in the quote form.
2. The lead is validated, checked for spam and saved.
3. The customer gets an email reply within 60 seconds.
4. The owner gets a Telegram alert with three buttons: **Replied**, **Booked** and **Lost**.
5. If nothing happens, the customer gets follow-up emails on days 2, 5 and 10.
6. Follow-ups stop as soon as the owner presses a button or the customer unsubscribes.
7. Every lead is copied to a Google Sheet, and the owner gets a daily summary at 18:00 UK time.

## Architecture

```mermaid
flowchart LR
    form["Quote form"] -->|"POST /api/lead"| worker["Cloudflare Worker<br/>TypeScript + Hono"]
    cron["Hourly cron"] --> worker
    buttons["Owner presses a<br/>Telegram button"] -->|"POST /telegram"| worker
    unsub["Customer<br/>unsubscribes"] -->|"POST /unsubscribe"| worker

    worker <-->|"spam check"| turnstile["Cloudflare Turnstile"]
    worker <-->|"read and write leads"| db[("D1 database<br/>source of truth")]

    worker -->|"instant reply<br/>and follow-ups"| resend["Resend<br/>customer email"]
    worker -->|"alerts and<br/>daily summary"| telegram["Telegram<br/>owner"]
    worker -->|"copy of each lead"| sheet["Google Sheet<br/>read-only mirror"]
```

D1 holds the real data. The Google Sheet is only a copy, so an edit or mistake there never affects a lead.

## Features

**Reliable sending**
- **No double sends:** the Worker claims a follow-up in the database before sending it, so two overlapping runs can't both send the same one. Retries reuse an idempotency key, which lets Resend drop duplicates.
- **Safe retries:** a failed follow-up is retried twice, an hour apart. After that the system gives up and tells the owner.
- **No silent failures:** if an email fails, the lead is kept and the Telegram alert says so. If the database fails, the lead's details go straight to the owner.

**Considerate follow-ups**
- **UK sending hours:** follow-ups only go out between 09:00 and 18:00 London time. The cron runs in UTC, and the code handles the GMT/BST change.
- **One email thread:** follow-ups are sent as replies to the first email.
- **Easy to stop:** every email has an unsubscribe link and supports one-click unsubscribe. Opening the link only shows a confirm button, because mail scanners open links automatically.

**Security and spam**
- **Spam checks:** a hidden honeypot field and Cloudflare Turnstile, both checked on the server.
- **Protected endpoints:** the Telegram webhook and admin routes compare secrets in constant time, and only the owner's button presses count.
- **Safe output:** user input is escaped in emails and Telegram messages, and values that look like formulas are stored as plain text in the Sheet.

**Testing**
- 220 automated tests run in the Workers runtime against a local D1 database, with real network calls blocked.

## Setup

You need [Node.js](https://nodejs.org/) 22.12 or later, and free accounts with Cloudflare, Resend, Telegram and Google. Commands are for PowerShell.

### 1. Run it locally

```powershell
git clone https://github.com/daniialnazarii/lead-autoreply-worker.git
cd lead-autoreply-worker
npm install
Copy-Item .dev.vars.example .dev.vars
npx wrangler d1 migrations apply lead-autoreply-db --local
npm run dev
```

Open <http://localhost:8787>. The form works and saves leads straight away. Emails, Telegram alerts and the Sheet need the values in the next step.

### 2. Fill in `.dev.vars`

This file is git-ignored. Never commit it.

| Name | What it is |
| --- | --- |
| `RESEND_API_KEY` | API key from Resend |
| `TELEGRAM_TOKEN` | Bot token from [@BotFather](https://t.me/BotFather) |
| `TELEGRAM_WEBHOOK_SECRET` | A long random string you make up (letters, numbers, `_` and `-` only) |
| `OWNER_CHAT_ID` | Your Telegram chat ID, the only account whose button presses count |
| `REPLY_TO` | The address customers' replies go to |
| `TURNSTILE_SECRET` | Already set to Cloudflare's always-pass test key for local use |
| `ADMIN_KEY` | Another long random string, for the admin routes |
| `SHEET_WEBHOOK_URL` | Web app URL from step 5 (leave empty to skip the Sheet) |
| `SHEET_SECRET` | A third random string, shared with the Apps Script |

To find your chat ID, send your bot a message, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` before you register the webhook.

Until you verify a domain with Resend, its test sender only delivers to your own Resend account address.

### 3. Point it at your own accounts

```powershell
npx wrangler login
npx wrangler d1 create lead-autoreply-db
```

Then change these values:

- **`wrangler.toml`:** `database_id` (printed by the command above), `PUBLIC_BASE_URL` (for example `https://your-worker.workers.dev`), `TELEGRAM_BOT_USERNAME`, and `FROM_EMAIL` if you have a verified domain.
- **`public/index.html`:** the Turnstile site key. Create a widget for your `workers.dev` hostname in the Cloudflare dashboard.

### 4. Deploy

```powershell
npx wrangler d1 migrations apply lead-autoreply-db --remote
npm run deploy
npx wrangler secret put RESEND_API_KEY
```

Repeat `secret put` for every name in the table above. In production, use your widget's real secret for `TURNSTILE_SECRET`.

Then tell Telegram where to send button presses:

```powershell
$token = "<TELEGRAM_TOKEN>"
Invoke-RestMethod -Method Post "https://api.telegram.org/bot$token/setWebhook" -Body @{
  url             = "<PUBLIC_BASE_URL>/telegram"
  secret_token    = "<TELEGRAM_WEBHOOK_SECRET>"
  allowed_updates = '["callback_query"]'
}
```

### 5. Connect the Google Sheet (optional)

1. Create a Google Sheet, open **Extensions → Apps Script**, and paste in [`apps-script/mirror.gs`](apps-script/mirror.gs).
2. In **Project Settings → Script properties**, add `SHEET_SECRET` with the same value as the Worker's.
3. Run `setup()` once from the editor and accept the permissions.
4. Choose **Deploy → New deployment → Web app**. Set **Execute as** to yourself and **Who has access** to **Anyone**. The shared secret is what protects it.
5. Save the web app URL as the Worker's `SHEET_WEBHOOK_URL` secret.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the local server |
| `npm test` | Run the tests |
| `npm run check` | Check `.dev.vars` and types, run the tests, and do a deploy dry run |
| `npm run deploy` | Deploy to Cloudflare |
| `npx wrangler d1 migrations apply lead-autoreply-db --local` | Update the local database schema (`--remote` for production) |
| `npx wrangler dev --test-scheduled` | Run locally with a `/__scheduled` URL that triggers the cron |
| `npx wrangler tail` | Watch production logs live |

To see the whole follow-up sequence in about 10 minutes, set `FOLLOWUP_UNIT=minutes` and `IGNORE_QUIET_HOURS=true` in `.dev.vars`. Then run `npx wrangler dev --test-scheduled` and open `/__scheduled` each time a follow-up is due.

## Roadmap

- [x] Quote form, validation and spam checks
- [x] Lead storage in D1
- [x] Instant email reply and Telegram alerts
- [x] Follow-ups on days 2, 5 and 10
- [x] Google Sheet mirror, error alerts and daily summary
- [ ] Optional: stop follow-ups when the customer replies, personalised first lines, weekly conversion report
- [ ] Planned: an AI voice receptionist add-on
- [ ] Demo video and screenshots, once the voice receptionist works
