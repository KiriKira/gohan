-- Telegraph copy of each place (for Instant View in Telegram), and which reviews were already
-- announced in the Telegram feed chat.
ALTER TABLE places ADD COLUMN telegraph_path TEXT;
ALTER TABLE reviews ADD COLUMN announced_at INTEGER;
-- Everything posted before the feed existed counts as announced: no backlog flood
UPDATE reviews SET announced_at = created_at;
