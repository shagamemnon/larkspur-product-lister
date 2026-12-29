import type { ListerParams } from "./workflow";

export interface Env {
  PRODUCTS: KVNamespace;
  AI: Ai;
  IMAGES: ImagesBinding;
  LISTER: Workflow<ListerParams>;
  DB: D1Database;
}

export interface ProductMeta {
  /** Absent on legacy title-keyed products. */
  id?: string;
  promptVersion?: string;
  /** AI wording at ingest. The current catalogue title lives in D1. */
  title: string;
  /** Raw AI output retained for provenance. */
  raw: string;
  contentType: string;
  filename?: string;
  sourceFormat?: string;
  sourceWidth?: number;
  sourceHeight?: number;
  sourceBytes?: number;
  analysedEdge: number;
  analysedJpegBytes: number;
  promptTokens?: number;
  escalated: boolean;
  /** The accepted title came from the retrieval-augmented pass. */
  retrieved?: boolean;
  model: string;
  createdAt: string;
  instanceId: string;
}
