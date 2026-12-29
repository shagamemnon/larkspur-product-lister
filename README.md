# Product Lister – Cloudflare Workflow

**Live:** <https://product-lister-workflow.jacobs-7c7.workers.dev> · **Admin view:** [product-lister-workflow.jacobs-7c7.workers.dev/admin](https://product-lister-workflow.jacobs-7c7.workers.dev/admin)

## How it works, and why I built it this way

I cast Larkspur as a small online reseller of home appliance replacement parts that has only sold on eBay, but is now building a direct-to-consumer website on Cloudflare.

Larkspur's primary challenge is to use an LLM to accurately generate product descriptions from images – a classic image captioning problem. Beyond accuracy, several problems are specific to this use case. The model must:
- produce a consistent syntax that's easy for buyers to assess
- generate unique descriptions of every product
- identify when different photos show the same item
- get the description right on the first attempt

### Technical Summary

This solution uses domain-prior injection and a simple lexical RAG strategy to build a prompt for an open-weight vision-language model (in this case, `qwen/qwen3.8-27b`, running on Workers AI). In plain terms, each prompt carries catalogue facts from D1. Workers, KV, D1, Cloudflare Images, and Workers AI are bundled in a Cloudflare Workflow:


<div align="center">

```mermaid
flowchart TD
A("1 · Admin uploads product image to Cloudflare KV")
B("2 · Cloudflare Images converts to JPEG, 1024px long edge, lossy compression")
C("3 · Workers query D1 for prior image-to-text translations")
D("4 · Workers send Qwen the transformed image plus a static prompt with dynamic D1 output, via Workers AI")
E("5 · Qwen outputs a title: brand + appliance + part name + model/part number, omitting unknowns")
F("6 · Workers save the title to D1 and publish it, even if incomplete, with a 0–1 confidence score")
G("7 · Staff approve or revise in admin; D1 score becomes 1.0")
A --> B --> C --> D --> E --> F --> G
F --> C
G --> C
```

</div>

### Technical Detail & Rationale

1. Admin user uploads a product image in any standard format, stored in Cloudflare KV. KV is optimized for high-read, low-write, latency-sensitive workloads, ideal for hosting e-commerce images and resources.

2. CF Images converts the image to JPEG, resizes it to a 1024px long edge by default (1600px when the uploader requests OCR) and applies lossy compression to q82. This controls tokens and cost, and helps ensure consistent description syntax.

3. CF Workers queries a D1 table of previously identified image/description combinations, returning the three lists shown in step 4. D1 is Cloudflare's relational database, best suited for structured data.

4. CF Workers, via Workers AI, sends Qwen a resized JPEG with D1-supplied catalogue guidance on common appliances, preferred part names and printed labels often mistaken for brands (for example, this prevents "ClimateZone", a component of a GE refrigerator, from being mistaken for a brand)

   **Excerpt from the identification prompt**

   ```text
   Identify the primary product in this image for an e-commerce catalog listing. …
   Return ONLY a single line using this structure …:
   <Brand if visible> <Appliance it belongs to> <Part Name> <Model or Part Number if visible>
   …
   Name the appliance it belongs to, using one of these (most common first):
   dishwasher, dryer, freezer, microwave, range, refrigerator, washer.

   Part names already used in this catalogue — prefer one of these exact phrasings …
     Glass Shelf … Door Hinge …

   These words are printed on parts but are NOT the brand and NOT the product name …
     climatezone — GE crisper humidity-control label …
   ```

5. Qwen outputs one title in that structure; the Worker enforces it in code (part number last, title case).

6. The Workflow saves the title to D1 and publishes it, even when incomplete. Each description is generated once: the model runs at upload, every page reads the saved title, and Workflows checkpoints each step so retries don't repeat a completed call.

7. Staff approve the wording or publish a revision in the admin view.


## What broke, and how I fixed it

1. I had misunderstood the `max_completion_tokens` limit: it caps output only, not input. So I instructed Claude Code to upload the same image at various resolutions and context window sizes. The test photo was a part stamped `BOSCH BSH-00611321`:

   | Long edge | What Qwen read | Prompt tokens |
   | --- | --- | --- |
   | 256px | "Portable Power Bank" (invented) | – |
   | 400px | "Canon EOS R" (invented) | – |
   | 768px | Bosch B**Z**H-00611321 (one character off) | – |
   | **1024px** | **Bosch BSH-00611321 (exact)** | **about 914** |
   | 2048px | exact | about 3,218 (3.5×, no gain) |

   1024px became the default.

2. I quickly discovered the `@cf` open weight models could not label parts from the image alone. On my 48-image test set, 36 answers named no appliance and 45 named no brand; a Crosley fridge shelf came back as "Picture Frame". The model lacked knowledge of the catalogue, so I added the guidance in step 4 above.

3. More guidance was not always better. Listing all 33 catalogue part names pulled a plain glass shelf to "Refrigerator Crisper Drawer Glass Cover"; capping the list at 8 fixed it.

## What I'd do with more time

1. Serve shoppers resized images through Cloudflare Images; today `/image/<id>` returns the original upload.

2. Skip duplicate uploads: D1 records each image's SHA-256, but the Workflow doesn't check it, so a file uploaded twice is described twice.

3. Move the original images from KV, which caps values at 25 MiB, to R2, built for large objects.

## Protecting the admin view

1. Create an Access application on <https://product-lister-workflow.jacobs-7c7.workers.dev/admin>, which covers the admin UI and API (`/admin/api`)

2. Create an Access policy: `Allow > Include Emails ending in > @larkspur.com`

3. Narrow the policy to admins, using whichever option fits Larkspur's identity provider:

   **3a. Option A** *Larkspur has Azure AD, or a SAML integration with SAML Groups synced over SCIM*: filter the policy for users in a particular AD or SAML group like "IT Admins"

   **3b. Option B** *Larkspur has only a rudimentary SAML configuration*: Set up External Evaluation to query Larkspur's DB (D1 here, but this would work for any DB on Cloudflare or another provider) for employees with role, "Super Admin"


## How I used AI

It would be easier to describe where I didn't use AI! This list isn't exhaustive:

1. I instructed coding agents – Claude, Codex and Google Antigravity - to handle all programming tasks; I asked Opus and Gemini Hydrogen for help with model selection, effort and running tests with the dynamic prompt submitted to `qwen3.8-27b`.


3. *Where an agent took me in the wrong direction:* When I asked Claude how to make Qwen’s titles more consistent with Larkspur’s catalogue, it suggested using the first title to look up similar approved listings and past corrections in D1, then asking Qwen for a second title with those examples. I was skeptical, but tried it. It worked, but even a photo with no visible part number could trigger another AI call. I simplified the workflow to one prompt (step 4 above).

## What I'd suggest to Larkspur next

In addition to CF Access, Larkspur could use some app security:

1. **Page Shield** As an e-commerce site selling commodity parts, Larkspur is especially susceptible to Magecart-style attacks, where a compromised third-party script skims card details at checkout. Page Shield offers SRI, the best (and only) defense.

2. **AI Gateway** Route Workers AI calls through it to log each request, so Larkspur can see what the LLM costs while experimenting with reasoning and effort

3. **CDN** :)
