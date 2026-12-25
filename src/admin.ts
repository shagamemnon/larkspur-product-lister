import { backfillPage } from "./backfill";
import { hex, idsForTitle, imageSuffix, isUuid } from "./db";
import { json } from "./http";
import type { Env } from "./types";

const COOKIE = "__Host-lister_admin";
const SUPER_ADMIN = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const utf8 = new TextEncoder();

async function sessionToken(secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, utf8.encode("product-lister/admin-session/v1")));
}

export async function requireAdmin(req: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_SECRET) return false;
  const cookie = (req.headers.get("cookie") ?? "").split(";").map(v => v.trim())
    .find(v => v.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  if (!cookie || !/^[0-9a-f]{64}$/.test(cookie)) return false;
  return crypto.subtle.timingSafeEqual(utf8.encode(cookie), utf8.encode(await sessionToken(env.ADMIN_SECRET)));
}

async function login(req: Request, env: Env): Promise<Response> {
  if (!env.ADMIN_SECRET) return json({ error: "Admin sign-in is unavailable" }, 403);
  let supplied;
  try {
    supplied = (await req.formData()).get("secret");
  } catch {
    return json({ error: "Expected a sign-in form" }, 400);
  }
  if (typeof supplied !== "string") return json({ error: "Expected an admin secret" }, 400);
  // Compare fixed-length digests even when the submitted secret has the wrong length.
  const [actual, expected] = await Promise.all([supplied, env.ADMIN_SECRET]
    .map(s => crypto.subtle.digest("SHA-256", utf8.encode(s))));
  if (!crypto.subtle.timingSafeEqual(actual, expected)) return json({ error: "Invalid admin secret" }, 403);
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "cache-control": "no-store",
      "set-cookie": `${COOKIE}=${await sessionToken(env.ADMIN_SECRET)}; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict`,
    },
  });
}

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
    // the admin rewrote the wording or approved the model's as-is.
    statement = db.prepare(`UPDATE image_metadata
      SET published_description = COALESCE(?, ai_generated_description), approved_by_human = 1,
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
  if (url.pathname === "/admin/login" && req.method === "POST") return login(req, env);
  if (!await requireAdmin(req, env)) return json({ error: "Admin sign-in required" }, 403);
  if (url.pathname === "/api/admin/backfill" && req.method === "POST") {
    return json(await backfillPage(env, url.searchParams.get("cursor") || undefined));
  }
  const match = /^\/api\/admin\/products\/([^/]+)(?:\/(approve|revert))?$/.exec(url.pathname);
  if (match && isUuid(match[1]) && req.method === (match[2] ? "POST" : "PUT")) {
    return review(req, env.DB, match[1], match[2]);
  }
  return json({ error: "Unknown admin route" }, 404);
}

export async function deleteImage(req: Request, env: Env, url: URL): Promise<Response> {
  if (!await requireAdmin(req, env)) return json({ error: "Admin sign-in required" }, 403);
  const suffix = imageSuffix(url);
  if (!suffix) return json({ error: "Invalid image path" }, 400);
  const ids = isUuid(suffix) ? [suffix] : await idsForTitle(env.DB, suffix);
  if (ids.length > 1) return json({ error: "Multiple products match this title. Delete by UUID." }, 409);
  const key = `product:${ids[0] ?? suffix}`;
  await env.PRODUCTS.delete(key);
  await env.DB.prepare("DELETE FROM image_metadata WHERE image_key = ?").bind(key).run();
  return json({ deleted: true });
}
