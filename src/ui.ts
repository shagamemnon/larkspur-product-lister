import type { CatalogueItem } from "./db";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "#39" }[c]};`);

const kb = (n?: number) => (n == null ? "–" : n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

function editor({ row, description }: CatalogueItem): string {
  if (!row) return '<p class="review">Untracked · Run backfill to enable review.</p>';
  const status = row.approved_by_human ? `Approved · ${esc(row.reviewed_at ?? "")}` : "Awaiting review";
  return `<div class="review"><p>${status}</p>
    <form class="editor" data-product="${esc(row.id)}">
      <div class="actions">
        <button type="submit" value="approve" formnovalidate>Approve</button>
        <button type="button" class="revise">Revise</button>
        ${row.approved_by_human
          ? '<button type="submit" value="revert" class="ghost" formnovalidate>Revert to AI wording</button>'
          : ""}
      </div>
      <div class="revision" hidden>
        <label>Description<textarea name="description" required>${esc(description)}</textarea></label>
        ${row.published_description !== null ? `<small>AI wording: ${esc(row.ai_generated_description ?? "")}</small>` : ""}
        <button type="submit" value="publish">Publish revision</button>
      </div>
      <output role="status"></output>
    </form></div>`;
}

export function galleryResponse(items: CatalogueItem[], isAdmin: boolean): Response {
  const cards = items
    .map((item) => {
      const { key, meta, description: title } = item;
      const src = `/image/${encodeURIComponent(key.replace(/^product:/, ""))}`;
      const facts = [
        meta?.sourceFormat && `${meta.sourceFormat.replace("image/", "")} ${meta.sourceWidth}×${meta.sourceHeight}`,
        meta?.analysedEdge && `analysed @ ${meta.analysedEdge}px · ${kb(meta.analysedJpegBytes)}`,
        meta?.promptTokens && `${meta.promptTokens} prompt tokens`,
        meta?.escalated && "OCR tier",
      ].filter(Boolean) as string[];
      return `<article class="card">
  <a href="${src}" target="_blank"><img src="${src}" alt="${esc(title)}" loading="lazy"></a>
  <h2>${esc(title)}</h2>
  <p class="facts">${facts.map(esc).join(" · ")}</p>
  <p class="meta">${esc(meta?.createdAt ?? item.row?.date_added ?? "")}</p>
  ${isAdmin ? editor(item) : !item.row ? '<p class="meta">Untracked</p>' : ""}
</article>`;
    })
    .join("\n");

  const html = `<!doctype html>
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
  .bar { display:flex; align-items:flex-start; justify-content:space-between; gap:1rem }
  .badge { margin:0; padding:.25rem .6rem; border:1px solid var(--line); border-radius:999px;
           background:var(--card); color:var(--dim); font-size:.8rem; font-weight:600;
           letter-spacing:.04em; text-transform:uppercase; text-decoration:none; white-space:nowrap }
  .badge.link:hover { color:var(--fg) }
  .actions { display:flex; gap:.5rem; flex-wrap:wrap }
  .revision { width:100%; margin-top:.6rem }
  button.ghost { background:transparent; color:var(--dim); border:1px solid var(--line); font-weight:500 }
  button.ghost:hover { color:var(--fg) }
  .review { margin:.75rem .85rem 0; border-top:1px solid var(--line); padding-top:.5rem }
  .review p, .review small, output { margin:0; color:var(--dim) }
  .editor { border:0; padding:.6rem 0 0 }
  .editor label, .editor small, output { display:block; width:100% }
  textarea { display:block; width:100%; min-height:4.5em; resize:vertical; font:inherit }
  .backfill { margin-top:.75rem }
</style></head><body>
<header>
  <div class="bar">
    <h1>Product <span>Lister</span></h1>
    ${isAdmin ? '<p class="badge">Admin</p>' : '<a class="badge link" href="/admin">Admin</a>'}
  </div>
  <p class="sub">Upload a product image to generate its catalogue description.</p>
  <form id="f">
    <input type="file" id="file" accept="image/*" required>
    <label class="chk"><input type="checkbox" id="ocr"> tiny stamped text (1600px)</label>
    <button type="submit">Catalogue it</button>
    <p id="out"></p>
  </form>
  ${isAdmin && items.some(item => !item.row) ? `<form id="backfill" class="backfill">
    <button>Backfill untracked products</button><output role="status"></output></form>` : ""}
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
${isAdmin ? adminScript : ""}
</body></html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", vary: "Cookie" },
  });
}

const adminScript = `<script>
async function submitReview(event) {
  const form = event.target;
  if (!form.matches('.editor, #backfill')) return;
  event.preventDefault();
  const action = event.submitter?.value || 'publish';
  const buttons = form.querySelectorAll('button');
  const status = form.querySelector('output');
  buttons.forEach(button => button.disabled = true);
  try {
    if (form.id === 'backfill') {
      let cursor = '', total = 0;
      do {
        status.textContent = 'Checking products… ' + total + ' tracked.';
        const response = await fetch('/api/admin/backfill' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), { method: 'POST' });
        if (!response.ok) throw new Error('Backfill interrupted. Sign in and retry to resume.');
        const page = await response.json();
        total += page.migrated + page.repaired;
        cursor = page.cursor;
      } while (cursor);
    } else {
      const url = '/api/admin/products/' + encodeURIComponent(form.dataset.product);
      const publish = action === 'publish';
      status.textContent = 'Saving…';
      const response = await fetch(publish ? url : url + '/' + action, publish
        ? { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ description: form.elements.description.value }) }
        : { method: 'POST' });
      if (!response.ok) throw new Error((await response.json()).error || 'Could not save the review.');
    }
    location.reload();
  } catch (error) {
    status.textContent = error.message;
    buttons.forEach(button => button.disabled = false);
  }
}
document.addEventListener('submit', submitReview);
document.addEventListener('click', event => {
  const button = event.target.closest('.revise');
  if (!button) return;
  const revision = button.closest('.editor').querySelector('.revision');
  revision.hidden = !revision.hidden;
  if (!revision.hidden) revision.querySelector('textarea').focus();
});
</script>`;
