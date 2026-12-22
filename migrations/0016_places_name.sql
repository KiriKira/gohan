-- Adding a place looks for one with the same name: without an index that reads the whole table
CREATE INDEX places_name ON places(name);
