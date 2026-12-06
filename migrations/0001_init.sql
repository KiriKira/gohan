-- Users are keyed by their Telegram user id
CREATE TABLE users (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  username    TEXT,
  avatar_url  TEXT,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,           -- sha256 of the cookie value
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX sessions_user ON sessions(user_id);

-- Personal access tokens for the MCP endpoint
CREATE TABLE api_tokens (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  last_used_at  INTEGER,
  created_at    INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE places (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  address             TEXT,
  area                TEXT,
  genre               TEXT,
  lat                 REAL NOT NULL,
  lng                 REAL NOT NULL,
  google_url          TEXT,
  google_place_id     TEXT UNIQUE,
  google_rating       REAL,
  google_count        INTEGER,
  tabelog_url         TEXT UNIQUE,
  tabelog_rating      REAL,
  tabelog_count       INTEGER,
  ratings_updated_at  INTEGER,
  created_by          INTEGER REFERENCES users(id),
  created_at          INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at          INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE reviews (
  id          TEXT PRIMARY KEY,
  place_id    TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  verdict     TEXT NOT NULL CHECK (verdict IN ('must', 'ok', 'filler', 'bad')),
  body        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX reviews_place ON reviews(place_id, created_at);
CREATE INDEX reviews_user ON reviews(user_id);

-- Photos are uploaded first (review_id NULL) and attached when the review is posted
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
CREATE INDEX photos_review ON photos(review_id, position);
