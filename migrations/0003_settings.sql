-- Site-wide settings that admins can change at runtime
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_by  INTEGER,
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
