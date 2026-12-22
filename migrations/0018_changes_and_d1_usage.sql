-- What changed, in order: the place list and place pages are cached, and a cache only has to read
-- the places changed since it was filled (service.ts). place_id '' = everything may have changed.
CREATE TABLE changes (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  place_id   TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX changes_place ON changes (place_id, seq);
INSERT INTO changes (place_id) VALUES ('');
DELETE FROM settings WHERE key = 'data_version';

-- D1 rows read / written by this app per UTC day (d1.ts)
CREATE TABLE d1_usage (
  day     TEXT PRIMARY KEY,
  read    INTEGER NOT NULL DEFAULT 0,
  written INTEGER NOT NULL DEFAULT 0
);

-- A failed Tabelog fetch used to count as a refresh: make places without a rating due again
UPDATE places SET ratings_updated_at = NULL WHERE tabelog_url IS NOT NULL AND tabelog_rating IS NULL;
