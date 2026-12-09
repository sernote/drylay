#!/usr/bin/env node
'use strict';
// Stage the GitHub Pages site directory: index.html, og.png, optional showreel.mp4, and static per-case entry pages
// under cases/<slug>/index.html with case-specific OpenGraph and Twitter meta tags.
const fs = require('node:fs');
const path = require('node:path');
const { readCases } = require('../ui/case-pack.js');

const escAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (s, max = 200) => (s.length <= max ? s : s.slice(0, max - 1).replace(/\s+\S*$/, '') + '…');

function metrikaSnippet() {
  return `<!-- Yandex.Metrika counter -->
<script type="text/javascript">
(function(){
  if (location.hostname !== 'drylay.tech') return; // rename: keep
  (function(m,e,t,r,i,k,a){
    m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};
    m[i].l=1*new Date();
    for (var j = 0; j < document.scripts.length; j++) { if (document.scripts[j].src === r) return; }
    k=e.createElement(t),a=e.getElementsByTagName(t)[0],k.async=1,k.src=r,a.parentNode.insertBefore(k,a);
  })(window, document, 'script', 'https://mc.yandex.ru/metrika/tag.js?id=114981788', 'ym');
  ym(114981788, 'init', {
    webvisor: true,
    clickmap: true,
    accurateTrackBounce: true,
    trackLinks: true,
    referrer: document.referrer,
    url: location.origin + location.pathname + location.search
  });
  var goal = function(name, params) {
    try { params ? ym(114981788, 'reachGoal', name, params) : ym(114981788, 'reachGoal', name); } catch (_) {}
  };
  document.addEventListener('DOMContentLoaded', function() {
    var meta = document.querySelector('meta[name="drylay-case"]');
    var qCase = new URLSearchParams(location.search).get('case');
    var caseSlug = qCase || (meta && meta.content) || '';
    var isShare = location.hash.indexOf('#s=') === 0;
    var isShareAB = isShare && !!document.querySelector('[data-shared-ab]');
    var source = caseSlug ? 'case' : (isShareAB ? 'share_ab' : (isShare ? 'share' : 'direct'));
    var p = { source: source };
    if (caseSlug) p.case = caseSlug;
    goal('open_source', p);
  });
  document.addEventListener('click', function(e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    var el;
    if ((el = t.closest('#run, [data-fast]'))) { goal('sim_run', { mode: el.id === 'run' ? 'live' : 'fast' }); return; }
    if (t.closest('.case-card .variants a, [data-shared-ab], #cases-pop a, #case-menu a')) { goal('case_switch'); return; }
    if (t.closest('#pal [data-type], [data-chaos]')) { goal('interact'); return; }
    if (t.closest('button[data-copy-cmd]')) { goal('copy_cli'); return; }
    if (t.closest('#share, [data-dlg="json"]')) { goal('share_open'); return; }
  }, true);
})();
</script>
<!-- /Yandex.Metrika counter -->`;
}

function withMetrika(html) {
  return html.replace(/<\/head>/, () => `${metrikaSnippet()}\n</head>`);
}

function casePage(html, record, siteBase = 'https://drylay.tech/') { // rename: keep
  const en = record.copy.en, ru = record.copy.ru;
  const title = `${en.title} — Drylay`;
  const ruTitle = `${(ru && ru.title) || en.title} — Drylay`;
  const desc = clip(en.answer ? `${en.question} ${en.answer}` : en.question, 220);
  const url = `${siteBase.replace(/\/+$/, '')}/cases/${record.slug}/`;
  return html
    .replace(/<title[^>]*>[\s\S]*?<\/title>/, () => `<title data-ru="${escAttr(ruTitle)}">${escAttr(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${escAttr(desc)}">`)
    .replace(/<meta property="og:title" content="[^"]*">/, () => `<meta property="og:title" content="${escAttr(title)}">`)
    .replace(/<meta property="og:description" content="[^"]*">/, () => `<meta property="og:description" content="${escAttr(desc)}">`)
    .replace(/<meta property="og:url" content="[^"]*">/, () => `<meta property="og:url" content="${escAttr(url)}">`)
    .replace(/<meta name="twitter:title" content="[^"]*">/, () => `<meta name="twitter:title" content="${escAttr(title)}">`)
    .replace(/<meta name="twitter:description" content="[^"]*">/, () => `<meta name="twitter:description" content="${escAttr(desc)}">`)
    .replace(/<\/head>/, () => `<link rel="canonical" href="${escAttr(url)}">\n<meta name="drylay-case" content="${escAttr(record.slug)}">\n</head>`);
}

function stageSite(root, outDir) {
  const html = withMetrika(fs.readFileSync(path.join(root, 'drylay.html'), 'utf8'));
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.html'), html);
  const og = path.join(root, 'docs', 'social-preview.png');
  fs.copyFileSync(og, path.join(outDir, 'og.png'));
  const reel = path.join(root, 'docs', 'showreel.mp4');
  if (fs.existsSync(reel)) fs.copyFileSync(reel, path.join(outDir, 'showreel.mp4'));
  const records = readCases(root);
  for (const r of records) {
    const dir = path.join(outDir, 'cases', r.slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), casePage(html, r));
  }
  return records.map((r) => r.slug);
}

if (require.main === module) {
  const out = process.argv[2] || 'site';
  const root = path.join(__dirname, '..');
  const slugs = stageSite(root, path.resolve(out));
  console.log(`Staged ${out} with index.html and ${slugs.length} case pages.`);
}

module.exports = { casePage, stageSite };
