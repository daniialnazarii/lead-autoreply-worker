-- Migration number: 0004 	 meta_and_status_time

-- Small key/value store for one-off markers:
--   daily_summary      -> last London date the 18:00 summary was claimed (e.g. 2026-12-05)
--   alert:<type>       -> ISO time the last Telegram error alert of that type was sent
CREATE TABLE IF NOT EXISTS meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- When the status last changed (button press / unsubscribe): lets the summary count "booked today".
ALTER TABLE leads ADD COLUMN status_changed_at TEXT;
