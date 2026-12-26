# Admin revise + publish for product descriptions

Design doc — 2026-12-25

> **Amended 2026-12-25:** the admin portal moved to a public `/admin` page at the
> owner's request. `ADMIN_SECRET`, the sign-in form, the session cookie and
> `requireAdmin` are gone, so every section below about auth is historical and the
> anti-goal "the public gallery rendering edit controls to an anonymous visitor"
> no longer holds — `/` stays read-only, but `/admin` is open to anyone who can
> reach the Worker. The card controls are now **Approve** and **Revise**.

## Intent and why

The AI-written catalogue title is right often enough to ship but wrong often
enough to need a human. Today nothing can correct it: `ProductListerWorkflow`
writes `@cf/qwen/qwen3.8-27b`'s one-line answer straight to KV and that is the
catalogue, permanently. An admin browsing the gallery must be able to rewrite a
product's description and publish the rewrite as the catalogue's answer.

The published human wording is also the thing the prompt wants back: the
`image_metadata` schema is explicitly a few-shot corpus, and a row is only
"safe to put in a prompt once `approved_by_human = 1`". So every admin edit is
simultaneously a catalogue fix and a gold label. That is the why — not merely
tidier titles, but a growing corpus of accepted ones.

## Goals

- An admin can edit any product's description in place and publish it.
- The published description, not the AI's, is what the catalogue shows.
- Every publish records who approved it and when.
- Published rows become eligible for `prompt_exemplars` automatically.
- An admin can approve a correct AI description as-is, without editing it, so
  the corpus collects accepted titles and not only corrected ones.
- An admin can revert to the AI wording when they publish a mistake.

## Non-goals

- Real authentication or per-reviewer attribution (see Approaches / auth).
- Extracting `brand`, `brands`, `product_type`, `category`, `appliance`. The
  sibling worktree's `0003`–`0005` own that and have already concluded a single
  `brand` column is wrong; writing it here would create a column to unpick.
- The curation flags (`is_exemplar`, `is_negative`, `exemplar_note`). They need
  a judgement about *what an example teaches*, which is a different task from
  fixing a title.
- A pending/approved review queue. Publish-now means there is no backlog.
- Replacing a product's image, bulk edits, deleting from the admin UI beyond
  the existing `DELETE /image/:id`.

## Anti-goals

These make the work a failure even if it functions:

- The public gallery rendering edit controls to an anonymous visitor.
- Any write that is authorised by the page's rendered state rather than by a
  server-side check on the request itself.
- A revised title that displays correctly but leaves the stored row and the KV
  key disagreeing about what the product is.

## Constraints

- **The sibling worktree edits the same files.**
  `sample-thumbnails-batch-upload` has uncommitted changes to `src/ai.ts`,
  `src/index.ts`, `src/types.ts`, `wrangler.jsonc` and migrations `0003`–`0005`.
  Therefore: new logic lives in new files (`src/db.ts`, `src/admin.ts`), the
  edit to `src/index.ts` is confined to route dispatch lines, and
  `migrations/0002_create_image_metadata.sql` is copied verbatim so identical
  content merges without conflict.
- **Only the review columns are depended on.** `published_description`,
  `approved_by_human`, `reviewed_by`, `reviewed_at`, `final_description`.
  `0003`–`0005` do not touch these.
- Workers KV values cap at 25 MiB; the existing `MAX_BYTES` guard stands.
- `reviewed_by` is a foreign key to `users.uuid`; the only seeded user is
  `f47ac10b-58cc-4372-a567-0e02b2c3d479` (Super Admin).
- D1 has no `migrations_dir` configured in `wrangler.jsonc`; `./migrations` is
  the default, so both files are picked up as-is.

## Approaches

### KV key identity (decided: stable UUID)

The KV key *is* the title today (`product:Bosch Control Module BSH-00611321`),
so a rename has nowhere to go.

| Option | Trade-off |
| --- | --- |
| **Stable `product:<uuid>` key, D1 owns titles** (chosen) | Renames are free and the key never lies. Costs a backfill of existing keys and a change to `/image/` URLs. |
| Copy to the new key, delete the old | Keeps title-as-key, but breaks existing links and collides when two products land on one title. |
| Freeze the key at the ingest title | Cheapest, but key and displayed title drift apart forever. |

Chosen because every other option leaves a second, stale answer to "what is
this product called" lying around, which is the third anti-goal.
The UUID is `image_metadata.id`, so key and row id are the same string.

### Review gate (decided: publish now, revise later)

| Option | Trade-off |
| --- | --- |
| **AI title goes live on ingest; admins correct it after** (chosen) | Nothing vanishes from the gallery; unreviewed AI titles are public for a while. |
| Hold products back until approved | No unreviewed wording is ever public, but ingest stops being self-serve. |

Chosen by the human partner. Consequence recorded here: `approved_by_human = 0`
therefore means "not yet reviewed", *not* "not yet visible".

### Admin surface (decided: inline editing on the gallery)

| Option | Trade-off |
| --- | --- |
| **Inline editing on `/`, controls shown when the admin cookie validates** (chosen) | One page and one template; the public gallery becomes privilege-aware and can no longer be shared-cached. |
| A separate `/admin` page rendering from D1 | Privileged render path fully separate from the public one; two templates to keep in sync. |
| Admin page with pending/approved tabs | Useful at volume; speculative under publish-now. |

Chosen by the human partner after the caching and leak trade-off was put to
them. Mitigations, which are not optional given the anti-goals:

- The template receives an `isAdmin` boolean computed by the route from the
  request's cookie; it is the *only* thing that unlocks edit markup.
- `PUT`/`POST` admin endpoints re-check the secret from the request themselves
  and never trust that the page rendered an editor.
- `/` always responds `Cache-Control: no-store` with `Vary: Cookie`.

### Admin identity (decided: shared secret)

| Option | Trade-off |
| --- | --- |
| **Shared `ADMIN_SECRET`; `reviewed_by` is always the Super Admin** (chosen) | Works today with no account setup; no per-reviewer attribution. |
| Cloudflare Access, trusting `Cf-Access-Authenticated-User-Email` | Correct long-term and gives real attribution; needs account-side setup first. |
| `X-Admin-User` header validated against `users` | Attribution without Access, but a header anyone can set is not authentication. |

Chosen by the human partner. Recorded consequence: `reviewed_by` carries no
information until real auth lands, and the audit trail is "an admin", not
"which admin".

## The how, as decided

### Schema

`migrations/0002_create_image_metadata.sql` is copied verbatim from the sibling
worktree. No new migration and no schema change: `0002` already models this
feature exactly.

### Ingest (`src/workflow.ts`)

Step 4, `publish-to-kv`, changes shape:

- `const id = crypto.randomUUID()`; KV key becomes `product:${id}`.
- Original bytes stored as now, with `ProductMeta` metadata extended by `id`.
  KV metadata keeps carrying provenance (`contentType`, `filename`,
  `escalated`, `promptTokens`, `instanceId`) — those have no column in `0002`
  and do not belong in `attributes`, which the schema reserves for visual facts.

A new step 5, `record-in-d1`, inserts the row:

| Column | Value |
| --- | --- |
| `id` | the UUID |
| `image_key` | `product:<uuid>` |
| `image_sha256` | SHA-256 of the original bytes via `crypto.subtle.digest` |
| `image_width` / `image_height` | from the `probe-source` step |
| `analysed_edge` | the edge that produced the winning answer |
| `ai_generated_description` | the Title-Cased line |
| `ai_model` | `MODEL` from `src/ai.ts` |
| `prompt_version` | new `PROMPT_VERSION` constant in `src/ai.ts` |
| `model_number` | the trailing part token, via the existing `isPartToken` |
| `ai_confidence_score` | `NULL` — the model returns no score; set to `1.0` once a human approves or revises the title, and back to `NULL` on revert |

It is its own `step.do` so a D1 blip retries without re-running inference, and
it runs after the KV put so a row never references bytes that are not there.

### Reading (`src/db.ts`, `src/ui.ts`)

The gallery becomes one D1 query (`id`, `image_key`, `final_description`,
`ai_generated_description`, `published_description`, `approved_by_human`,
`reviewed_at`, `date_added`) merged by key with the existing single `KV.list`,
which still supplies the provenance facts line for free. Same two round trips
as today. `final_description` is what the card displays.

### Writing (`src/admin.ts`)

- `POST /admin/login` — form post, constant-time compare against
  `env.ADMIN_SECRET`, sets an `HttpOnly`, `Secure`, `SameSite=Strict` cookie.
- `POST /api/admin/products/:id/approve` — approve the AI wording unchanged.
  Copies `ai_generated_description` into `published_description` and flips the
  flag, rather than flipping the flag alone. Two reasons: the gold label is then
  literal rather than inferred through `final_description`'s `COALESCE`, and
  `revert` stays meaningful (flag-only approval would make it a no-op). Without
  this route `prompt_exemplars` could only ever hold titles a human *rewrote*,
  which is a systematically biased few-shot set and the opposite of the intent.
- `PUT /api/admin/products/:id` — body `{ description }`. Trimmed and
  whitespace-collapsed, capped at 300 chars, rejected if empty. Deliberately
  **not** run through `enforceFormat()`/`capitalize()`: a human override is the
  gold label and must survive verbatim. Writes `published_description`,
  `approved_by_human = 1`, `reviewed_by`, `reviewed_at = datetime('now')` and
  `ai_confidence_score = 1.0` (100%): a human-reviewed title is the gold label,
  so it also sorts first in `prompt_exemplars`. `revert` clears the score back
  to `NULL` along with the rest of the review state.
- `POST /api/admin/products/:id/revert` — clears `published_description` and
  sets `approved_by_human = 0`, so a bad publish is recoverable and the row
  leaves `prompt_exemplars`.
- `POST /api/admin/backfill` — one-shot: for each `product:` key whose suffix
  is not a UUID, re-key the bytes under a fresh `product:<uuid>`, insert a D1
  row with the old title as `ai_generated_description`, delete the old key.
  Needed because the key change otherwise strands the live catalogue.

### Routing (`src/index.ts`)

`/image/:id` replaces `/image/:title`. A non-UUID suffix falls back to a D1
lookup by `final_description` and a redirect, so existing links and the README
keep working. `DELETE` removes both the KV key and the D1 row.

### Settled during the builder check

A fresh engineer read this document and asked what they would still have to
guess. These are the answers, now binding:

- **Cookie value.** Not `ADMIN_SECRET` itself — an HMAC-SHA256 of a fixed
  label under `ADMIN_SECRET`, so the raw secret never reaches a cookie jar or a
  TLS-terminating proxy. One `requireAdmin(req, env)` helper derives the
  expected value and constant-time compares; every write calls it independently.
  **An unset or empty `ADMIN_SECRET` fails closed** (no login, no writes) rather
  than comparing `"" === ""` and authorising everyone.
- **KV metadata staleness.** `ProductMeta.title` / `.raw` stay, documented as
  *provenance*: what the AI said at ingest, never the current title. The card
  and `/api/products` read `final_description` from D1 for display. Publish does
  **not** re-`put` the image bytes — rewriting up to 24 MiB to refresh a metadata
  string is indefensible — and the anti-goal is satisfied because the stale
  string is no longer anything's answer to "what is this product called".
- **Which store is the spine.** The `KV.list` drives; D1 is a left join onto it.
  A product whose bytes exist can therefore never silently vanish from the
  catalogue, including rows ingested before this lands or where `record-in-d1`
  exhausted its retries after the KV put. Such a product renders from its KV
  metadata and is flagged in the UI as untracked, with backfill as the fix.
- **`/api/products` contract.** Additive only: it gains `final_description`,
  `published_description` and `approved_by_human`. No existing field is removed
  or repurposed, so the documented shape keeps working.
- **No 404 window.** `/image/:id` falls back to a direct `product:<suffix>` KV
  read after the D1 lookup, so existing title links and the README keep
  resolving before `backfill` has ever run.
- **Backfill safety.** Admin-gated (the secret login needs no D1 rows, so it is
  reachable from a cold start), idempotent, and ordered: the D1 row is inserted
  and the new key written *before* the old key is deleted, and keys that already
  have a row are skipped. Re-running it, or running it during an ingest, is safe.

## Calls I made, flagged for checking

- **`vitest` + `@cloudflare/vitest-pool-workers` added as dev dependencies.**
  The project has no test runner; the pure helpers and the publish/revert SQL
  need one. Per instruction, no end-to-end ingest is run.
- **No `enforceFormat()` on admin input** (reasoning above).
- **Revert included** though not requested: publish-now plus a shared secret
  means a wrong publish is both public and unattributable, and the fix is four
  lines.
- **`PROMPT_VERSION` is a hand-maintained constant.** It must be bumped when
  `USER_PROMPT` changes or exemplar provenance silently rots.
- **`0002`'s triggers are verified empirically before anything is built on
  them**, against a local D1. `trg_image_metadata_updated_at` updates its own
  table from an `AFTER UPDATE` (safe only while `recursive_triggers` is off),
  and the FTS triggers index `final_description`, a `VIRTUAL` generated column,
  from an external-content fts5 table. Both are expected to work. If either
  rejects a publish, the fix means changing the sibling worktree's file, which
  the "copied verbatim" constraint forbids — so that outcome comes back as a
  question rather than being patched here.

## Left to the builder

- Cookie name and max-age.
- Markup and styling of the inline editor within the existing card CSS.
- Whether backfill paginates or completes in one request.
- Error-response shapes for the admin endpoints, following the existing `json()`
  helper.
