-- A send made with a time to go out at (`--at`). The cron sends it from then on, and clears the time
-- when no row is left to send. NULL for every other send, which the cron leaves alone.
ALTER TABLE sends ADD COLUMN send_at TEXT;
CREATE INDEX sends_due ON sends (send_at) WHERE send_at IS NOT NULL;
