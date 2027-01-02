# Product Lister – Cloudflare Workflow

**Live:** <https://product-lister-workflow.jacobs-7c7.workers.dev> ·   
**Admin view:** [product-lister-workflow.jacobs-7c7.workers.dev/admin](https://product-lister-workflow.jacobs-7c7.workers.dev/admin)
  
---

## Table of contents
- [Background](#background)
- [How it works / why I built it this way](#how-it-works--why-i-built-it-this-way)
  - [Technical Summary](#technical-summary)
  - [Step-by-Step Detail](#step-by-step-detail)
- [What broke, and how I fixed it](#what-broke-and-how-i-fixed-it)
- [What I'd do with more time](#what-id-do-with-more-time)
- [Protecting the admin view](#protecting-the-admin-view)
- [How I used AI](#how-i-used-ai)
- [What I'd suggest to Larkspur next](#what-id-suggest-to-larkspur-next)

## Background

I cast Larkspur as a small online reseller of home appliance replacement parts that has only sold on eBay, but is now building a direct-to-consumer website on Cloudflare.

Larkspur's primary challenge is to use an LLM to accurately generate product descriptions from images – a classic image captioning problem. Beyond accuracy, several problems are specific to this use case. The model must:
- produce a consistent syntax that's easy for buyers to assess
- generate unique descriptions of every product
- identify when different photos show the same item
- get the description right on the first attempt

## How it works / why I built it this way

### Technical Summary

This app combines product images with domain-prior injection and a simple lexical RAG strategy to build prompts optimized for open-weight vision-language models (in this case, qwen/qwen3.8-27b, running on Workers AI)

For each upload, a Cloudflare Workflow sends Qwen a resized photo, a default prompt, and a short hint about Larkspur's existing catalogue. Qwen aggregates these inputs to output a single listing title.

### Step-by-Step Detail

![Product listing workflow](docs/product-listing-workflow.svg)


1. Admin user uploads a product image in any standard format to a `POST` endpoint (`/admin/api/ingest`), stored in Cloudflare KV. KV is optimized for high-read, low-write, latency-sensitive workloads, ideal for hosting e-commerce images and resources.

2. CF Images converts the image to JPEG, resizes it to a 1024px long edge by default (1600px when the uploader requests OCR) and applies lossy compression to `q82`. This controls tokens and cost, and helps ensure consistent description syntax.

3. The Worker queries D1 for the mix of categories in the approved catalogue and the three vocabulary lists shown in step 4.

4. CF Workers, via Workers AI, sends Qwen a resized JPEG with D1-supplied catalogue guidance on common appliances, preferred part names and printed labels often mistaken for brands (for example, this prevents "ClimateZone", a component of a GE refrigerator, from being mistaken for a brand)

   **Excerpt from the identification prompt**

   >   ```text
   >   Identify the primary product in this image for an e-commerce catalog listing. …
   >   Return ONLY a single line using this structure …:
   >   <Brand if visible> <Appliance it belongs to> <Part Name> <Model or Part Number if visible>
   >   …
   >   Name the appliance it belongs to, using one of these (most common first):
   >   dishwasher, dryer, freezer, microwave, range, refrigerator, washer.
   >
   >   Part names already used in this catalogue — prefer one of these exact phrasings …
   >     Glass Shelf … Door Hinge …
   >
   >   These words are printed on parts but are NOT the brand and NOT the product name …
   >     climatezone — GE crisper humidity-control label …
   >   ```

5. Qwen outputs one title in that structure; the Worker enforces it in code (part number last, title case).

6. The Workflow saves the title to D1 and publishes it, even when incomplete. Each description is generated once: the model runs at upload, every page reads the saved title, and Workflows checkpoints each step so retries don't repeat a completed call.

7. Staff approve the wording or publish a revision in the admin view.


## What broke, and how I fixed it

1. In my first attempt at generating descriptions, the images I provided exceeded the context window limit that I set for the prompt. In response, I used Cloudflare Images to transform the image to a smaller resolution JPEG and apply q82 lossy compression, and also increased the context window size. This unexpectedly generated more verbose output with less accuracy. I had misunderstood the `max_completion_tokens` limit: it caps the output only, not the input. Subsequently, I instructed Claude to upload the same image in a variety of resolutions and context window sizes (test photo: a part stamped `BOSCH BSH-00611321`):


   | Long edge | What Qwen read | Prompt tokens |
   | --- | --- | --- |
   | 256px | "Portable Power Bank" (invented) | – |
   | 400px | "Canon EOS R" (invented) | – |
   | 768px | Bosch B**Z**H-00611321 (one character off) | – |
   | **1024px** | **Bosch BSH-00611321 (exact)** | **about 914** |
   | 1600px | **Bosch BSH-00611321 (exact)** | about 2,046 |
   | 2048px | **Bosch BSH-00611321 (exact)** | about 3,218 (3.5×, no gain) |

   Thus, 1024px became the default

2. I quickly discovered the `@cf` open weight models could not label parts from the image alone. On my 48 image test set, 36 came back with no appliance and 45 had no brand. For example, a Crosley fridge shelf came back as "Picture Frame". The model lacked knowledge of the catalogue, so I added the guidance in step 4 above.

3. More guidance was not always better. Listing all 33 catalogue part names pulled a plain glass shelf to "Refrigerator Crisper Drawer Glass Cover"; capping the list at 8 fixed it.

## What I'd do with more time

1. Serve shoppers resized images through Cloudflare Images; today `/image/<id>` returns the original upload.

2. Skip duplicate uploads: D1 includes each image's SHA-256, but the Workflow doesn't check it, so a file uploaded twice is evaluated by the model twice.

3. Move the original images from KV, which caps values at 25 MiB, to R2, built for large objects.

## Protecting the admin view

1. Create an Access application on <https://product-lister-workflow.jacobs-7c7.workers.dev/admin>, which covers the admin UI and API (`/admin/api`). Every route that writes, ingests or bills for inference lives under that prefix, so the one policy covers the whole privileged surface; `/`, `/api/products`, `/api/status/:id` and `GET /image/:id` stay public reads.

2. Create an Access policy: `Allow > Include Emails ending in > @larkspur.com`

3. Narrow the policy to admins, using one of these options:

   **3a. Option A** *Larkspur has Azure AD, or a SAML integration with SAML Groups synced over SCIM*: filter the policy for users in a particular AD or SAML group like "IT Admins"

   **3b. Option B** *Larkspur has only a rudimentary SAML configuration*: Set up External Evaluation to query Larkspur's DB (D1 here, but this would work for any DB on Cloudflare or another provider) for employees with role, "Super Admin"


## How I used AI

It would be easier to describe where I didn't use AI! This list isn't exhaustive:

1. I instructed coding agents – Claude, Codex and Google Antigravity – to handle all programming tasks; I asked Opus and Gemini Hydrogen for help with model selection, effort and running tests with the dynamic prompt submitted to `qwen3.8-27b`.

2. *Where an agent took me in the wrong direction:* When I asked Claude how to make Qwen’s titles more consistent with Larkspur’s catalogue, it suggested using the first title to look up similar approved listings and past corrections in D1, then asking Qwen for a second title with those examples. I was skeptical, but tried it. It worked, but even a photo with no visible part number could trigger another AI call. I simplified the workflow to one prompt (step 4 above).

3. Finally, I asked an agent to help me build the diagram in this README, cut my word count, and ensure that this documentation accurately describes this application


## What I'd suggest to Larkspur next

In addition to CF Access, Larkspur could use some app security:

1. **Page Shield** As an e-commerce site selling commodity parts, Larkspur is especially susceptible to Magecart-style attacks, where a compromised third-party script skims card details at checkout. Page Shield offers SRI, the best (and only) defense.

2. **AI Gateway** Route Workers AI calls through it to log each request, so Larkspur can see what the LLM costs while experimenting with reasoning and effort

3. **CDN** :)
