-- JPEG copy for link previews / Telegram Instant View, which can't show AVIF.
-- 0 = none, 1 = stored at jpg/<r2_key>.jpg, 2 = conversion failed (not retried),
-- 3 = queued (Telegram asked for it; the hourly cron converts it)
ALTER TABLE photos ADD COLUMN preview INTEGER NOT NULL DEFAULT 0;
