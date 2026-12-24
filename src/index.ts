/**
 * HTTP surface:
 *   POST /api/ingest[?wait=1][&ocr=1]  raw image body or multipart/form-data
 *   GET  /api/status/:instanceId       workflow status + result
 *   GET  /api/products                 JSON listing of the KV catalogue
 *   GET  /image/:title                 the ORIGINAL uploaded image for a product
 *   GET  /                             public gallery of every KV pair
 */

import { gallery } from "./ui";
import type { Env, ProductMeta } from "./types";

export { ProductListerWorkflow } from "./workflow";

const MAX_BYTES = 24 * 1024 * 1024; // KV values cap at 25 MiB
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

/** Pull image bytes out of either a multipart form or a raw request body. */
async function readUpload(
  req: Request,
): Promise<{ bytes: ArrayBuffer; contentType: string; filename?: string } | { error: string }> {
  const ct = req.headers.get("content-type") ?? "";

  if (ct.includes("multipart/form-data")) {
    const form = await req.formData();
    const file = (form.get("image") ?? form.get("file") ?? form.get("photo")) as File | null;
    if (!file || typeof file === "string") return { error: "no file field (use `image`, `file` or `photo`)" };
    return {
      bytes: await file.arrayBuffer(),
      contentType: file.type || "application/octet-stream",
      filename: file.name,
    };
  }

  const bytes = await req.arrayBuffer();
  if (bytes.byteLength === 0) return { error: "empty request body" };
  return {
    bytes,
    contentType: ct.split(";")[0] || "application/octet-stream",
    filename: req.headers.get("x-filename") ?? undefined,
  };
}

async function ingest(req: Request, env: Env, url: URL): Promise<Response> {
  const up = await readUpload(req);
  if ("error" in up) return json({ error: up.error }, 400);
  if (up.bytes.byteLength > MAX_BYTES)
    return json({ error: `image is ${up.bytes.byteLength} bytes; max ${MAX_BYTES}` }, 413);

  // Workflow params must be JSON, so the bytes are staged in KV and the
  // instance is handed only the key.
  const uploadKey = `upload:${crypto.randomUUID()}`;
  await env.PRODUCTS.put(uploadKey, up.bytes, { expirationTtl: 3600 });

  const instance = await env.LISTER.create({
    params: {
      uploadKey,
      contentType: up.contentType,
      filename: up.filename,
      ocr: url.searchParams.get("ocr") === "1",
    },
  });

  if (url.searchParams.get("wait") !== "1") {
    return json({ instanceId: instance.id, status: "queued", statusUrl: `/api/status/${instance.id}` }, 202);
  }

  // Convenience for curl and the demo page: hold the connection until the
  // instance settles (or ~75s, whichever comes first).
  const deadline = Date.now() + 75_000;
  while (Date.now() < deadline) {
    const s = await instance.status();
    if (s.status === "complete") {
      const out = s.output as ProductMeta | undefined;
      return json({ instanceId: instance.id, status: s.status, ...out });
    }
    if (s.status === "errored" || s.status === "terminated") {
      return json({ instanceId: instance.id, status: s.status, error: s.error ?? "workflow failed" }, 502);
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return json({ instanceId: instance.id, status: "running", statusUrl: `/api/status/${instance.id}` }, 202);
}

async function listProducts(env: Env) {
  const items: Array<{ key: string; meta?: ProductMeta }> = [];
  let cursor: string | undefined;
  do {
    const page = await env.PRODUCTS.list<ProductMeta>({ prefix: "product:", cursor, limit: 1000 });
    for (const k of page.keys) items.push({ key: k.name, meta: k.metadata });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  items.sort((a, b) => (b.meta?.createdAt ?? "").localeCompare(a.meta?.createdAt ?? ""));
  return items;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "POST" && (path === "/api/ingest" || path === "/")) return ingest(req, env, url);

    if (req.method === "GET" && path.startsWith("/api/status/")) {
      const id = decodeURIComponent(path.slice("/api/status/".length));
      try {
        const s = await (await env.LISTER.get(id)).status();
        return json({ instanceId: id, status: s.status, output: s.output, error: s.error });
      } catch {
        return json({ error: `no such instance ${id}` }, 404);
      }
    }

    if (req.method === "GET" && path === "/api/products") {
      const items = await listProducts(env);
      return json({ count: items.length, products: items.map(({ key, meta }) => ({ key, ...meta })) });
    }

    if (req.method === "GET" && path.startsWith("/image/")) {
      const title = decodeURIComponent(path.slice("/image/".length));
      const obj = await env.PRODUCTS.getWithMetadata<ProductMeta>(`product:${title}`, "arrayBuffer");
      if (!obj.value) return new Response("not found", { status: 404 });
      return new Response(obj.value, {
        headers: {
          "content-type": obj.metadata?.contentType || "application/octet-stream",
          "cache-control": "public, max-age=300",
        },
      });
    }

    if (req.method === "GET" && path === "/") {
      return new Response(gallery(await listProducts(env)), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (req.method === "DELETE" && path.startsWith("/image/")) {
      await env.PRODUCTS.delete(`product:${decodeURIComponent(path.slice("/image/".length))}`);
      return json({ deleted: true });
    }

    return json({ error: `no route for ${req.method} ${path}` }, 404);
  },
} satisfies ExportedHandler<Env>;
