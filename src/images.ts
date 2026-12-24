/**
 * Image normalisation for the vision step.
 *
 * Everything the model sees is JPEG, produced by the Cloudflare Images binding
 * (`fit: "scale-down"`, so aspect ratio is preserved and we only ever cap the
 * LONG edge — the binding treats `width`/`height` as a bounding box).
 *
 * Sizing policy comes from a measured sweep against @cf/qwen/qwen3.8-27b on a
 * stamped part number (ground truth `BOSCH BSH-00611321`):
 *
 *   256px  -> "Portable Power Bank"        (wrong)
 *   400px  -> "Canon EOS R"                (wrong)
 *   768px  -> "Bosch BZH-00611321"         (1-char OCR slip)
 *   1024px -> "Bosch BSH-00611321"         (exact, ~914 prompt tokens)
 *   1600px -> "BOSCH BSH-00611321"         (exact, ~2046 prompt tokens)
 *   2048px -> exact, ~3218 prompt tokens   (no accuracy gain)
 *
 * So: 1024px is the default, 1600px is the OCR tier for tiny stamped codes and
 * price stickers, and anything <= 400px is never used for identification.
 * `image_url.detail` does NOT resize anything server-side (low/auto/high all
 * billed 914 prompt tokens at 1024x768), so we resize the bytes ourselves.
 */

export const DEFAULT_MAX_EDGE = 1024;
export const OCR_MAX_EDGE = 1600;
export const MIN_SAFE_MAX_EDGE = 768; // below this the model starts inventing products
export const JPEG_QUALITY = 82; // inside the measured 80-85 band

export interface Normalised {
  bytes: ArrayBuffer;
  contentType: string;
  maxEdge: number;
  quality: number;
}

function streamOf(buf: ArrayBuffer): ReadableStream<Uint8Array> {
  return new Blob([buf]).stream() as ReadableStream<Uint8Array>;
}

/** Probe the uploaded bytes. Returns null when they are not a decodable image. */
export async function inspect(
  IMAGES: ImagesBinding,
  source: ArrayBuffer,
): Promise<{ width?: number; height?: number; format?: string; fileSize?: number } | null> {
  try {
    const info = await IMAGES.info(streamOf(source));
    return "width" in info
      ? { width: info.width, height: info.height, format: info.format, fileSize: info.fileSize }
      : { format: info.format };
  } catch {
    return null;
  }
}

/**
 * Decode any major input format (JPEG, PNG, WebP, AVIF, GIF, SVG, HEIC/HEIF
 * where the platform supports it) and re-encode as JPEG with the long edge
 * capped at `maxEdge`.
 *
 * `width` + `height` both set to `maxEdge` with `fit: "scale-down"` means
 * "fit inside a maxEdge square, never upscale" — the long edge lands on
 * maxEdge and the short edge follows the source aspect ratio.
 */
export async function toJpeg(
  IMAGES: ImagesBinding,
  source: ArrayBuffer,
  maxEdge: number = DEFAULT_MAX_EDGE,
  quality: number = JPEG_QUALITY,
): Promise<Normalised> {
  const edge = Math.max(maxEdge, MIN_SAFE_MAX_EDGE);
  const result = await IMAGES.input(streamOf(source))
    .transform({ width: edge, height: edge, fit: "scale-down" })
    .output({ format: "image/jpeg", quality });

  const bytes = await result.response().arrayBuffer();
  return { bytes, contentType: result.contentType() ?? "image/jpeg", maxEdge: edge, quality };
}

export function toBase64(bytes: ArrayBuffer): string {
  const u8 = new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) {
    s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
