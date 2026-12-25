/** Workers AI vision step: one image in, one catalogue title line out. */

import { toBase64 } from "./images";

export const MODEL = "@cf/qwen/qwen3.8-27b";

// Bump when USER_PROMPT changes so approved examples retain their provenance.
export const PROMPT_VERSION = "v2-appliance-part";

export const SYSTEM_PROMPT =
  "You are a precise e-commerce cataloguer. Identify products strictly from visual evidence in the image.";

export const USER_PROMPT = `Identify the primary product in this image for an e-commerce catalog listing.
Inspect any visible logos, labels, stamps, moulded lettering, and distinctive hardware or design features.
Return ONLY a single line using this structure (omit any field that cannot be determined from the image):
<Brand if visible> <Appliance it belongs to> <Part Name> <Model or Part Number if visible>

Rules:
- Name what the item IS and what it BELONGS TO, never what shape or material it is.
  "Glass Panel with Aluminum Edge Trim" describes a shape and is wrong;
  "Refrigerator Glass Shelf" names the part and is right.
- Always include a concise, specific <Part Name>.
- Name the appliance the item came out of whenever the part makes it inferable.
- Transcribe any legible brand, model, or part number verbatim; never guess or invent a brand, model or part number.
- If no brand is legible, omit the brand rather than substituting a word printed on the item:
  feature labels moulded into a part are not brands and not product names.
- Put the brand first and the model or part number last; never put the part number in the middle.
- Do NOT include condition, grade, price, or OEM/aftermarket claims.
- The item is photographed alone: the bench, floor, wall or mat behind it is not part of the product,
  and neither are rulers, cutting mats or standalone price stickers.
- Output plain text on one line with no markdown, quotes, or explanations.`;

interface AiResult {
  text: string;
  promptTokens?: number;
  completionTokens?: number;
}

/** Workers AI returns either `{ response }` or an OpenAI-shaped `{ choices }`. */
function readText(raw: unknown): string {
  const r = raw as Record<string, any>;
  const candidate =
    r?.response ??
    r?.choices?.[0]?.message?.content ??
    r?.result?.response ??
    r?.output_text ??
    "";
  if (typeof candidate === "string") return candidate;
  if (Array.isArray(candidate)) {
    return candidate.map((c) => (typeof c === "string" ? c : (c?.text ?? ""))).join(" ");
  }
  return "";
}

/** Strip reasoning blocks, markdown and quotes; collapse to a single line. */
export function cleanLine(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\/?[a-z_]+>/gi, "")
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop()
    ?.replace(/^[*_#>\-\s]+/, "")
    .replace(/^["'`]|["'`]$/g, "")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim() ?? "";
}

export interface DescribeOpts {
  detail?: "auto" | "low" | "high";
  reasoning_effort?: string;
  max_completion_tokens?: number;
  /** Few-shot text from `exemplarBlock()`; appended to USER_PROMPT. */
  exemplarText?: string;
  /** Image/answer pairs from `exemplarImages()`, shown before the real image. */
  shots?: Array<{ title: string; bytes: ArrayBuffer }>;
}

/** Prior image/answer turns, so the model sees the format demonstrated, not described. */
function shotMessages(shots: DescribeOpts["shots"], detail: "auto" | "low" | "high") {
  return (shots ?? []).flatMap((s) => [
    {
      role: "user",
      content: [
        { type: "text", text: "Identify the primary product in this image." },
        {
          type: "image_url",
          image_url: { url: `data:image/jpeg;base64,${toBase64(s.bytes)}`, detail },
        },
      ],
    },
    { role: "assistant", content: s.title },
  ]);
}

export async function describeImage(
  AI: Ai,
  jpeg: ArrayBuffer,
  opts: DescribeOpts = {},
): Promise<AiResult> {
  const detail = opts.detail ?? "auto";
  const raw: any = await AI.run(MODEL as keyof AiModels, {
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      // Exemplar images are deliberately sent at "low" detail: they teach the
      // wording, and the only thing that needs full resolution is the new image.
      ...shotMessages(opts.shots, "low"),
      {
        role: "user",
        content: [
          { type: "text", text: USER_PROMPT + (opts.exemplarText ?? "") },
          {
            type: "image_url",
            image_url: {
              url: `data:image/jpeg;base64,${toBase64(jpeg)}`,
              detail,
            },
          },
        ],
      },
    ],
    reasoning_effort: opts.reasoning_effort ?? "low",
    max_completion_tokens: opts.max_completion_tokens ?? 1024,
  } as any);

  const usage = raw?.usage ?? raw?.result?.usage;
  return {
    text: enforceFormat(cleanLine(readText(raw))),
    promptTokens: usage?.prompt_tokens,
    completionTokens: usage?.completion_tokens,
  };
}

/**
 * Does the answer already contain a transcribed model/part number?
 *
 * Used to decide whether the 1024px pass was enough or whether the photo has a
 * tiny stamped code that needs the 1600px OCR tier. A part number is a token
 * with both letters and digits, or a long digit run, or a hyphenated code.
 */
export function hasPartNumber(line: string): boolean {
  return line.split(/\s+/).some(isPartToken);
}

/** Words that must never survive into the title under the BRAND-DESC-MODEL format. */
const CONDITION_WORDS = new Set([
  "new", "used", "oem", "genuine", "original", "refurbished", "refurb",
  "aftermarket", "nos", "preowned", "pre-owned", "second-hand", "secondhand",
]);

export function isPartToken(tok: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9./-]{4,}$/.test(tok) &&
    (/\d{4,}/.test(tok) || (/[A-Za-z]/.test(tok) && /\d/.test(tok) && /[-/.]/.test(tok)))
  );
}

/**
 * Enforce `{BRAND} {DESCRIPTION} {MODEL NUMBER IF KNOWN}`.
 *
 * The prompt asks for exactly this, but a vision model will occasionally lead
 * with a condition word or drop the part number mid-sentence, so the shape is
 * also enforced here rather than trusted:
 *   - strip leading condition/OEM words,
 *   - move the single part-number token to the end,
 *   - leave everything else in the order the model produced it.
 */
export function enforceFormat(line: string): string {
  let tokens = line.split(/\s+/).filter(Boolean);

  while (tokens.length > 1 && CONDITION_WORDS.has(tokens[0].toLowerCase().replace(/[(),]/g, ""))) {
    tokens = tokens.slice(1);
  }

  const partIdx = tokens.findIndex(isPartToken);
  if (partIdx !== -1 && partIdx !== tokens.length - 1) {
    const [part] = tokens.splice(partIdx, 1);
    tokens.push(part);
  }

  return tokens.join(" ").replace(/\s+([,.;:])/g, "$1").trim();
}

/** Title Case the AI description for the catalogue. */
export function capitalize(line: string): string {
  const small = new Set(["and", "or", "for", "of", "with", "the", "a", "an", "in", "on", "to"]);
  return line
    .split(" ")
    .filter(Boolean)
    .map((w, i) => {
      // Leave codes and all-caps brands (BOSCH, BSH-00611321) exactly as read.
      if (/\d/.test(w) || (w.length > 1 && w === w.toUpperCase())) return w;
      const lower = w.toLowerCase();
      if (i > 0 && small.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

/**
 * Split a finished title back into the `image_metadata` retrieval keys.
 *
 * The title is produced as {BRAND} {DESCRIPTION} {MODEL NUMBER}, with fields
 * omitted when they aren't visible — so the brand slot is genuinely ambiguous
 * on a 2-token title like "Control Module". The heuristic: a leading ALL-CAPS
 * token is a brand; otherwise brand is only claimed when 3+ description tokens
 * remain after removing the part number. When in doubt it returns null rather
 * than guess, because a wrong brand poisons the exemplar corpus. Pass
 * `knownBrands` (e.g. `SELECT DISTINCT brand FROM image_metadata`, lowercased)
 * to resolve the mixed-case cases the heuristic has to decline.
 */
export function splitTitle(
  line: string,
  knownBrands?: Set<string>,
): {
  brand: string | null;
  productType: string | null;
  modelNumber: string | null;
} {
  const tokens = enforceFormat(line).split(/\s+/).filter(Boolean);
  if (!tokens.length) return { brand: null, productType: null, modelNumber: null };

  let modelNumber: string | null = null;
  if (tokens.length > 1 && isPartToken(tokens[tokens.length - 1])) {
    modelNumber = tokens.pop()!;
  }

  let brand: string | null = null;
  const first = tokens[0];
  const known = first !== undefined && knownBrands?.has(first.toLowerCase()) === true;
  if (first && (known || (first.length > 1 && first === first.toUpperCase() && /[A-Z]/.test(first)) || tokens.length >= 4)) {
    brand = tokens.shift()!;
  }

  const productType = tokens.join(" ").toLowerCase() || null;
  return { brand, productType, modelNumber };
}
