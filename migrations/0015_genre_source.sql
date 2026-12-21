-- Where a place's genre came from: 'user' (typed in), 'tabelog' or 'google' (the place type,
-- e.g. ラーメン屋). With a Tabelog page its genre wins: a lookup or rating refresh that reads
-- the page replaces any genre that nobody typed in. Existing rows are NULL (unknown), and get
-- Tabelog's genre at their next Tabelog refresh.
ALTER TABLE places ADD COLUMN genre_src TEXT;

-- Places saved with a Tabelog link but no genre (the page could not be read then): refresh them
-- first, so their genre fills in within a day instead of at the next weekly refresh.
UPDATE places SET ratings_updated_at = NULL WHERE tabelog_url IS NOT NULL AND (genre IS NULL OR genre = '');
