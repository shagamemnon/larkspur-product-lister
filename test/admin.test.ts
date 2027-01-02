import { applyD1Migrations, introspectWorkflowInstance, reset, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { normalizeDescription } from "../src/admin";
import { backfillPage } from "../src/backfill";
import { MODEL, PROMPT_VERSION } from "../src/ai";
import { recordProduct, sha256 } from "../src/db";
import { deriveHint, titleScore } from "../src/exemplars";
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

function request(path: string, method = "GET", data?: unknown) {
  return exports.default.fetch(origin + path, {
    method, headers: { "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data), redirect: "manual",
  });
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

it.each([
  { ocr: false, edge: 1024 },
  { ocr: true, edge: 1600 },
])("saves an incomplete title from the single $edge px pass across a D1 retry", async ({ ocr, edge }) => {
  const instanceId = crypto.randomUUID();
  const uploadKey = "upload:" + instanceId;
  await bindings.PRODUCTS.put(uploadKey, bytes);
  const run = await introspectWorkflowInstance(bindings.LISTER, instanceId);
  try {
    await run.modify(async m => {
      await m.mockStepResult({ name: "probe-source" }, { width: 500, height: 300, format: "image/png" });
      await m.mockStepResult({ name: `identify-${edge}px` }, { text: "Control module", maxEdge: edge, jpegBytes: 100 });
      await m.disableRetryDelays();
      await m.mockStepError({ name: "record-in-d1" }, new Error("transient database error"), 1);
    });
    await bindings.LISTER.create({ id: instanceId, params: { uploadKey, contentType: "image/png", ocr } });
    await run.waitForStatus("complete");
    const output = await run.getOutput() as { id: string };
    expect(output).toMatchObject({ title: "Control Module", escalated: false, retrieved: false, analysedEdge: edge });
    expect(await row(output.id)).toMatchObject({
      image_key: "product:" + output.id, image_sha256: await sha256(bytes),
      ai_generated_description: "Control Module", ai_model: MODEL, prompt_version: PROMPT_VERSION,
      analysed_edge: edge, model_number: null, approved_by_human: 0,
    });
    expect((await bindings.PRODUCTS.list()).keys.map(k => k.name)).toEqual(["product:" + output.id]);
    expect(await bindings.PRODUCTS.get("product:" + output.id, "arrayBuffer")).toEqual(bytes);
  } finally {
    await run.dispose();
  }
});

describe("admin page", () => {
  it("renders review controls on /admin and never on the public gallery", async () => {
    await seed();
    for (const [path, admin] of [["/", false], ["/admin", true]] as const) {
      const page = await request(path);
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      const html = await page.text();
      // Review and upload controls are admin-only; the public gallery is read-only.
      for (const control of [">Approve<", ">Revise<", 'class="editor"', 'id="dropzone"', 'type="file"', "/admin/api/ingest"]) {
        expect(html.includes(control)).toBe(admin);
      }
      expect(html).toContain(admin ? '<a class="badge link" href="/">' : '<a class="badge link" href="/admin">');
    }
    // The secret-based sign-in is gone: the portal is public.
    expect((await request("/admin/login", "POST")).status).toBe(404);
    expect(await (await request("/")).text()).not.toContain("Admin secret");
  });

  it("serves no privileged route outside the /admin prefix", async () => {
    const id = await seed();
    // An Access policy scoped to /admin must cover every write and every
    // billable inference: none of these may answer outside that prefix.
    for (const [path, method] of [
      ["/api/ingest", "POST"],
      ["/", "POST"],
      ["/api/test", "POST"],
      ["/api/backfill", "POST"],
      ["/image/" + id, "DELETE"],
      ["/api/products/" + id, "PUT"],
    ] as const) {
      expect((await request(path, method, method === "PUT" ? { description: "x" } : undefined)).status).toBe(404);
    }
    // The product survived every one of those attempts.
    expect(await row(id)).toMatchObject({ id, approved_by_human: 0 });
    expect(await bindings.PRODUCTS.get("product:" + id, "arrayBuffer")).toEqual(bytes);
  });

  it("rejects a cross-origin write", async () => {
    const id = await seed();
    const response = await exports.default.fetch(origin + "/admin/api/products/" + id + "/approve", {
      method: "POST", headers: { origin: "https://evil.example" },
    });
    expect(response.status).toBe(403);
    expect(await row(id)).toMatchObject({ approved_by_human: 0 });
  });
});

describe("publish, approve and revert", () => {
  it("publishes human wording, preserves KV provenance and round-trips through the gallery, API and exemplar view", async () => {
    const id = await seed();
    const path = "/admin/api/products/" + id;
    const title = "iFix <Module> & seal";
    expect((await row(id))).toMatchObject({
      id, image_key: "product:" + id, model_number: "BSH-00611321", image_sha256: await sha256(bytes),
      image_width: 500, image_height: 300, analysed_edge: 1024, ai_model: "model", prompt_version: "test-v1",
      ai_confidence_score: null,
    });
    expect(await exemplar(id)).toBeNull();
    expect((await request(path + "/approve", "POST")).status).toBe(200);
    expect(await row(id)).toMatchObject({ published_description: original, approved_by_human: 1,
      ai_confidence_score: 1 });
    expect(await exemplar(id)).toBe(original);

    expect((await request(path, "PUT", { description: "  iFix  <Module>\n & seal  " })).status).toBe(200);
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

    expect((await request(path + "/revert", "POST")).status).toBe(200);
    expect(await row(id)).toMatchObject({ final_description: original, published_description: null, approved_by_human: 0,
      ai_confidence_score: null });
    expect(await exemplar(id)).toBeNull();
    expect((await request("/admin/api/products/" + id, "DELETE")).status).toBe(200);
    expect(await row(id)).toBeNull();
    expect((await request("/image/" + id)).status).toBe(404);
  });

  it("approves the latest revision rather than reverting to the AI wording", async () => {
    const id = await seed();
    const path = "/admin/api/products/" + id;
    const title = "Human wording";
    expect((await request(path, "PUT", { description: title })).status).toBe(200);
    expect((await request(path + "/approve", "POST")).status).toBe(200);
    expect(await row(id)).toMatchObject({ published_description: title, final_description: title,
      approved_by_human: 1, ai_confidence_score: 1 });
    expect(await exemplar(id)).toBe(title);
    // Revert still drops back to the model's wording, and a later approve signs off on that.
    expect((await request(path + "/revert", "POST")).status).toBe(200);
    expect((await request(path + "/approve", "POST")).status).toBe(200);
    expect(await row(id)).toMatchObject({ published_description: original, approved_by_human: 1 });
  });

  it("keeps equal AI titles independent and requires a UUID for an ambiguous deletion", async () => {
    const first = await seed();
    const second = await seed();
    expect((await request("/admin/api/products/" + encodeURIComponent(original), "DELETE")).status).toBe(409);
    await request("/admin/api/products/" + first, "PUT", { description: "Human wording" });
    expect(await exemplar(first)).toBe("Human wording");
    expect(await row(second)).toMatchObject({ final_description: original, approved_by_human: 0 });
    expect((await request("/image/" + first)).status).toBe(200);
    expect((await request("/image/" + second)).status).toBe(200);
  });

  it("rejects invalid edits and unknown IDs without changing a product", async () => {
    const id = await seed();
    const path = "/admin/api/products/" + id;
    for (const data of [null, {}, { description: 1 }, { description: " \n " }, { description: "a".repeat(301) }]) {
      expect((await request(path, "PUT", data)).status).toBe(400);
    }
    expect(normalizeDescription("🙂".repeat(300))).toBe("🙂".repeat(300));
    expect(await row(id)).toMatchObject({ final_description: original, approved_by_human: 0 });
    expect((await request("/admin/api/products/" + crypto.randomUUID() + "/approve", "POST")).status).toBe(404);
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
    let pages = 0;
    do {
      const url = "/admin/api/backfill" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "");
      const result = await request(url, "POST");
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
    await request("/admin/api/products/" + id, "PUT", { description: "Revised" });
    expect((await backfillPage(bindings)).migrated).toBe(1);
    expect(await backfillPage(bindings)).toMatchObject({ migrated: 0, repaired: 0 });
    expect(await exemplar(id)).toBe("Revised");
    expect((await bindings.PRODUCTS.list()).keys.map(k => k.name)).toEqual(["product:" + id]);
  });
});

describe("retrieval hint and the second-pass gate", () => {
  it("does not let a brandless, longer answer outrank a shorter correct one", async () => {
    const right = "Refrigerator Glass Shelf";
    // The measured glass-shelf regression: pass 2 pulled in a near-neighbour's
    // head noun. splitTitle() claims a brand once 4+ description tokens remain,
    // so before deriveHint() validated it, this scored 2 against the correct
    // answer's 1 and was accepted.
    const wrong = "Refrigerator Crisper Drawer Glass Cover Shelf";

    const rightHint = await deriveHint(bindings.DB, right);
    const wrongHint = await deriveHint(bindings.DB, wrong);

    expect(rightHint).toMatchObject({ appliance: "refrigerator", partNoun: "glass shelf", brand: null });
    expect(wrongHint.brand).toBe(null);
    expect(titleScore(wrong, wrongHint)).not.toBeGreaterThan(titleScore(right, rightHint));
  });

  it("keeps a brand it can justify, from the vocabulary or from ALL CAPS", async () => {
    // "GE" is in brand_vocabulary; "BOSCH" is not, but is written as a logo is.
    for (const [line, brand] of [
      ["GE Profile Dryer Control Panel 100720539", "GE"],
      ["BOSCH Control Module BSH-00611321", "BOSCH"],
    ] as const) {
      const hint = await deriveHint(bindings.DB, line);
      expect(hint.brand).toBe(brand);
      expect(titleScore(line, hint)).toBe(3 - (hint.appliance ? 0 : 1));
    }
  });

  it("infers the appliance from the part noun only when the line names none", async () => {
    // part_vocabulary maps "ice bin auger" to refrigerator.
    expect((await deriveHint(bindings.DB, "Ice Bin Auger")).appliance).toBe("refrigerator");
    // An explicit appliance in the line wins over the vocabulary's prior.
    expect((await deriveHint(bindings.DB, "Freezer Ice Bin Auger")).appliance).toBe("freezer");
  });
});
