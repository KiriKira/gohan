-- Google Places calls made by each token user (MCP / API), per Google quota day (Pacific time).
-- Users who are not admins are held to a daily number of real calls (see worker/google.ts);
-- usage.lookups is no longer written: lookups are counted here and in google_usage instead.
CREATE TABLE google_user_usage (
  day TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);
