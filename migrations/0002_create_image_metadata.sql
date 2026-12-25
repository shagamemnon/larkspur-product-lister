-- image_metadata doubles as the few-shot corpus for @cf/qwen/qwen3.8-27b.
--
-- Every row is both (a) a catalogue record and (b) a potential in-context
-- example: an image the model has already been shown plus the title a human
-- accepted for it. To prompt the model about a *related* image you need to be
-- able to ask "which approved rows look like this one?", so the one-line title
-- is also stored split into its retrieval keys ({BRAND} {DESCRIPTION}
-- {MODEL NUMBER}), alongside the image's own location so the exemplar can be
-- replayed as an image/answer pair and not only as text.
--
-- SQLite/D1 has no native array type, so ocr_keywords is stored as a JSON
-- array in TEXT (e.g. '["bosch","bsh-00611321"]'); the CHECK keeps it valid JSON.
CREATE TABLE IF NOT EXISTS image_metadata (
  id TEXT PRIMARY KEY,

  -- Where the bytes live, so an exemplar row can be re-fed to the model as a
  -- real image message: KV key ('product:Bosch Control Module BSH-00611321').
  image_key TEXT,
  image_sha256 TEXT,
  image_width INTEGER,
  image_height INTEGER,
  analysed_edge INTEGER,

  -- What the model said, and under exactly which conditions it said it. Without
  -- these two an exemplar can't be trusted after a prompt or model change.
  ai_generated_description TEXT,
  ai_confidence_score REAL CHECK (ai_confidence_score IS NULL OR (ai_confidence_score >= 0 AND ai_confidence_score <= 1)),
  ai_model TEXT,
  prompt_version TEXT,

  -- What a human accepted. published_description is the gold label; a row is
  -- only safe to put in a prompt once approved_by_human = 1.
  published_description TEXT,
  approved_by_human INTEGER NOT NULL DEFAULT 0 CHECK (approved_by_human IN (0, 1)),
  reviewed_by TEXT REFERENCES users(uuid),
  reviewed_at TEXT,

  -- The title the prompt should imitate: human wording when there is one.
  final_description TEXT GENERATED ALWAYS AS
    (COALESCE(published_description, ai_generated_description)) VIRTUAL,

  -- {BRAND} {DESCRIPTION} {MODEL NUMBER} split out. These are the similarity
  -- keys: same brand, same product_type, or same model_number prefix is what
  -- makes another image "related".
  brand TEXT,
  product_type TEXT,
  model_number TEXT,
  category TEXT,

  -- Free-form visual facts a title doesn't carry (colour, connector count,
  -- mount style, housing material). JSON object so new attributes don't need a
  -- migration; feed selected pairs into the prompt as hints.
  attributes TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(attributes) AND json_type(attributes) = 'object'),

  ocr_keywords TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(ocr_keywords) AND json_type(ocr_keywords) = 'array'),
  ocr_text TEXT,

  -- Curation. is_exemplar marks a row hand-picked to teach the format;
  -- exemplar_note records what it teaches ("part number stamped, not printed")
  -- so a prompt builder can pick one example per failure mode instead of ten
  -- near-duplicates. is_negative marks a corrected mistake, usable as a
  -- "do not do this" example.
  is_exemplar INTEGER NOT NULL DEFAULT 0 CHECK (is_exemplar IN (0, 1)),
  is_negative INTEGER NOT NULL DEFAULT 0 CHECK (is_negative IN (0, 1)),
  exemplar_note TEXT,

  date_added TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Retrieval paths for "other related product images".
CREATE INDEX IF NOT EXISTS idx_image_metadata_brand_type
  ON image_metadata (brand, product_type);
CREATE INDEX IF NOT EXISTS idx_image_metadata_product_type
  ON image_metadata (product_type);
CREATE INDEX IF NOT EXISTS idx_image_metadata_model_number
  ON image_metadata (model_number);
CREATE INDEX IF NOT EXISTS idx_image_metadata_category
  ON image_metadata (category);

-- Partial index: prompt building only ever scans approved rows.
CREATE INDEX IF NOT EXISTS idx_image_metadata_approved
  ON image_metadata (brand, product_type, ai_confidence_score DESC)
  WHERE approved_by_human = 1 AND is_negative = 0;

CREATE TRIGGER IF NOT EXISTS trg_image_metadata_updated_at
AFTER UPDATE ON image_metadata
BEGIN
  UPDATE image_metadata SET updated_at = datetime('now') WHERE id = NEW.id;
END;

-- Everything that is legal to paste into a prompt, best examples first.
CREATE VIEW IF NOT EXISTS prompt_exemplars AS
SELECT
  id,
  image_key,
  final_description AS title,
  brand,
  product_type,
  model_number,
  category,
  attributes,
  ocr_keywords,
  exemplar_note,
  is_negative
FROM image_metadata
WHERE approved_by_human = 1
  AND final_description IS NOT NULL
  AND TRIM(final_description) <> ''
ORDER BY
  is_exemplar DESC,
  (model_number IS NOT NULL) DESC,
  COALESCE(ai_confidence_score, 0) DESC,
  date_added DESC;

-- Keyword search over the corpus, for when brand/type are unknown and all you
-- have from the new image is OCR fragments.
-- FTS5 column names must match the content table's own column names, because
-- 'rebuild' and any contentless read go looking for image_metadata.<col>. The
-- title column is therefore `final_description`, not `title`.
CREATE VIRTUAL TABLE IF NOT EXISTS image_metadata_fts USING fts5(
  brand, product_type, model_number, ocr_text, final_description,
  content = 'image_metadata',
  content_rowid = 'rowid'
);

CREATE TRIGGER IF NOT EXISTS trg_image_metadata_fts_insert
AFTER INSERT ON image_metadata
BEGIN
  INSERT INTO image_metadata_fts (rowid, brand, product_type, model_number, ocr_text, final_description)
  VALUES (NEW.rowid, NEW.brand, NEW.product_type, NEW.model_number, NEW.ocr_text, NEW.final_description);
END;

CREATE TRIGGER IF NOT EXISTS trg_image_metadata_fts_delete
AFTER DELETE ON image_metadata
BEGIN
  INSERT INTO image_metadata_fts (image_metadata_fts, rowid, brand, product_type, model_number, ocr_text, final_description)
  VALUES ('delete', OLD.rowid, OLD.brand, OLD.product_type, OLD.model_number, OLD.ocr_text, OLD.final_description);
END;

CREATE TRIGGER IF NOT EXISTS trg_image_metadata_fts_update
AFTER UPDATE ON image_metadata
BEGIN
  INSERT INTO image_metadata_fts (image_metadata_fts, rowid, brand, product_type, model_number, ocr_text, final_description)
  VALUES ('delete', OLD.rowid, OLD.brand, OLD.product_type, OLD.model_number, OLD.ocr_text, OLD.final_description);
  INSERT INTO image_metadata_fts (rowid, brand, product_type, model_number, ocr_text, final_description)
  VALUES (NEW.rowid, NEW.brand, NEW.product_type, NEW.model_number, NEW.ocr_text, NEW.final_description);
END;
