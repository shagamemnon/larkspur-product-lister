import { isUuid, recordProduct, sha256 } from "./db";
import type { Env, ProductMeta } from "./types";

// A name-based UUIDv8 gives a legacy image the same fresh identity on concurrent
// runs and after a crash between the KV put, D1 insert and old-key delete.
async function migratedId(sourceKey: string, imageHash: string): Promise<string> {
  const digest = await sha256(new TextEncoder().encode(sourceKey + "\0" + imageHash));
  const variant = ((parseInt(digest[16], 16) & 3) | 8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export async function backfillPage(env: Env, cursor?: string) {
  // Bound subrequests and process large image buffers one at a time.
  const page = await env.PRODUCTS.list({ prefix: "product:", cursor, limit: 8 });
  let migrated = 0;
  let repaired = 0;
  for (const { name: key } of page.keys) {
    const tracked = await env.DB.prepare("SELECT id FROM image_metadata WHERE image_key = ? LIMIT 1")
      .bind(key).first();
    if (tracked) continue;
    const { value, metadata } = await env.PRODUCTS.getWithMetadata<Partial<ProductMeta>>(key, "arrayBuffer");
    if (!value) continue;
    const hash = await sha256(value);
    const suffix = key.slice("product:".length);
    if (isUuid(suffix)) {
      await recordProduct(env.DB, suffix, metadata?.title ?? suffix, metadata ?? {}, hash);
      repaired++;
      continue;
    }

    const id = await migratedId(key, hash);
    const destination = `product:${id}`;
    const committed = await env.DB.prepare("SELECT id FROM image_metadata WHERE id = ? AND image_key = ?")
      .bind(id, destination).first();
    if (!committed) {
      const meta = { ...metadata, title: metadata?.title ?? suffix, id };
      await env.PRODUCTS.put(destination, value, { metadata: meta });
      await recordProduct(env.DB, id, suffix, meta, hash);
    }
    // Even after an interrupted cleanup, the canonical bytes and row are durable.
    await env.PRODUCTS.delete(key);
    migrated++;
  }
  return { migrated, repaired, cursor: page.list_complete ? null : page.cursor };
}
