-- When the cron last tried to find the Google place for a link without a place id
ALTER TABLE places ADD COLUMN google_checked_at INTEGER;
