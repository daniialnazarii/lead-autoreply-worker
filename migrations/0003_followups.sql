-- Migration number: 0003 	 followups
-- Threading for follow-ups + safe retries.

ALTER TABLE leads ADD COLUMN reply_email_id TEXT;     -- Resend's id for the instant reply (debugging / lookups)
ALTER TABLE leads ADD COLUMN reply_message_id TEXT;   -- Message-ID header WE set on the instant reply; follow-ups use it for In-Reply-To/References
ALTER TABLE leads ADD COLUMN followup_failures INTEGER NOT NULL DEFAULT 0; -- failed attempts at the current follow-up; reset to 0 after a success
