-- WebP copy of AVIF photos (jpg/png/gif/webp originals don't need one): for browsers without AVIF
-- and for Telegram link previews / Instant View. NULL = none yet, '' = conversion failed.
ALTER TABLE photos ADD COLUMN alt_key TEXT;
