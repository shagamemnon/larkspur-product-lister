/** Workers AI vision step: one image in, one catalogue title line out. */

import { toBase64 } from "./images";

export const MODEL = "@cf/qwen/qwen3.8-27b";

export const SYSTEM_PROMPT =
  "You are a precise e-commerce cataloguer. Identify products strictly from visual evidence in the image.";

export const USER_PROMPT = `Identify the primary product in this image for an e-commerce catalog listing.
Inspect any visible logos, labels, stamps, text, and distinctive hardware or design features.
Return ONLY a single line using this structure (omit any field that cannot be determined from the image):
<Brand if visible> <Product Name> <Model or Part Number if visible>

Rules:
- Always include a concise, specific <Product Name> describing what the item is.
- Transcribe any legible brand, model, or part number verbatim; never guess or invent a brand, model or part number.
- Put the brand first and the model or part number last; never put the part number in the middle.
- Do NOT include condition, grade, price, or OEM/aftermarket claims.
- Ignore background clutter, rulers/cutting mats, and standalone price stickers.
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

export async function describeImage(
  AI: Ai,
  jpeg: ArrayBuffer,
  opts: { detail?: "auto" | "low" | "high" } = {},
): Promise<AiResult> {
  const raw: any = await AI.run(MODEL as keyof AiModels, {
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: USER_PROMPT },
          {
            type: "image_url",
            image_url: {
              url: `data:image/jpeg;base64,${toBase64(jpeg)}`,
              detail: opts.detail ?? "auto",
            },
          },
        ],
      },
    ],
    // Measured: identification needs no deep reasoning, and 1024 completion
    // tokens is ample for a one-line title.
    reasoning_effort: "low",
    max_completion_tokens: 1024,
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

function isPartToken(tok: string): boolean {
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

/** Title Case the description for use as the KV key. */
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
