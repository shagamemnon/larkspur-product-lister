/**
 * Turns `image_metadata` + the anchor vocabulary into prompt context for
 * @cf/qwen/qwen3.8-27b.
 *
 * The 48-image ground truth in ingest-results/results.json showed the model's
 * failure is a missing domain prior, not OCR: 36 of 48 answers contained no
 * appliance word and 45 of 48 named no brand, because a bare part on a white
 * background looks like a picture frame or a window. So there are two separate
 * things to inject, and they are built separately:
 *
 *   anchorBlock()    — the closed vocabulary. Cheap, image-independent, and
 *                      safe to send on every call including the first.
 *   exemplarBlock()  — retrieved near-neighbours, which need a hint to find.
 */

import { hasPartNumber, splitTitle } from "./ai";

export interface ExemplarRow {
  id: string;
  image_key: string | null;
  title: string;
  brand: string | null;
  brands: string;
  appliance: string | null;
  part_noun: string | null;
  qualifiers: string;
  model_number: string | null;
  category: string | null;
  attributes: string;
  ocr_keywords: string;
  exemplar_note: string | null;
  is_negative: number;
  correction: string | null;
  confusable_with: string | null;
  visual_cue: string | null;
}

export interface RelatedHint {
  appliance?: string | null;
  partNoun?: string | null;
  brand?: string | null;
  category?: string | null;
  /** OCR fragments read off the *new* image, used for the FTS fallback. */
  keywords?: string[];
}

function parseJsonArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** FTS5 MATCH is a query language; quote every term so stray `-`/`"` can't parse. */
function ftsQuery(terms: string[]): string {
  return terms
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length > 1)
    .map((t) => `"${t}"`)
    .join(" OR ");
}

interface CataloguePrior {
  category: string;
  pct_of_catalogue: number;
  rows_in_category: number;
  approved_rows: number;
  noun_phrase: string | null;
  context_sentence: string | null;
  not_a: string | null;
  escape_hatch: string | null;
  quantifier: string;
  assert_prior: number;
}

/**
 * The domain prior, read from the catalogue rather than hardcoded.
 *
 * This is the piece that addresses the 36/48 miss and it needs no retrieval:
 * `catalogue_prior` reports which broad category dominates the approved rows
 * and picks the quantifier to match, so the sentence weakens from "Every" to
 * "Many" on its own as the catalogue diversifies, and disappears below 50%.
 * The escape hatch is always included, because the prior being true of the
 * catalogue does not make it true of the next upload.
 */
// Measured on the held-out glass shelf: the full 33-name part list pulled the
// answer off target ("Refrigerator Crisper Drawer Glass Cover"), while 8 names
// kept "Refrigerator Glass Shelf" and 0 names did too. A long menu of
// near-neighbours invites the model to pick the wrong neighbour, so the list is
// kept short and ordered by how often that head noun has actually been missed.
export async function anchorBlock(db: D1Database, maxParts = 8): Promise<string> {
  const [prior, appliances, parts, nonBrands] = await Promise.all([
    db.prepare(`SELECT * FROM catalogue_prior LIMIT 1`).first<CataloguePrior>(),
    db
      .prepare(
        `SELECT a.appliance, COALESCE(p.rows_in_appliance, 0) AS n
           FROM appliance_vocabulary a
           LEFT JOIN appliance_profile p ON p.appliance = a.appliance
          ORDER BY n DESC, a.appliance`,
      )
      .all<{ appliance: string; n: number }>(),
    db
      .prepare(
        `SELECT canonical_phrase FROM part_vocabulary
          ORDER BY observed_misses DESC, part_noun LIMIT ?1`,
      )
      .bind(maxParts)
      .all<{ canonical_phrase: string }>(),
    db
      .prepare(`SELECT token, note FROM brand_vocabulary WHERE is_brand = 0`)
      .all<{ token: string; note: string | null }>(),
  ]);

  const lines: string[] = [""];

  if (prior && prior.assert_prior === 1 && prior.noun_phrase) {
    lines.push(
      `Catalogue context — ${prior.quantifier.toLowerCase()} image in this catalogue is ` +
        `${prior.noun_phrase} ` +
        `(${prior.rows_in_category} of ${prior.approved_rows} approved listings).`,
    );
    if (prior.context_sentence) lines.push(prior.context_sentence);

    const notA = parseJsonArray(prior.not_a);
    if (notA.length) {
      lines.push(
        "",
        "Readings that have been wrong every time they were produced for this catalogue — " +
          `the item is none of these, however much it resembles one: ${notA.join(", ")}.`,
      );
    }
    if (prior.escape_hatch) lines.push("", prior.escape_hatch);
  }

  const applianceList = (appliances.results ?? []).map((a) => a.appliance);
  if (applianceList.length) {
    lines.push(
      "",
      `Name the appliance it belongs to, using one of these (most common first): ${applianceList.join(", ")}.`,
    );
  }

  const partList = (parts.results ?? []).map((p) => p.canonical_phrase);
  if (partList.length) {
    lines.push(
      "",
      "Part names already used in this catalogue — prefer one of these exact phrasings",
      "when the part matches, rather than inventing a new description:",
      partList.map((p) => `  ${p}`).join("\n"),
    );
  }

  const nb = nonBrands.results ?? [];
  if (nb.length) {
    lines.push(
      "",
      "These words are printed on parts but are NOT the brand and NOT the product name;",
      "never use one as the brand or lead the title with it:",
      nb.map((b) => `  ${b.token}${b.note ? ` — ${b.note}` : ""}`).join("\n"),
    );
  }

  lines.push(
    "",
    "A part may fit several brands. List every brand you can justify from the image,",
    "most specific first (e.g. 'Kenmore Elite LG'), then the appliance, then the part.",
  );

  return lines.join("\n");
}

export async function findRelatedExemplars(
  db: D1Database,
  hint: RelatedHint,
  limit = 4,
): Promise<ExemplarRow[]> {
  const found = new Map<string, ExemplarRow>();

  if (hint.appliance || hint.partNoun || hint.brand || hint.category) {
    const { results } = await db
      .prepare(
        `SELECT * FROM prompt_exemplars
          WHERE is_negative = 0
            AND ( (?1 IS NOT NULL AND part_noun = ?1)
               OR (?2 IS NOT NULL AND appliance = ?2)
               OR (?3 IS NOT NULL AND EXISTS (
                     SELECT 1 FROM json_each(brands) WHERE LOWER(value) = LOWER(?3)))
               OR (?4 IS NOT NULL AND category = ?4) )
          LIMIT ?5`,
      )
      .bind(
        hint.partNoun ?? null,
        hint.appliance ?? null,
        hint.brand ?? null,
        hint.category ?? null,
        limit,
      )
      .all<ExemplarRow>();
    for (const r of results ?? []) found.set(r.id, r);
  }

  const q = ftsQuery(hint.keywords ?? []);
  if (found.size < limit && q) {
    const { results } = await db
      .prepare(
        `SELECT e.* FROM image_metadata_fts f
           JOIN image_metadata m ON m.rowid = f.rowid
           JOIN prompt_exemplars e ON e.id = m.id
          WHERE image_metadata_fts MATCH ?1
            AND e.is_negative = 0
          ORDER BY bm25(image_metadata_fts)
          LIMIT ?2`,
      )
      .bind(q, limit)
      .all<ExemplarRow>();
    for (const r of results ?? []) {
      if (found.size >= limit) break;
      found.set(r.id, r);
    }
  }

  return [...found.values()].slice(0, limit);
}

/**
 * Corrections: a wrong title the model actually produced, next to the right
 * one. More useful than a bare negative, because the pair shows the direction
 * of the fix ("Picture Frame" -> "Crosley Fridge Large Glass Shelf").
 */
export async function findCorrections(
  db: D1Database,
  hint: RelatedHint,
  limit = 3,
): Promise<ExemplarRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM prompt_exemplars
        WHERE is_negative = 1
          AND correction IS NOT NULL
          AND ( ?1 IS NULL OR part_noun = ?1 OR appliance = ?2 )
        LIMIT ?3`,
    )
    .bind(hint.partNoun ?? null, hint.appliance ?? null, limit)
    .all<ExemplarRow>();
  return results ?? [];
}

/** The confusions recorded for a head noun, as an explicit "this is not a …" line. */
export async function confusionWarning(
  db: D1Database,
  partNoun: string | null | undefined,
): Promise<string> {
  if (!partNoun) return "";
  const row = await db
    .prepare(`SELECT confusable_with, visual_cue FROM part_vocabulary WHERE part_noun = ?1`)
    .bind(partNoun)
    .first<{ confusable_with: string; visual_cue: string | null }>();
  if (!row) return "";

  const wrong = parseJsonArray(row.confusable_with).slice(0, 6);
  const out: string[] = [];
  if (row.visual_cue) out.push("", `How to recognise it: ${row.visual_cue}`);
  if (wrong.length) {
    out.push(
      "",
      "Titles the model has previously produced for this exact part and that were all",
      `rejected: ${wrong.map((w) => `"${w}"`).join(", ")}. Do not produce anything like them.`,
    );
  }
  return out.join("\n");
}

function attributeLine(row: ExemplarRow): string {
  try {
    const attrs = JSON.parse(row.attributes) as Record<string, unknown>;
    const pairs = Object.entries(attrs).filter(([, v]) => v != null && v !== "");
    if (!pairs.length) return "";
    return ` (${pairs.map(([k, v]) => `${k}: ${v}`).join(", ")})`;
  } catch {
    return "";
  }
}

/**
 * Retrieved near-neighbours. Append after anchorBlock(); both are appended to
 * USER_PROMPT.
 */
export function exemplarBlock(exemplars: ExemplarRow[], corrections: ExemplarRow[] = []): string {
  if (!exemplars.length && !corrections.length) return "";

  const lines: string[] = [];

  if (exemplars.length) {
    lines.push(
      "",
      "Approved titles for related parts already in this catalogue. Match their wording,",
      "ordering and level of detail; do NOT copy their brand or model number unless the",
      "same text is legible in THIS image:",
    );
    for (const e of exemplars) {
      lines.push(`- ${e.title}${attributeLine(e)}${e.exemplar_note ? `  — ${e.exemplar_note}` : ""}`);
    }
  }

  if (corrections.length) {
    lines.push("", "Corrections made to earlier answers on related parts:");
    for (const c of corrections) {
      lines.push(`- wrong: "${c.title}"  ->  right: "${c.correction}"`);
    }
  }

  return lines.join("\n");
}

/**
 * Image/answer pairs for true multi-shot prompting. Costs ~1 image's worth of
 * tokens each, so cap it at 1–2 and only when the text blocks alone are not
 * holding the format. Rows without an `image_key`, or whose KV value has been
 * deleted, are skipped.
 */
export async function exemplarImages(
  kv: KVNamespace,
  exemplars: ExemplarRow[],
  max = 2,
): Promise<Array<{ title: string; bytes: ArrayBuffer }>> {
  const out: Array<{ title: string; bytes: ArrayBuffer }> = [];
  for (const e of exemplars) {
    if (out.length >= max) break;
    if (!e.image_key) continue;
    const bytes = await kv.get(e.image_key, "arrayBuffer");
    if (bytes) out.push({ title: e.title, bytes });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Ingest-path glue
 *
 * findRelatedExemplars() needs a hint, and on a fresh upload the only text
 * that exists is the first pass's own answer. These two functions turn that
 * answer into the hint and score how complete it is, so the workflow can tell
 * whether a retrieval-augmented second pass actually improved anything.
 * ------------------------------------------------------------------ */

/** Lowercase, strip punctuation, pad — so ` includes(" ice bin auger ") ` is word-safe. */
function normalise(line: string): string {
  return ` ${line.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim()} `;
}

/** The longest vocabulary term that appears in the line, or null. */
function longestMatch(haystack: string, terms: Array<[string, string]>): string | null {
  let best: string | null = null;
  let bestLen = 0;
  for (const [term, value] of terms) {
    const t = term.toLowerCase().trim();
    if (t.length > 1 && haystack.includes(` ${t} `) && t.length > bestLen) {
      best = value;
      bestLen = t.length;
    }
  }
  return best;
}

/**
 * Turn a first-pass title into a `RelatedHint` by matching it against the
 * closed vocabularies in D1.
 *
 * `keywords` would ideally be OCR fragments read off the new image; at this
 * point in the workflow the first pass's own tokens are the closest thing
 * available, and they feed only the FTS fallback, which runs after the
 * structured match and is capped by the same `limit`.
 */
export async function deriveHint(db: D1Database, line: string): Promise<RelatedHint> {
  const [appliances, parts, brands] = await Promise.all([
    db.prepare(`SELECT appliance, synonyms FROM appliance_vocabulary`)
      .all<{ appliance: string; synonyms: string }>(),
    db.prepare(`SELECT part_noun, appliance, canonical_phrase, synonyms FROM part_vocabulary`)
      .all<{ part_noun: string; appliance: string | null; canonical_phrase: string; synonyms: string }>(),
    db.prepare(`SELECT token FROM brand_vocabulary WHERE is_brand = 1`)
      .all<{ token: string }>(),
  ]);

  const haystack = normalise(line);

  // [term to look for, value to return when it matches]
  const applianceTerms: Array<[string, string]> = [];
  for (const row of appliances.results ?? []) {
    applianceTerms.push([row.appliance, row.appliance]);
    for (const syn of parseJsonArray(row.synonyms)) applianceTerms.push([syn, row.appliance]);
  }

  const partTerms: Array<[string, string]> = [];
  const partAppliance = new Map<string, string | null>();
  for (const row of parts.results ?? []) {
    partAppliance.set(row.part_noun, row.appliance);
    partTerms.push([row.part_noun, row.part_noun]);
    partTerms.push([row.canonical_phrase, row.part_noun]);
    for (const syn of parseJsonArray(row.synonyms)) partTerms.push([syn, row.part_noun]);
  }

  const partNoun = longestMatch(haystack, partTerms);
  // A part noun implies its appliance, but only when the line didn't name one:
  // the line is evidence about this image, the vocabulary is a prior.
  const appliance = longestMatch(haystack, applianceTerms) ?? (partNoun ? partAppliance.get(partNoun) ?? null : null);

  const knownBrands = new Set((brands.results ?? []).map((b) => b.token.toLowerCase()));
  const { brand: claimed, modelNumber } = splitTitle(line, knownBrands);

  // splitTitle claims the leading token as a brand once 4+ description tokens
  // remain, which on a brandless answer like "Refrigerator Crisper Drawer
  // Glass Cover Shelf" hands back "Refrigerator". Keep only a brand that is in
  // brand_vocabulary or is written as a logo would be (ALL CAPS): a guessed
  // brand both poisons the exemplar match and, through titleScore(), makes a
  // longer wrong answer outrank a shorter right one.
  const brand =
    claimed &&
    (knownBrands.has(claimed.toLowerCase()) ||
      (claimed.length > 1 && claimed === claimed.toUpperCase() && /[A-Z]/.test(claimed)))
      ? claimed
      : null;

  const keywords = haystack.trim().split(" ").filter((t) => t.length > 1);
  if (modelNumber) keywords.push(modelNumber);

  return { appliance, partNoun, brand, keywords };
}

/**
 * How many of the three title fields a line carries: brand, appliance,
 * part/model number.
 *
 * The 48-image ground truth missed brand on 45 answers and the appliance word
 * on 36, so this is the number the anchors and exemplars exist to raise — and
 * the test for whether the second pass earned its tokens.
 */
export function titleScore(line: string, hint: RelatedHint): number {
  return (hint.brand ? 1 : 0) + (hint.appliance ? 1 : 0) + (hasPartNumber(line) ? 1 : 0);
}
