import { isPartToken } from "./ai";
import { json } from "./http";
import type { Env, ProductMeta } from "./types";

export const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256(bytes: BufferSource): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

export async function recordProduct(
  db: D1Database, id: string, title: string, meta: Partial<ProductMeta>, imageSha256: string,
): Promise<void> {
  const last = title.trim().split(/\s+/).pop() ?? "";
  // Concurrent ingest/backfill and workflow retries must preserve any human review.
  await db.prepare(`INSERT INTO image_metadata
    (id, image_key, image_sha256, image_width, image_height, analysed_edge,
     ai_generated_description, ai_model, prompt_version, model_number, date_added)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(datetime(?), datetime('now')))
    ON CONFLICT(id) DO NOTHING`).bind(
    id, `product:${id}`, imageSha256, meta.sourceWidth ?? null, meta.sourceHeight ?? null,
    meta.analysedEdge ?? null, title, meta.model ?? null, meta.promptVersion ?? null,
    isPartToken(last) ? last : null, meta.createdAt ?? null,
  ).run();
}

interface ReviewRow {
  id: string;
  image_key: string;
  final_description: string | null;
  ai_generated_description: string | null;
  published_description: string | null;
  approved_by_human: number;
  reviewed_at: string | null;
  date_added: string;
}

export interface CatalogueItem {
  key: string;
  meta?: Partial<ProductMeta>;
  row?: ReviewRow;
  description: string;
}

async function listKeys(kv: KVNamespace) {
  const keys: KVNamespaceListKey<Partial<ProductMeta>, string>[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list<Partial<ProductMeta>>({ prefix: "product:", cursor, limit: 1000 });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

export async function listProducts(env: Env): Promise<CatalogueItem[]> {
  const [keys, rows] = await Promise.all([
    listKeys(env.PRODUCTS),
    env.DB.prepare(`SELECT id, image_key, final_description, ai_generated_description,
      published_description, approved_by_human, reviewed_at, date_added
      FROM image_metadata WHERE image_key IS NOT NULL`).all<ReviewRow>(),
  ]);
  const byKey = new Map(rows.results.map(row => [row.image_key, row]));
  return keys.map(({ name: key, metadata: meta }) => {
    const row = byKey.get(key);
    return { key, meta, row, description: row?.final_description ?? meta?.title ?? key.slice("product:".length) };
  }).sort((a, b) => (b.meta?.createdAt ?? b.row?.date_added ?? "")
    .localeCompare(a.meta?.createdAt ?? a.row?.date_added ?? ""));
}

export async function productsResponse(env: Env): Promise<Response> {
  const items = await listProducts(env);
  const products = items.map(({ key, meta, row, description }) => ({
    key, ...meta, final_description: description,
    published_description: row?.published_description ?? null,
    approved_by_human: row?.approved_by_human ?? 0,
  }));
  return json({ count: products.length, products });
}

/** Restrict title aliases to addressable catalogue rows, excluding the separate seed corpus. */
export async function idsForTitle(db: D1Database, title: string): Promise<string[]> {
  const { results } = await db.prepare(`SELECT id FROM image_metadata WHERE image_key = 'product:' || id
    AND (final_description = ?1 OR ai_generated_description = ?1)
    ORDER BY (ai_generated_description = ?1) DESC, date_added, id LIMIT 2`).bind(title).all<{ id: string }>();
  return results.map(row => row.id);
}

export function imageSuffix(url: URL): string | null {
  try {
    return decodeURIComponent(url.pathname.slice("/image/".length)) || null;
  } catch {
    return null;
  }
}

export async function getImage(env: Env, url: URL): Promise<Response> {
  const suffix = imageSuffix(url);
  if (!suffix) return new Response("invalid image path", { status: 400 });
  if (!isUuid(suffix)) {
    const [id] = await idsForTitle(env.DB, suffix);
    if (id) return Response.redirect(new URL(`/image/${encodeURIComponent(id)}`, url).href, 302);
  }
  const obj = await env.PRODUCTS.getWithMetadata<ProductMeta>(`product:${suffix}`, "stream");
  if (!obj.value) return new Response("not found", { status: 404 });
  return new Response(obj.value, {
    headers: {
      "content-type": obj.metadata?.contentType || "application/octet-stream",
      "cache-control": "public, max-age=300",
      "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      "x-content-type-options": "nosniff",
    },
  });
}
