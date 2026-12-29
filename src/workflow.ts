import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { DEFAULT_MAX_EDGE, OCR_MAX_EDGE, inspect, toJpeg } from "./images";
import { capitalize, describeImage, MODEL, PROMPT_VERSION } from "./ai";
import { recordProduct, sha256 } from "./db";
import { anchorBlock } from "./exemplars";
import type { Env, ProductMeta } from "./types";

export interface ListerParams {
  /** KV key (`upload:<id>`) holding the raw uploaded bytes. */
  uploadKey: string;
  contentType: string;
  filename?: string;
  /** Caller hint: photo contains tiny stamped codes / price stickers. */
  ocr?: boolean;
}

const retry = {
  retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

export class ProductListerWorkflow extends WorkflowEntrypoint<Env, ListerParams> {
  async run(event: WorkflowEvent<ListerParams>, step: WorkflowStep) {
    const { uploadKey, contentType, filename, ocr } = event.payload;

    const load = async () => {
      const bytes = await this.env.PRODUCTS.get(uploadKey, "arrayBuffer");
      if (!bytes) throw new Error(`staged upload ${uploadKey} is gone`);
      return bytes;
    };

    // 1 — validate that the upload really decodes as an image, whatever the
    // client claimed in Content-Type.
    const probe = await step.do("probe-source", retry, async () => {
      const info = await inspect(this.env.IMAGES, await load());
      if (!info) throw new Error("uploaded bytes are not a decodable image");
      return info;
    });

    // Supply catalogue guidance before the single identification pass.
    const anchors = await step.do("build-anchors", retry, async () => anchorBlock(this.env.DB));

    const edge = ocr ? OCR_MAX_EDGE : DEFAULT_MAX_EDGE;
    const identification = await step.do(`identify-${edge}px`, retry, async () => {
      const jpeg = await toJpeg(this.env.IMAGES, await load(), edge);
      const out = await describeImage(this.env.AI, jpeg.bytes, { exemplarText: anchors });
      if (!out.text) throw new Error("model returned an empty line");
      return { ...out, maxEdge: jpeg.maxEdge, jpegBytes: jpeg.bytes.byteLength };
    });

    const id = await step.do("allocate-product-id", async () => crypto.randomUUID());
    // Publish the original bytes with the AI provenance.
    const published = await step.do("publish-to-kv", retry, async () => {
      const title = capitalize(identification.text);
      const meta = {
        id,
        promptVersion: PROMPT_VERSION,
        title,
        raw: identification.text,
        contentType,
        filename,
        sourceFormat: probe.format,
        sourceWidth: probe.width,
        sourceHeight: probe.height,
        sourceBytes: probe.fileSize,
        analysedEdge: identification.maxEdge,
        analysedJpegBytes: identification.jpegBytes,
        promptTokens: identification.promptTokens,
        escalated: false,
        retrieved: false,
        model: MODEL,
        createdAt: new Date().toISOString(),
        instanceId: event.instanceId,
      } satisfies ProductMeta;
      const bytes = await load();
      const imageSha256 = await sha256(bytes);
      await this.env.PRODUCTS.put(`product:${id}`, bytes, { metadata: meta });
      return { ...meta, imageSha256 };
    });

    const { imageSha256, ...meta } = published;
    // An in-flight workflow may have checkpointed the old, title-keyed put.
    // Those entries follow the same backfill path as other historical products.
    if (meta.id) {
      await step.do("record-in-d1", retry, async () => {
        await recordProduct(this.env.DB, meta.id, meta.title, meta, imageSha256);
        return true;
      });
    }

    await step.do("cleanup-staging", retry, async () => {
      await this.env.PRODUCTS.delete(uploadKey);
      return true;
    });

    return meta;
  }
}
