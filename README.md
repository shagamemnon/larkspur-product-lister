# Product Lister — Cloudflare Workflow

POST an image of any major format → Cloudflare Images normalises it to JPEG →
Workers AI (`@cf/qwen/qwen3.8-27b`) writes a one-line catalogue title → Workers KV
stores the **original image** under that **Capitalized title** → a public
`workers.dev` page lists every KV pair.

**Live:** https://product-lister-workflow.frank-6ac.workers.dev

## Endpoints

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/api/ingest` | raw image body **or** `multipart/form-data` (`image` / `file` / `photo`). `?wait=1` holds the connection until the workflow settles; `?ocr=1` forces the 1600px tier. Returns `202 {instanceId}` otherwise. |
| `GET` | `/api/status/:instanceId` | workflow status + output |
| `GET` | `/api/products` | JSON of every KV pair + metadata |
| `GET` | `/image/:title` | the original uploaded bytes for a product |
| `GET` | `/` | public gallery (iterates all KV pairs) + upload form |
| `DELETE` | `/image/:title` | remove a catalogue entry |

```bash
curl -X POST 'https://product-lister-workflow.frank-6ac.workers.dev/api/ingest?wait=1' \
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
4. `publish-to-kv` — `PRODUCTS.put("product:" + Title Case(line), originalBytes, {metadata})`.
5. `cleanup-staging` — drops the staged upload key.

Every step retries 3× with exponential backoff.

## Title format

Every title is `{BRAND} {DESCRIPTION} {MODEL NUMBER IF KNOWN}`, with any field
omitted when it isn't visible in the photo. The prompt asks for that order and
`enforceFormat()` in `src/ai.ts` also enforces it after the fact: it strips
leading condition/OEM words and moves a part-number token to the end if the
model buried it mid-sentence.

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
npx wrangler dev     # AI + Images bindings are remote:true (no local simulator)
npx wrangler deploy
```
