-- Every Google Places API call, counted per Google quota day (Pacific time), entry point
-- (web / mcp / api / cron), operation + SKU tier (e.g. details.enterprise) and key (0 = primary,
-- 1 = fallback). Read before each call to keep to the daily budget (see worker/google.ts).
CREATE TABLE google_usage (
  day TEXT NOT NULL,
  src TEXT NOT NULL,
  op TEXT NOT NULL,
  key_idx INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, src, op, key_idx)
);

-- Google ratings now refresh every 30 days, Tabelog ones still every 6: each needs its own clock.
-- Start from the last refresh, moved back by up to 24 days at random so the places imported
-- together don't all come due on the same day again.
ALTER TABLE places ADD COLUMN google_rated_at INTEGER;
UPDATE places SET google_rated_at = ratings_updated_at - (abs(random()) % (24 * 86400))
  WHERE google_place_id IS NOT NULL AND ratings_updated_at IS NOT NULL;

-- Rating lookups made on the website: counted for visibility, not limited by the token quotas
ALTER TABLE usage ADD COLUMN web_lookups INTEGER NOT NULL DEFAULT 0;
