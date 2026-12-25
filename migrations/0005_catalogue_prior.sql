-- The broad-category prior, computed from the catalogue instead of hardcoded.
--
-- anchorBlock() previously asserted "every image in this catalogue is a
-- REPLACEMENT APPLIANCE PART" as a string literal in TypeScript. That is the
-- single most valuable sentence in the prompt -- it is what turned "Glass Door
-- Panel with Aluminum Edge Channels" into "Refrigerator Glass Shelf" -- but as
-- a literal it is also a lie waiting to happen: the first complete appliance
-- you ingest makes it false, and it duly mis-titled a Cosmo microwave as a
-- "Microwave Door Assembly".
--
-- So the claim is derived here. catalogue_prior reports what share of the
-- approved catalogue actually belongs to the dominant category and picks the
-- quantifier to match, so the prompt hedges itself as the catalogue diversifies
-- and no code change is needed when it does.

CREATE TABLE IF NOT EXISTS category_vocabulary (
  category TEXT PRIMARY KEY,
  -- How to name the category in a sentence: "a replacement appliance part".
  noun_phrase TEXT NOT NULL,
  -- How these items are typically photographed; without this the model reads
  -- the workbench and the wall behind the part as part of the product.
  context_sentence TEXT,
  -- Out-of-domain readings actually observed for this category, so the prompt
  -- can rule out real mistakes rather than imagined ones.
  not_a TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(not_a) AND json_type(not_a) = 'array'),
  -- What to do when the image does not belong to the dominant category.
  escape_hatch TEXT
);

INSERT OR REPLACE INTO category_vocabulary
  (category, noun_phrase, context_sentence, not_a, escape_hatch)
VALUES (
  'appliance part',
  'a replacement part removed from a household appliance',
  'It is photographed on its own, lying on a workbench, floor or table, with no appliance around it; the surface and wall behind it are not part of the product.',
  '["picture frame","photo frame","shadow box","window frame","window sash","sliding window","wall mirror","ceiling light panel","fluorescent light fixture","grow light panel","display case","cabinet door","document tray","label maker","printer part","coffee machine part","car antenna","steering wheel","aluminium extrusion stock"]',
  'If the image is clearly a complete appliance rather than a part removed from one, title the appliance itself and do not force it into a part name.'
);

-- Share of the approved catalogue held by each broad category.
CREATE VIEW IF NOT EXISTS catalogue_profile AS
SELECT
  category,
  COUNT(*) AS rows_in_category,
  (SELECT COUNT(*) FROM image_metadata
    WHERE approved_by_human = 1 AND is_negative = 0) AS approved_rows,
  ROUND(
    100.0 * COUNT(*) / NULLIF((SELECT COUNT(*) FROM image_metadata
                                WHERE approved_by_human = 1 AND is_negative = 0), 0),
    1
  ) AS pct_of_catalogue
FROM image_metadata
WHERE approved_by_human = 1
  AND is_negative = 0
  AND category IS NOT NULL
  AND TRIM(category) <> ''
GROUP BY category
ORDER BY COUNT(*) DESC;

-- Same for the host appliance, so the prompt can order the appliance list by
-- how likely each one is rather than alphabetically.
CREATE VIEW IF NOT EXISTS appliance_profile AS
SELECT
  appliance,
  COUNT(*) AS rows_in_appliance,
  ROUND(
    100.0 * COUNT(*) / NULLIF((SELECT COUNT(*) FROM image_metadata
                                WHERE approved_by_human = 1 AND is_negative = 0
                                  AND appliance IS NOT NULL), 0),
    1
  ) AS pct_of_catalogue
FROM image_metadata
WHERE approved_by_human = 1
  AND is_negative = 0
  AND appliance IS NOT NULL
GROUP BY appliance
ORDER BY COUNT(*) DESC;

-- The one row the prompt builder reads. `quantifier` is the hedge: it weakens
-- from "every" to "many" on its own as the catalogue stops being homogeneous.
CREATE VIEW IF NOT EXISTS catalogue_prior AS
SELECT
  p.category,
  p.rows_in_category,
  p.approved_rows,
  p.pct_of_catalogue,
  v.noun_phrase,
  v.context_sentence,
  v.not_a,
  v.escape_hatch,
  CASE
    WHEN p.pct_of_catalogue >= 99.5 THEN 'Every'
    WHEN p.pct_of_catalogue >= 90.0 THEN 'Almost every'
    WHEN p.pct_of_catalogue >= 60.0 THEN 'Most'
    ELSE 'Many'
  END AS quantifier,
  -- Below this, asserting the prior does more harm than good; the builder
  -- drops the sentence entirely.
  CASE WHEN p.pct_of_catalogue >= 50.0 THEN 1 ELSE 0 END AS assert_prior
FROM catalogue_profile p
LEFT JOIN category_vocabulary v ON v.category = p.category
ORDER BY p.rows_in_category DESC;
