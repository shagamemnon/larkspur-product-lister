# Product Lister — Cloudflare Workflow

POST an image of any major format → Cloudflare Images normalises it to JPEG →
Workers AI (`@cf/qwen/qwen3.8-27b`) writes a one-line catalogue title → Workers KV
stores the **original image** under `product:<uuid>`. D1 holds the AI wording and
the published description shown in the public gallery.

**Live:** https://product-lister-workflow.jacobs-7c7.workers.dev

## Endpoints

Every privileged route sits under `/admin`, so one Cloudflare Access policy
scoped to that prefix covers the whole write surface. `/api/` is public reads
only — there is no unauthenticated ingest, delete or inference route.

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/admin/api/ingest` | raw image body **or** `multipart/form-data` (`image` / `file` / `photo`). `?wait=1` holds the connection until the workflow settles; `?ocr=1` forces the 1600px tier. Returns `202 {instanceId}` otherwise. The only ingest route — the admin upload form posts here. |
| `PUT` | `/admin/api/products/:id` | Publish `{"description":"…"}`. |
| `POST` | `/admin/api/products/:id/approve` | Approve the original AI wording. |
| `POST` | `/admin/api/products/:id/revert` | Restore the AI wording and clear approval. |
| `DELETE` | `/admin/api/products/:id` | Remove the original and its D1 record. Accepts a UUID or a title alias; an ambiguous title is `409`. |
| `POST` | `/admin/api/backfill` | Track one page of KV entries. Pass the returned `cursor` as `?cursor=…` until it is null. |
| `POST` | `/admin/api/test` | One-off inference probe (`?edge=`, `?anchors=1`, `?show_prompt=1`, …). Billable, so it is behind the prefix too. |
| `GET` | `/admin` | the same gallery with the per-product review controls. Public — no sign-in unless Access is in front of it. |
| `GET` | `/api/status/:instanceId` | workflow status + output |
| `GET` | `/api/products` | KV keys and ingest metadata, plus `final_description`, `published_description`, and `approved_by_human`. Use `final_description` for display. |
| `GET` | `/image/:id` | Original uploaded bytes. Old title links also resolve. |
| `GET` | `/` | public gallery (iterates all KV pairs), read-only |

All `/admin/api/` requests that carry an `Origin` header must match the Worker's
own origin, which blocks cross-site form posts.

```bash
curl -X POST 'https://product-lister-workflow.jacobs-7c7.workers.dev/admin/api/ingest?wait=1' \
  -H 'content-type: image/jpeg' --data-binary @part.jpg
# {"title":"BOSCH Control Module BSH-00611321", "analysedEdge":1024, ...}
```

## Workflow steps (`src/workflow.ts`)

1. `probe-source` — `IMAGES.info()` validates the bytes really decode as an image.
2. `identify-1024px` — Images transform → JPEG, **1024px long edge, quality 82**,
   `fit: "scale-down"` (aspect ratio preserved, never upscaled) → Workers AI.
3. `identify-1600px-ocr` — only when the 1024px answer contains **no model/part
   number**, which is the signal a stamped code was too small to read. Skipped
   when `?ocr=1` already ran the 1600px tier first.
4. `allocate-product-id` checkpoints a UUID. `publish-to-kv` stores the original under `product:<uuid>` with its ingest metadata.
5. `record-in-d1` saves the AI description, image digest, dimensions and inference provenance.
6. `cleanup-staging` — drops the staged upload key.

Image processing and storage steps retry 3× with exponential backoff.

## Title format

AI-generated titles follow `{BRAND} {DESCRIPTION} {MODEL NUMBER IF KNOWN}`, with any field
omitted when it isn't visible in the photo. The prompt asks for that order and
`enforceFormat()` in `src/ai.ts` also enforces it after the fact: it strips
leading condition/OEM words and moves a part-number token to the end if the
model buried it mid-sentence. Human edits preserve casing and punctuation and accept
1–300 characters after whitespace is normalized.

**One model, not several.** Cross-model fan-out is not worth it here: different
vision models disagree on the wording of `{DESCRIPTION}`, which is unresolvable
by voting, while the only field that actually goes wrong is the part number —
and that is a resolution problem (`BZH` vs `BSH` at 768px), fixed by the 1600px
OCR tier, not by a second model. If more certainty is needed, vote on the part
number alone across two or three passes of the *same* model.

## Why these sizes

Measured sweep against `@cf/qwen/qwen3.8-27b` on a stamped part number
(ground truth `BOSCH BSH-00611321`):

| Long edge | Output |
| --- | --- |
| 256px | `Portable Power Bank` (wrong) |
| 400px | `Canon EOS R` (wrong) |
| 768px | `Bosch BZH-00611321` (1-char OCR slip) |
| **1024px** | **`Bosch BSH-00611321` (exact, ~914 prompt tokens)** |
| 1600px | exact, ~2,046 prompt tokens |
| 2048px | exact, ~3,218 prompt tokens — no gain |

So 1024px q82 is the default, 1600px is the OCR tier, and `MIN_SAFE_MAX_EDGE = 768`
makes a ≤400px request impossible. `image_url.detail` does **not** resize
server-side (low/auto/high all billed 914 prompt tokens at 1024×768), so the bytes
are resized before base64-encoding.

## Verified

Ingested end-to-end on the deployed Worker: **JPEG, PNG, WebP, GIF, TIFF, HEIC**
(raw body and multipart), plus the `?ocr=1` 1600px tier. KV values cap at 25 MiB;
uploads above 24 MiB are rejected with `413`.

## Develop / deploy

```bash
npm install
npm run typecheck
npm test
npx wrangler d1 migrations apply DB --local
npx wrangler dev     # AI + Images bindings are remote:true (no local simulator)
```

For deployment, apply the migrations with
`npx wrangler d1 migrations apply DB --remote` and deploy with `npm run deploy`.

Open **/admin** for the review portal. The Worker itself has no sign-in and no
admin secret: put a Cloudflare Access policy on `/admin` (which covers
`/admin/api/*`) or anyone who can reach the Worker can upload and publish.
Choose **Backfill untracked products** to migrate existing images, then review a
card with **Approve** (publish the AI wording as-is) or **Revise** (edit the
wording, then **Publish revision**). Either records the seeded Super Admin and
the review time, and makes the wording eligible for prompt examples. **Revert to
AI wording** removes that approval.
