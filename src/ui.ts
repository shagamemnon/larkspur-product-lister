import type { ProductMeta } from "./types";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "#39" }[c]};`);

const kb = (n?: number) => (n == null ? "–" : n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

export function gallery(items: Array<{ key: string; meta?: ProductMeta }>): string {
  const cards = items
    .map(({ key, meta }) => {
      const title = meta?.title ?? key.replace(/^product:/, "");
      const src = `/image/${encodeURIComponent(key.replace(/^product:/, ""))}`;
      const facts = [
        meta?.sourceFormat && `${meta.sourceFormat.replace("image/", "")} ${meta.sourceWidth}×${meta.sourceHeight}`,
        meta && `analysed @ ${meta.analysedEdge}px · ${kb(meta.analysedJpegBytes)}`,
        meta?.promptTokens && `${meta.promptTokens} prompt tokens`,
        meta?.escalated && "OCR tier",
      ].filter(Boolean) as string[];
      return `<article class="card">
  <a href="${src}" target="_blank"><img src="${src}" alt="${esc(title)}" loading="lazy"></a>
  <h2>${esc(title)}</h2>
  <p class="facts">${facts.map(esc).join(" · ")}</p>
  <p class="meta">${esc(meta?.createdAt ?? "")}</p>
</article>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Product Lister — Workers AI catalogue</title>
<style>
  :root { color-scheme: light dark; --bg:#0d1117; --fg:#e6edf3; --dim:#8b949e; --card:#161b22; --line:#30363d; --accent:#f38020; }
  @media (prefers-color-scheme: light){ :root{ --bg:#f6f8fa; --fg:#1f2328; --dim:#636c76; --card:#fff; --line:#d0d7de; } }
  * { box-sizing:border-box }
  body { margin:0; padding:2rem 1.25rem 4rem; background:var(--bg); color:var(--fg);
         font:15px/1.5 ui-sans-serif,-apple-system,"Segoe UI",Roboto,sans-serif }
  header { max-width:1200px; margin:0 auto 2rem }
  h1 { font-size:1.6rem; margin:0 0 .25rem } h1 span{ color:var(--accent) }
  .sub { color:var(--dim); margin:0 0 1.25rem }
  form { display:flex; gap:.6rem; flex-wrap:wrap; align-items:center; padding:1rem;
         background:var(--card); border:1px solid var(--line); border-radius:12px }
  button { background:var(--accent); border:0; color:#fff; font-weight:600; padding:.55rem 1.1rem;
           border-radius:8px; cursor:pointer } button[disabled]{ opacity:.5; cursor:wait }
  label.chk { color:var(--dim); display:flex; gap:.4rem; align-items:center }
  #out { color:var(--dim); width:100%; margin:0; font-variant-numeric:tabular-nums }
  .grid { max-width:1200px; margin:0 auto; display:grid; gap:1rem;
          grid-template-columns:repeat(auto-fill,minmax(250px,1fr)) }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; overflow:hidden; padding-bottom:.75rem }
  .card img { width:100%; aspect-ratio:4/3; object-fit:cover; display:block; background:#fff }
  .card h2 { font-size:.95rem; margin:.75rem .85rem .35rem; line-height:1.35 }
  .facts, .meta { margin:0 .85rem; color:var(--dim); font-size:.78rem }
  .meta { margin-top:.25rem; opacity:.7 }
  .empty { max-width:1200px; margin:0 auto; color:var(--dim) }
</style></head><body>
<header>
  <h1>Product <span>Lister</span></h1>
  <p class="sub">POST an image of any major format → Cloudflare Images normalises it to JPEG
    (1024px long edge, q82; 1600px OCR tier) → <code>@cf/qwen/qwen3.8-27b</code> writes the
    catalogue title → Workers KV keyed by that title, holding the original image.</p>
  <form id="f">
    <input type="file" id="file" accept="image/*" required>
    <label class="chk"><input type="checkbox" id="ocr"> tiny stamped text (1600px)</label>
    <button type="submit">Catalogue it</button>
    <p id="out"></p>
  </form>
</header>
${items.length ? `<div class="grid">${cards}</div>` : `<p class="empty">No products catalogued yet — upload one above.</p>`}
<script>
const f=document.getElementById('f'),out=document.getElementById('out');
f.onsubmit=async e=>{
  e.preventDefault();
  const file=document.getElementById('file').files[0]; if(!file) return;
  const btn=f.querySelector('button'); btn.disabled=true;
  out.textContent='Uploading '+file.name+' ('+Math.round(file.size/1024)+' KB)…';
  try{
    const r=await fetch('/api/ingest?wait=1'+(document.getElementById('ocr').checked?'&ocr=1':''),
      {method:'POST',headers:{'content-type':file.type||'application/octet-stream'},body:file});
    const j=await r.json();
    out.textContent=j.title?('✓ '+j.title+' — reloading…'):('✗ '+(j.error||JSON.stringify(j)));
    if(j.title) setTimeout(()=>location.reload(),900);
  }catch(err){ out.textContent='✗ '+err.message }
  btn.disabled=false;
};
</script>
</body></html>`;
}
