-- 1) Reviews: the verdict becomes optional, so a post can be just photos (e.g. an agent drops
--    pictures first; the verdict and text come later).
--    SQLite can't relax a CHECK in place, so the table is rebuilt. photos references reviews
--    with ON DELETE CASCADE, so photos is moved aside first: dropping reviews while photos
--    still points at it would cascade-delete every photo row.
PRAGMA defer_foreign_keys = on;

CREATE TABLE photos_backup AS SELECT * FROM photos;
DROP TABLE photos;

CREATE TABLE reviews_new (
  id          TEXT PRIMARY KEY,
  place_id    TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  verdict     TEXT CHECK (verdict IS NULL OR verdict IN ('must', 'ok', 'filler', 'bad')),
  body        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
INSERT INTO reviews_new (id, place_id, user_id, verdict, body, created_at, updated_at)
  SELECT id, place_id, user_id, verdict, body, created_at, updated_at FROM reviews;
DROP TABLE reviews;
ALTER TABLE reviews_new RENAME TO reviews;
CREATE INDEX reviews_place ON reviews(place_id, created_at);
CREATE INDEX reviews_user ON reviews(user_id);

CREATE TABLE photos (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  review_id   TEXT REFERENCES reviews(id) ON DELETE CASCADE,
  r2_key      TEXT NOT NULL,
  width       INTEGER,
  height      INTEGER,
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
INSERT INTO photos (id, user_id, review_id, r2_key, width, height, position, created_at)
  SELECT id, user_id, review_id, r2_key, width, height, position, created_at FROM photos_backup;
DROP TABLE photos_backup;
CREATE INDEX photos_review ON photos(review_id, position);
CREATE INDEX photos_unattached ON photos(created_at) WHERE review_id IS NULL;

-- 2) Daily usage per user for API-token traffic (MCP + scripts), to stay inside the free tier
CREATE TABLE usage (
  day      TEXT NOT NULL,              -- UTC date, matches Cloudflare's daily reset
  user_id  INTEGER NOT NULL,
  calls    INTEGER NOT NULL DEFAULT 0,
  writes   INTEGER NOT NULL DEFAULT 0,
  photos   INTEGER NOT NULL DEFAULT 0,
  lookups  INTEGER NOT NULL DEFAULT 0, -- calls that hit Google / Tabelog
  PRIMARY KEY (day, user_id)
) WITHOUT ROWID;

-- 3) One-time upload links, so an agent can `curl -F file=@photo.jpg <url>` without the token
CREATE TABLE upload_tickets (
  id          TEXT PRIMARY KEY,        -- sha256 of the secret in the URL
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  remaining   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
