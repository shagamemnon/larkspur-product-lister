import { backfillPage } from "./backfill";
import { idsForTitle, isUuid } from "./db";
import { json } from "./http";
import { ingest, testInference } from "./index";
import type { Env } from "./types";

const SUPER_ADMIN = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

export function normalizeDescription(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const description = input.trim().replace(/\s+/gu, " ");
  return description && [...description].length <= 300 ? description : null;
}

async function review(req: Request, db: D1Database, id: string, action?: string) {
  // Restrict writes to catalogue rows, even if the database also holds offline exemplars.
  const where = "WHERE id = ? AND image_key = 'product:' || id";
  let statement: D1PreparedStatement;
  if (action === "revert") {
    statement = db.prepare(`UPDATE image_metadata SET published_description = NULL,
      approved_by_human = 0, reviewed_by = NULL, reviewed_at = NULL,
      ai_confidence_score = NULL ${where}`).bind(id);
  } else {
    let description: string | null = null;
    if (action !== "approve") {
      const body = await req.json<{ description?: unknown } | null>().catch(() => null);
      description = normalizeDescription(body?.description);
      if (!description) return json({ error: "Enter a description of 1 to 300 characters" }, 400);
    }
    // A human-reviewed title is the gold label: certainty is 1.0 (100%), whether
    // the admin revised the wording or approved the model's as-is. Approve signs off on
    // the latest revision when one exists, and otherwise on the model's wording.
    statement = db.prepare(`UPDATE image_metadata
      SET published_description = COALESCE(?, published_description, ai_generated_description), approved_by_human = 1,
          reviewed_by = ?, reviewed_at = datetime('now'),
          ai_confidence_score = 1.0 ${where}`).bind(description, SUPER_ADMIN, id);
  }
  const result = await statement.run();
  return result.meta.changes ? json({ ok: true }) : json({ error: "Product not found" }, 404);
}

export async function adminRequest(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.headers.has("origin") && req.headers.get("origin") !== url.origin) {
    return json({ error: "Invalid request origin" }, 403);
  }
  if (url.pathname === "/admin/api/ingest" && req.method === "POST") {
    return ingest(req, env, url);
  }
  if (url.pathname === "/admin/api/test" && req.method === "POST") {
    return testInference(req, env, url);
  }
  if (url.pathname === "/admin/api/backfill" && req.method === "POST") {
    return json(await backfillPage(env, url.searchParams.get("cursor") || undefined));
  }
  const match = /^\/admin\/api\/products\/([^/]+)(?:\/(approve|revert))?$/.exec(url.pathname);
  if (match && !match[2] && req.method === "DELETE") {
    // Deletion also accepts a title alias, so it is not gated on isUuid.
    return deleteImage(env, decodeSuffix(match[1]));
  }
  if (match && isUuid(match[1]) && req.method === (match[2] ? "POST" : "PUT")) {
    return review(req, env.DB, match[1], match[2]);
  }
  return json({ error: "Unknown admin route" }, 404);
}

function decodeSuffix(segment: string): string | null {
  try {
    return decodeURIComponent(segment) || null;
  } catch {
    return null;
  }
}

/** Drop a product's original bytes and its D1 row, addressed by UUID or title alias. */
export async function deleteImage(env: Env, suffix: string | null): Promise<Response> {
  if (!suffix) return json({ error: "Invalid product id" }, 400);
  const ids = isUuid(suffix) ? [suffix] : await idsForTitle(env.DB, suffix);
  if (ids.length > 1) return json({ error: "Multiple products match this title. Delete by UUID." }, 409);
  const key = `product:${ids[0] ?? suffix}`;
  await env.PRODUCTS.delete(key);
  await env.DB.prepare("DELETE FROM image_metadata WHERE image_key = ?").bind(key).run();
  return json({ deleted: true });
}
