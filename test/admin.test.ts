import { applyD1Migrations, introspectWorkflowInstance, reset, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { normalizeDescription } from "../src/admin";
import { backfillPage } from "../src/backfill";
import { MODEL, PROMPT_VERSION } from "../src/ai";
import { recordProduct, sha256 } from "../src/db";
import type { Env } from "../src/types";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("../src/index");
    }
  }
}

const bindings = env as Env & { MIGRATIONS: D1Migration[] };
const origin = "https://catalogue.example";
const original = "Control Module BSH-00611321";
const bytes = new Uint8Array([137, 80, 78, 71]).buffer;
const meta = {
  title: original, raw: "control module BSH-00611321", contentType: "image/png",
  sourceWidth: 500, sourceHeight: 300, analysedEdge: 1024, model: "model",
  promptVersion: "test-v1", createdAt: "2026-12-01T00:00:00Z",
};

beforeEach(async () => {
  await reset();
  await applyD1Migrations(bindings.DB, bindings.MIGRATIONS);
});

function request(path: string, method = "GET", cookie = "", data?: unknown) {
  return exports.default.fetch(origin + path, {
    method, headers: { cookie, "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data), redirect: "manual",
  });
}

async function signIn(secret = "local-test-secret") {
  return exports.default.fetch(origin + "/admin/login", {
    method: "POST", body: new URLSearchParams({ secret }), redirect: "manual",
  });
}

async function session() {
  const response = await signIn();
  expect(response.status).toBe(303);
  return response.headers.get("set-cookie")!.split(";")[0];
}

async function seed() {
  const id = crypto.randomUUID();
  await bindings.PRODUCTS.put("product:" + id, bytes, { metadata: { ...meta, id } });
  await recordProduct(bindings.DB, id, original, meta, await sha256(bytes));
  return id;
}

function row(id: string) {
  return bindings.DB.prepare("SELECT * FROM image_metadata WHERE id = ?").bind(id).first();
}

function exemplar(id: string) {
  return bindings.DB.prepare("SELECT title FROM prompt_exemplars WHERE id = ?").bind(id).first("title");
}

it("records the winning AI pass after publishing bytes, including on a D1-step retry", async () => {
  const instanceId = crypto.randomUUID();
  const uploadKey = "upload:" + instanceId;
  await bindings.PRODUCTS.put(uploadKey, bytes);
  const run = await introspectWorkflowInstance(bindings.LISTER, instanceId);
  try {
    await run.modify(async m => {
      await m.mockStepResult({ name: "probe-source" }, { width: 500, height: 300, format: "image/png" });
      await m.mockStepResult({ name: "identify-1024px" }, { text: "Control module", maxEdge: 1024, jpegBytes: 100 });
      await m.mockStepResult({ name: "identify-1600px-ocr" }, { text: original, maxEdge: 1600, jpegBytes: 220 });
      await m.disableRetryDelays();
      await m.mockStepError({ name: "record-in-d1" }, new Error("transient database error"), 1);
    });
    await bindings.LISTER.create({ id: instanceId, params: { uploadKey, contentType: "image/png" } });
    await run.waitForStatus("complete");
    const output = await run.getOutput() as { id: string };
    expect(output).toMatchObject({ title: original, escalated: true, analysedEdge: 1600 });
    expect(await row(output.id)).toMatchObject({
      image_key: "product:" + output.id, image_sha256: await sha256(bytes),
      ai_generated_description: original, ai_model: MODEL, prompt_version: PROMPT_VERSION,
      analysed_edge: 1600, model_number: "BSH-00611321", approved_by_human: 0,
    });
    expect((await bindings.PRODUCTS.list()).keys.map(k => k.name)).toEqual(["product:" + output.id]);
    expect(await bindings.PRODUCTS.get("product:" + output.id, "arrayBuffer")).toEqual(bytes);
  } finally {
    await run.dispose();
  }
});

describe("admin access", () => {
  it("issues an opaque cookie and renders edit controls only for a valid session", async () => {
    await seed();
    expect((await signIn("wrong")).status).toBe(403);
    const login = await signIn();
    const cookie = login.headers.get("set-cookie")!;
    expect(login.headers.get("location")).toBe("/");
    expect(cookie).not.toContain("local-test-secret");
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) expect(cookie).toContain(flag);
    for (const [value, admin] of [["", false], ["__Host-lister_admin=local-test-secret", false],
      [cookie.split(";")[0], true]] as const) {
      const page = await request("/", "GET", value);
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("vary")).toBe("Cookie");
      expect((await page.text()).includes("Approve AI wording")).toBe(admin);
    }
  });

  it("checks the session on each write and fails closed if the secret is absent", async () => {
    const id = await seed();
    const cookie = await session();
    for (const [method, path] of [
      ["PUT", "/api/admin/products/" + id], ["POST", "/api/admin/products/" + id + "/approve"],
      ["POST", "/api/admin/products/" + id + "/revert"], ["POST", "/api/admin/backfill"],
      ["DELETE", "/image/" + id],
    ]) {
      expect((await request(path, method)).status).toBe(403);
      for (const secret of ["", undefined]) {
        const response = await app.fetch(new Request(origin + path, { method, headers: { cookie } }),
          { ...bindings, ADMIN_SECRET: secret });
        expect(response.status).toBe(403);
      }
    }
    expect((await app.fetch(new Request(origin + "/admin/login", { method: "POST", body: new URLSearchParams({ secret: "" }) }),
      { ...bindings, ADMIN_SECRET: "" })).status).toBe(403);
    expect(await row(id)).toMatchObject({ approved_by_human: 0 });
    expect(await bindings.PRODUCTS.get("product:" + id, "arrayBuffer")).toEqual(bytes);
  });
});

describe("publish, approve and revert", () => {
  it("publishes human wording, preserves KV provenance and round-trips through the gallery, API and exemplar view", async () => {
    const id = await seed();
    const cookie = await session();
    const path = "/api/admin/products/" + id;
    const title = "iFix <Module> & seal";
    expect((await row(id))).toMatchObject({
      id, image_key: "product:" + id, model_number: "BSH-00611321", image_sha256: await sha256(bytes),
      image_width: 500, image_height: 300, analysed_edge: 1024, ai_model: "model", prompt_version: "test-v1",
      ai_confidence_score: null,
    });
    expect(await exemplar(id)).toBeNull();
    expect((await request(path + "/approve", "POST", cookie)).status).toBe(200);
    expect(await row(id)).toMatchObject({ published_description: original, approved_by_human: 1,
      ai_confidence_score: 1 });
    expect(await exemplar(id)).toBe(original);

    expect((await request(path, "PUT", cookie, { description: "  iFix  <Module>\n & seal  " })).status).toBe(200);
    // A replay of the workflow's D1 step must leave the gold label intact.
    await recordProduct(bindings.DB, id, original, meta, await sha256(bytes));
    expect(await row(id)).toMatchObject({ published_description: title, final_description: title, approved_by_human: 1,
      reviewed_by: "f47ac10b-58cc-4372-a567-0e02b2c3d479", reviewed_at: expect.any(String),
      ai_confidence_score: 1 });
    expect(await exemplar(id)).toBe(title);
    const list = await (await request("/api/products")).json();
    expect(list).toMatchObject({ count: 1, products: [{ key: "product:" + id, ...meta, final_description: title,
      published_description: title, approved_by_human: 1 }] });
    expect(await (await request("/")).text()).toContain("iFix &lt;Module&gt; &amp; seal");
    for (const alias of [original, title]) {
      expect((await request("/image/" + encodeURIComponent(alias))).headers.get("location")).toBe(origin + "/image/" + id);
    }
    expect(await (await request("/image/" + id)).arrayBuffer()).toEqual(bytes);

    expect((await request(path + "/revert", "POST", cookie)).status).toBe(200);
    expect(await row(id)).toMatchObject({ final_description: original, published_description: null, approved_by_human: 0,
      ai_confidence_score: null });
    expect(await exemplar(id)).toBeNull();
    expect((await request("/image/" + id, "DELETE", cookie)).status).toBe(200);
    expect(await row(id)).toBeNull();
    expect((await request("/image/" + id)).status).toBe(404);
  });

  it("keeps equal AI titles independent and requires a UUID for an ambiguous deletion", async () => {
    const first = await seed();
    const second = await seed();
    const cookie = await session();
    expect((await request("/image/" + encodeURIComponent(original), "DELETE", cookie)).status).toBe(409);
    await request("/api/admin/products/" + first, "PUT", cookie, { description: "Human wording" });
    expect(await exemplar(first)).toBe("Human wording");
    expect(await row(second)).toMatchObject({ final_description: original, approved_by_human: 0 });
    expect((await request("/image/" + first)).status).toBe(200);
    expect((await request("/image/" + second)).status).toBe(200);
  });

  it("rejects invalid edits and unknown IDs without changing a product", async () => {
    const id = await seed();
    const path = "/api/admin/products/" + id;
    const cookie = await session();
    for (const data of [null, {}, { description: 1 }, { description: " \n " }, { description: "a".repeat(301) }]) {
      expect((await request(path, "PUT", cookie, data)).status).toBe(400);
    }
    expect(normalizeDescription("🙂".repeat(300))).toBe("🙂".repeat(300));
    expect(await row(id)).toMatchObject({ final_description: original, approved_by_human: 0 });
    expect((await request("/api/admin/products/" + crypto.randomUUID() + "/approve", "POST", cookie)).status).toBe(404);
  });
});

describe("catalogue backfill", () => {
  it("keeps legacy images visible, paginates and repairs a UUID left by an incomplete ingest", async () => {
    const id = crypto.randomUUID();
    await bindings.PRODUCTS.put("product:" + id, bytes, { metadata: { ...meta, id } });
    for (let n = 0; n < 10; n++) await bindings.PRODUCTS.put("product:Legacy " + n, bytes);
    expect(await (await request("/image/Legacy%200")).arrayBuffer()).toEqual(bytes);
    const before = await (await request("/api/products")).json<{ count: number }>();
    expect(before.count).toBe(11);
    expect(await (await request("/")).text()).toContain("Untracked");
    let cursor: string | null = null;
    const cookie = await session();
    let pages = 0;
    do {
      const url = "/api/admin/backfill" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "");
      const result = await request(url, "POST", cookie);
      expect(result.status).toBe(200);
      cursor = (await result.json<{ cursor: string | null }>()).cursor;
      pages++;
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
    expect(await bindings.PRODUCTS.get("product:Legacy 0")).toBeNull();
    const redirect = await request("/image/Legacy%200");
    expect(redirect.status).toBe(302);
    expect(await (await exports.default.fetch(redirect.headers.get("location")!)).arrayBuffer()).toEqual(bytes);
    expect(await row(id)).toMatchObject({ ai_generated_description: original, prompt_version: "test-v1" });
    expect(await (await request("/")).text()).not.toContain("Untracked");
    expect((await (await request("/api/products")).json<{ count: number }>()).count).toBe(11);
  });

  it("recovers an interrupted D1 insert and uses one identity across retries", async () => {
    const key = "product:" + original;
    await bindings.PRODUCTS.put(key, bytes, { metadata: meta });
    await bindings.DB.exec("CREATE TRIGGER interrupt_insert BEFORE INSERT ON image_metadata BEGIN SELECT RAISE(ABORT, 'simulated D1 failure'); END;");
    await expect(backfillPage(bindings)).rejects.toThrow("simulated D1 failure");
    expect(await bindings.PRODUCTS.get(key, "arrayBuffer")).toEqual(bytes);
    await bindings.DB.exec("DROP TRIGGER interrupt_insert");
    await Promise.all([backfillPage(bindings), backfillPage(bindings)]);
    const keys = (await bindings.PRODUCTS.list()).keys;
    expect(keys).toHaveLength(1);
    const records = await bindings.DB.prepare("SELECT image_key FROM image_metadata WHERE image_key IS NOT NULL").all();
    expect(records.results).toEqual([{ image_key: keys[0].name }]);
    expect(keys[0].name).not.toBe(key);
    expect(await bindings.PRODUCTS.get(keys[0].name, "arrayBuffer")).toEqual(bytes);
  });

  it("resumes a failed old-key delete without duplicating bytes or overwriting review", async () => {
    const key = "product:" + original;
    await bindings.PRODUCTS.put(key, bytes, { metadata: meta });
    const failure = vi.spyOn(bindings.PRODUCTS, "delete").mockRejectedValueOnce(new Error("cleanup failed"));
    try {
      await expect(backfillPage(bindings)).rejects.toThrow("cleanup failed");
    } finally {
      failure.mockRestore();
    }
    const { id } = (await bindings.DB.prepare("SELECT id FROM image_metadata WHERE image_key IS NOT NULL").first<{ id: string }>())!;
    const cookie = await session();
    await request("/api/admin/products/" + id, "PUT", cookie, { description: "Revised" });
    expect((await backfillPage(bindings)).migrated).toBe(1);
    expect(await backfillPage(bindings)).toMatchObject({ migrated: 0, repaired: 0 });
    expect(await exemplar(id)).toBe("Revised");
    expect((await bindings.PRODUCTS.list()).keys.map(k => k.name)).toEqual(["product:" + id]);
  });
});
