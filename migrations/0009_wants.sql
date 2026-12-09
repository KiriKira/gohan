-- 想吃: places a person hasn't eaten at yet and wants to try (a per-person bookmark)
CREATE TABLE wants (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  place_id    TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id, place_id)
) WITHOUT ROWID;
CREATE INDEX wants_place ON wants(place_id, created_at);
