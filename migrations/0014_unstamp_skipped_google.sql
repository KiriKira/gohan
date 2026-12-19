-- Places whose Google place id was saved while the Google budget was used up (editing via MCP)
-- got google_rated_at stamped without a rating, so the cron waited 30 days and a manual refresh
-- skipped Google for a day. Make them due again.
UPDATE places SET google_rated_at = NULL
  WHERE google_place_id IS NOT NULL AND google_rating IS NULL AND google_count IS NULL AND google_rated_at IS NOT NULL;
