-- Which Google place a search (name, spot, cid) came to, so the same link previewed, added or
-- added again needs no second search (worker/links.ts). Only place ids: Google allows storing them.
-- Entries older than 180 days are cleaned up by the cron and looked up again.
CREATE TABLE google_matches (
  query TEXT PRIMARY KEY,
  place_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) WITHOUT ROWID;
CREATE INDEX google_matches_created ON google_matches (created_at);
