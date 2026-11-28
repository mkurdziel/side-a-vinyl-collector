ALTER TABLE album_addition_undo
    ADD COLUMN IF NOT EXISTS expected_discogs_id INTEGER,
    ADD COLUMN IF NOT EXISTS added_barcode_id INTEGER;
