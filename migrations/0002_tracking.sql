-- Migration number: 0002 	 tracking
-- What was sent for each lead, and whether Turnstile could verify it.

ALTER TABLE leads ADD COLUMN reply_sent_at TEXT;     -- ISO UTC when the instant reply was accepted by Resend; NULL = not sent
ALTER TABLE leads ADD COLUMN owner_alerted_at TEXT;  -- ISO UTC when the Telegram alert was delivered; NULL = not sent
ALTER TABLE leads ADD COLUMN verified INTEGER NOT NULL DEFAULT 1; -- 0 = saved while Turnstile was unreachable (no automated emails)
