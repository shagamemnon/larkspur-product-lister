import type { ListerParams } from "./workflow";

export interface Env {
  PRODUCTS: KVNamespace;
  AI: Ai;
  IMAGES: ImagesBinding;
  LISTER: Workflow<ListerParams>;
  DB: D1Database;
}

export interface ProductMeta {
  title: string;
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
  model: string;
  createdAt: string;
  instanceId: string;
}
