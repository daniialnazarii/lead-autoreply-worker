-- Migration number: 0001 	 create_leads
-- Leads table: the source of truth. All times are ISO 8601 UTC strings.

CREATE TABLE IF NOT EXISTS leads (
  id               TEXT PRIMARY KEY,            -- crypto.randomUUID()
  created_at       TEXT NOT NULL,               -- ISO UTC
  name             TEXT NOT NULL,
  email            TEXT NOT NULL,
  phone            TEXT,                        -- stored as +44...
  postcode         TEXT NOT NULL,               -- UK format, upper case
  pest             TEXT NOT NULL,               -- rats_mice | wasps | bed_bugs | cockroaches | other
  message          TEXT,
  status           TEXT NOT NULL DEFAULT 'new', -- new | replied | booked | lost | unsubscribed
  followups_sent   INTEGER NOT NULL DEFAULT 0,  -- 0..3
  next_followup_at TEXT,                        -- ISO UTC; NULL when status != 'new'
  unsub_token      TEXT NOT NULL UNIQUE,        -- separate random UUID, never derived from id/email
  source           TEXT,                        -- page URL or UTM
  updated_at       TEXT NOT NULL
);

-- Cron: find leads due a follow-up.
CREATE INDEX IF NOT EXISTS idx_leads_due ON leads (status, next_followup_at);

-- Duplicate guard: same email + pest within the last 10 minutes.
CREATE INDEX IF NOT EXISTS idx_leads_dedupe ON leads (email, pest, created_at);
