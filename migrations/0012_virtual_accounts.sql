-- 1) Site admins are kept in the database. ADMIN_TELEGRAM_IDS (the owner) is always an admin and
--    is the only one who can make or unmake others (through MCP). Telegram group admins no longer
--    become site admins automatically.
ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;

-- 2) Virtual accounts: lists collected from the web (e.g. every ramen shop a YouTuber visited),
--    kept apart from what friends ate or want to eat. A virtual account is a users row with a
--    negative id (Telegram ids are positive, and nobody can log in as it); admins create it over
--    MCP and post as it, so its verdicts and notes are ordinary reviews that never count toward
--    friends' ones.
ALTER TABLE users ADD COLUMN bio TEXT;
ALTER TABLE users ADD COLUMN link TEXT;

-- Which places a virtual account lists (with or without a note there), so it can also list a
-- shop friends added first. The friends' own list (小众点评) is derived instead: a place is on it
-- when a real person added it, posted there or saved it to 想吃, so a listed shop shows up for
-- friends as soon as one of them posts there.
CREATE TABLE listings (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  place_id    TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id, place_id)
) WITHOUT ROWID;
CREATE INDEX listings_place ON listings(place_id);
CREATE INDEX places_creator ON places(created_by);
