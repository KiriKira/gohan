-- Prefecture for the region › prefecture › city filter (`area` holds the municipality)
ALTER TABLE places ADD COLUMN prefecture TEXT;
CREATE INDEX places_prefecture ON places(prefecture, area);
