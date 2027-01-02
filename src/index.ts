/**
 * HTTP surface. Everything that writes, ingests or bills for inference sits
 * under /admin/ so a single Cloudflare Access policy scoped to that prefix
 * covers the whole privileged surface; /api/ holds only public reads.
 *
 *   POST   /admin/api/ingest[?wait=1][&ocr=1]  raw image body or multipart/form-data
 *   POST   /admin/api/backfill                 track one page of KV entries
 *   PUT    /admin/api/products/:id             publish a human revision
 *   POST   /admin/api/products/:id/{approve,revert}
 *   DELETE /admin/api/products/:id             drop the original and its D1 row
 *   POST   /admin/api/test                     one-off inference probe
 *   GET    /admin                              the gallery with review controls
 *   GET    /api/status/:instanceId             workflow status + result
 *   GET    /api/products                       JSON listing of the KV catalogue
 *   GET    /image/:id                          the ORIGINAL uploaded image for a product
 *   GET    /                                   public gallery of every KV pair
 *   GET    /font/:file                         the subsetted Gotham wordmark face
 */

import { FONT_PATH, fontResponse, galleryResponse } from "./ui";
import { adminRequest } from "./admin";
import { getImage, listProducts, productsResponse } from "./db";
import { json } from "./http";
import type { Env, ProductMeta } from "./types";
import { describeImage, USER_PROMPT } from "./ai";
import { anchorBlock, confusionWarning, exemplarBlock, findCorrections, findRelatedExemplars } from "./exemplars";
import { toJpeg } from "./images";

export { ProductListerWorkflow } from "./workflow";

const MAX_BYTES = 24 * 1024 * 1024; // KV values cap at 25 MiB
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

export async function ingest(req: Request, env: Env, url: URL): Promise<Response> {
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

/** One-off inference probe: re-runs a single image through the model with the
 *  prompt knobs as query parameters. Billable, so it lives under /admin. */
export async function testInference(req: Request, env: Env, url: URL): Promise<Response> {
  const up = await readUpload(req);
  if ("error" in up) return json({ error: up.error }, 400);
  const reasoning = url.searchParams.get("reasoning_effort") ?? "low";
  const maxTokens = parseInt(url.searchParams.get("max_tokens") ?? "1024");
  const detail = (url.searchParams.get("detail") ?? "auto") as "auto" | "low" | "high";
  const edge = parseInt(url.searchParams.get("edge") ?? "1024");

  // ?anchors=1 prepends the D1 anchor vocabulary (and, with &part=<noun>,
  // the recorded confusions for that head noun) so the two prompts can be
  // compared on the same image.
  let exemplarText = "";
  if (url.searchParams.get("anchors") === "1") {
    const partNoun = url.searchParams.get("part");
    const appliance = url.searchParams.get("appliance");
    const hint = { partNoun, appliance };
    const [anchors, warning, related, corrections] = await Promise.all([
      anchorBlock(env.DB, parseInt(url.searchParams.get("max_parts") ?? "40")),
      confusionWarning(env.DB, partNoun),
      findRelatedExemplars(env.DB, hint, 4),
      findCorrections(env.DB, hint, 3),
    ]);
    exemplarText = anchors + warning + exemplarBlock(related, corrections);
  }

  const jpeg = await toJpeg(env.IMAGES, up.bytes, edge);
  const result = await describeImage(env.AI, jpeg.bytes, { reasoning_effort: reasoning, max_completion_tokens: maxTokens, detail, exemplarText });
  return json({
    test_params: { reasoning_effort: reasoning, max_completion_tokens: maxTokens, detail, edge: jpeg.maxEdge, anchors: exemplarText.length > 0 },
    ...result,
    prompt_preview: url.searchParams.get("show_prompt") === "1" ? USER_PROMPT + exemplarText : undefined,
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "GET" && path.startsWith("/api/status/")) {
      const id = decodeURIComponent(path.slice("/api/status/".length));
      try {
        const s = await (await env.LISTER.get(id)).status();
        return json({ instanceId: id, status: s.status, output: s.output, error: s.error });
      } catch {
        return json({ error: `no such instance ${id}` }, 404);
      }
    }

    if (path.startsWith("/admin/api/")) return adminRequest(req, env, url);

    if (req.method === "GET" && path === "/api/products") return productsResponse(env);

    if (req.method === "GET" && path.startsWith("/image/")) return getImage(env, url);

    if (req.method === "GET" && path === FONT_PATH) return fontResponse();

    if (req.method === "GET" && (path === "/" || path === "/admin")) {
      return galleryResponse(await listProducts(env), path === "/admin");
    }

    return json({ error: `no route for ${req.method} ${path}` }, 404);
  },
} satisfies ExportedHandler<Env>;
