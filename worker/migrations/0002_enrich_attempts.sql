-- Failed summaries back off (1 h, 2 h, 4 h … up to a week) and go after never-tried saves, so a
-- few saves the model always refuses can't hold up the rest of the queue. Nothing is given up.
ALTER TABLE save_meta ADD COLUMN enrich_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE save_meta ADD COLUMN enrich_retry_at TEXT;
