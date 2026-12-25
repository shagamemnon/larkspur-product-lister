-- Anchor words.
--
-- Measured against the 48 hand-labelled images in ingest-results/results.json,
-- the model's failure is not OCR and not resolution — it is a missing domain
-- prior. These are bare replacement parts shot on a plain background, so a
-- framed sheet of glass is visually indistinguishable from a picture frame,
-- and qwen3.8-27b says exactly that:
--
--   36 of 48 outputs contain NO appliance word at all (5 of 48 ground-truth
--      titles lack one);
--    3 of 48 outputs name a brand (every ground-truth title does);
--   19 of 48 images are a flat framed glass panel, and the model called them
--      picture frames, window frames, ceiling light panels, shadow boxes and
--      a wall mirror.
--
-- Raising reasoning_effort to xhigh does not help — it changes "Label Maker"
-- into "Printer Belt Assembly". The fix has to be supplied, not computed, so
-- this migration gives the table somewhere to keep the anchors:
--
--   appliance   the word the model never produces on its own
--   part_noun   the normalised head noun, joined to a vocabulary of confusions
--   brands      a JSON array, because 26 of the 48 titles list several brands
--               (the parts are cross-compatible and the fitment list IS the
--               title) — a single `brand` column cannot represent them
--   qualifiers  position/variant words (upper, in-door, french door, ...)

ALTER TABLE image_metadata ADD COLUMN brands TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(brands) AND json_type(brands) = 'array');
ALTER TABLE image_metadata ADD COLUMN appliance TEXT;
ALTER TABLE image_metadata ADD COLUMN appliances TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(appliances) AND json_type(appliances) = 'array');
ALTER TABLE image_metadata ADD COLUMN qualifiers TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(qualifiers) AND json_type(qualifiers) = 'array');
ALTER TABLE image_metadata ADD COLUMN part_noun TEXT;
ALTER TABLE image_metadata ADD COLUMN fitment_models TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(fitment_models) AND json_type(fitment_models) = 'array');
-- Links a negative row to the approved row that corrects it, so a prompt can
-- show the pair: "the model said X; the right answer was Y".
ALTER TABLE image_metadata ADD COLUMN corrected_by TEXT REFERENCES image_metadata(id);
ALTER TABLE image_metadata ADD COLUMN source_filename TEXT;

CREATE INDEX IF NOT EXISTS idx_image_metadata_appliance_part
  ON image_metadata (appliance, part_noun);
CREATE INDEX IF NOT EXISTS idx_image_metadata_part_noun
  ON image_metadata (part_noun);
CREATE INDEX IF NOT EXISTS idx_image_metadata_corrected_by
  ON image_metadata (corrected_by);

-- The closed appliance vocabulary. Small on purpose: its whole job is to be
-- pasted into the prompt as "pick one of these", which is the cheapest
-- possible fix for the 36/48 miss.
CREATE TABLE IF NOT EXISTS appliance_vocabulary (
  appliance TEXT PRIMARY KEY,
  synonyms TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(synonyms)),
  note TEXT
);

INSERT OR REPLACE INTO appliance_vocabulary (appliance, synonyms, note) VALUES
  ('refrigerator', '["fridge","icebox","refrigerator-freezer"]', 'default when the part is a shelf, crisper, bin, mullion or dispenser'),
  ('freezer',      '["deep freeze","upright freezer"]',          'upper/lower compartment of a side-by-side or french door unit'),
  ('dryer',        '["clothes dryer","laundry center"]',         'drum, lint duct, control console, door hinge'),
  ('washer',       '["washing machine","laundry center"]',       'lid, agitator, door boot'),
  ('range',        '["oven","stove","cooktop","wall oven"]',     'oven door glass, burner, grate'),
  ('dishwasher',   '["dish washer"]',                            'rack, spray arm, pedestal'),
  ('microwave',    '["microwave oven","microwave drawer"]',      'turntable, drawer, control panel');

-- Head nouns, each with the wrong answers the model actually gave for that
-- shape and the visual cue that separates them. `confusable_with` is the
-- useful half: it lets the prompt say "this is NOT a picture frame" using the
-- model's own observed mistake rather than a guess at what it might get wrong.
CREATE TABLE IF NOT EXISTS part_vocabulary (
  part_noun TEXT PRIMARY KEY,
  appliance TEXT REFERENCES appliance_vocabulary(appliance),
  canonical_phrase TEXT NOT NULL,
  synonyms TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(synonyms) AND json_type(synonyms) = 'array'),
  confusable_with TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(confusable_with) AND json_type(confusable_with) = 'array'),
  visual_cue TEXT,
  observed_misses INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_part_vocabulary_appliance ON part_vocabulary (appliance);

-- Words printed ON the part that are not the brand and not the product name.
-- The model read all of these as product identity: "Climatezone Grow Light
-- Panel", "Spillproof Slide-out ... Microwave Turntable Tray", "Glide N' Serve
-- Drawer". They are OEM marketing labels moulded into the plastic.
CREATE TABLE IF NOT EXISTS brand_vocabulary (
  token TEXT PRIMARY KEY,
  canonical_brand TEXT,
  is_brand INTEGER NOT NULL DEFAULT 1 CHECK (is_brand IN (0, 1)),
  note TEXT
);

INSERT OR REPLACE INTO brand_vocabulary (token, canonical_brand, is_brand, note) VALUES
  ('ge',             'GE',            1, NULL),
  ('ge profile',     'GE Profile',    1, 'sub-brand; keep both words'),
  ('hotpoint',       'Hotpoint',      1, NULL),
  ('rca',            'RCA',           1, NULL),
  ('kenmore',        'Kenmore',       1, NULL),
  ('kenmore elite',  'Kenmore Elite', 1, 'sub-brand; keep both words'),
  ('whirlpool',      'Whirlpool',     1, NULL),
  ('maytag',         'Maytag',        1, NULL),
  ('kitchenaid',     'KitchenAid',    1, NULL),
  ('amana',          'Amana',         1, NULL),
  ('inglis',         'Inglis',        1, NULL),
  ('ikea',           'IKEA',          1, NULL),
  ('bosch',          'Bosch',         1, NULL),
  ('crosley',        'Crosley',       1, NULL),
  ('electrolux',     'Electrolux',    1, NULL),
  ('frigidaire',     'Frigidaire',    1, NULL),
  ('haier',          'Haier',         1, NULL),
  ('lg',             'LG',            1, NULL),
  ('samsung',        'Samsung',       1, NULL),
  -- Not brands. Printed on the part; the model promoted each to product identity.
  ('climatezone',    'GE',            0, 'GE crisper humidity-control label, moulded into the drawer front'),
  ('glide n'' serve','LG',            0, 'LG deli/pantry drawer marketing name'),
  ('spillproof',     NULL,            0, 'feature label on spill-protector glass shelves'),
  ('spill protector',NULL,            0, 'feature label; belongs in the description, not as a brand'),
  ('smart thinq',    'LG',            0, 'LG connectivity branding, not the part name'),
  ('profile',        'GE Profile',    0, 'only a brand when preceded by GE'),
  ('elite',          'Kenmore Elite', 0, 'only a brand when preceded by Kenmore');

-- Rebuilt so the new anchor columns are searchable: the FTS table was created
-- in 0002 over brand/product_type/model_number/ocr_text/title only.
DROP TRIGGER IF EXISTS trg_image_metadata_fts_insert;
DROP TRIGGER IF EXISTS trg_image_metadata_fts_delete;
DROP TRIGGER IF EXISTS trg_image_metadata_fts_update;
DROP TABLE IF EXISTS image_metadata_fts;

-- Column names must match image_metadata's own, or 'rebuild' fails with
-- "no such column: T.title" -- hence final_description rather than title.
CREATE VIRTUAL TABLE image_metadata_fts USING fts5(
  brands, appliance, part_noun, qualifiers, model_number, ocr_text, final_description,
  content = 'image_metadata',
  content_rowid = 'rowid'
);

-- REQUIRED. An external-content FTS5 table is created empty, so after this
-- rebuild the index would hold nothing while image_metadata still holds every
-- row -- and the next DELETE or UPDATE of a pre-existing row fails with
-- SQLITE_CORRUPT_VTAB, because fts5 cannot find the entry it is told to remove.
-- Verified: without this line, "DELETE FROM image_metadata WHERE id='a'"
-- returns "database disk image is malformed".
INSERT INTO image_metadata_fts (image_metadata_fts) VALUES ('rebuild');

CREATE TRIGGER trg_image_metadata_fts_insert
AFTER INSERT ON image_metadata
BEGIN
  INSERT INTO image_metadata_fts (rowid, brands, appliance, part_noun, qualifiers, model_number, ocr_text, final_description)
  VALUES (NEW.rowid, NEW.brands, NEW.appliance, NEW.part_noun, NEW.qualifiers, NEW.model_number, NEW.ocr_text, NEW.final_description);
END;

CREATE TRIGGER trg_image_metadata_fts_delete
AFTER DELETE ON image_metadata
BEGIN
  INSERT INTO image_metadata_fts (image_metadata_fts, rowid, brands, appliance, part_noun, qualifiers, model_number, ocr_text, final_description)
  VALUES ('delete', OLD.rowid, OLD.brands, OLD.appliance, OLD.part_noun, OLD.qualifiers, OLD.model_number, OLD.ocr_text, OLD.final_description);
END;

CREATE TRIGGER trg_image_metadata_fts_update
AFTER UPDATE ON image_metadata
BEGIN
  INSERT INTO image_metadata_fts (image_metadata_fts, rowid, brands, appliance, part_noun, qualifiers, model_number, ocr_text, final_description)
  VALUES ('delete', OLD.rowid, OLD.brands, OLD.appliance, OLD.part_noun, OLD.qualifiers, OLD.model_number, OLD.ocr_text, OLD.final_description);
  INSERT INTO image_metadata_fts (rowid, brands, appliance, part_noun, qualifiers, model_number, ocr_text, final_description)
  VALUES (NEW.rowid, NEW.brands, NEW.appliance, NEW.part_noun, NEW.qualifiers, NEW.model_number, NEW.ocr_text, NEW.final_description);
END;

-- Replaces the 0002 view: same contract, now carrying the anchors and the
-- paired correction for negatives.
DROP VIEW IF EXISTS prompt_exemplars;
CREATE VIEW prompt_exemplars AS
SELECT
  m.id,
  m.image_key,
  m.final_description AS title,
  m.brand,
  m.brands,
  m.appliance,
  m.part_noun,
  m.qualifiers,
  m.product_type,
  m.model_number,
  m.fitment_models,
  m.category,
  m.attributes,
  m.ocr_keywords,
  m.exemplar_note,
  m.is_negative,
  m.corrected_by,
  c.final_description AS correction,
  v.confusable_with,
  v.visual_cue
FROM image_metadata m
LEFT JOIN image_metadata c ON c.id = m.corrected_by
LEFT JOIN part_vocabulary v ON v.part_noun = m.part_noun
WHERE m.approved_by_human = 1
  AND m.final_description IS NOT NULL
  AND TRIM(m.final_description) <> ''
ORDER BY
  m.is_exemplar DESC,
  (m.model_number IS NOT NULL) DESC,
  COALESCE(m.ai_confidence_score, 0) DESC,
  m.date_added DESC;
