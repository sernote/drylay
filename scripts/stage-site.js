#!/usr/bin/env node
'use strict';
// Stage the GitHub Pages site directory: index.html, og.png, optional showreel.mp4, and static per-case entry pages
// under cases/<slug>/index.html with case-specific OpenGraph and Twitter meta tags.
const fs = require('node:fs');
const path = require('node:path');
const { readCases } = require('../ui/case-pack.js');
const { getMetric } = require('../metrics/catalog.js');
const { embedUrl, embedSnippet } = require('../ui/embed.js');

const escAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const escHtml = escAttr;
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
  var caseEdited = false;
  window.addEventListener('drylay:run-complete', function(e) {
    if (e.detail && e.detail.case) goal('case_run_complete', { case: e.detail.case });
  });
  window.addEventListener('drylay:share-copied', function() { goal('share_copy_success'); });
  window.addEventListener('drylay:review-open', function() { goal('review_open'); });
  window.addEventListener('drylay:review-complete', function(e) {
    var d = e.detail;
    if (!d || !['pass', 'fail', 'missing'].includes(d.verdict)) return;
    // Deliberately limit the counter to known choices. Never forward case names or IDs from a plan.
    if (!['pin', 'shared', 'baseline', 'demo', 'case', 'grow', 'shrink', 'route', 'kv', 'traffic', 'import', 'empty'].includes(d.preset)) return;
    goal('review_complete', { verdict: d.verdict, preset: d.preset });
  });
  window.addEventListener('drylay:review-share', function(e) {
    var d = e.detail;
    if (d && ['markdown', 'plan', 'link'].includes(d.kind)) goal('review_share', { kind: d.kind });
  });
  window.addEventListener('drylay:case-edited', function(e) {
    if (!caseEdited) { caseEdited = true; goal('case_edit', e.detail && e.detail.case ? { case: e.detail.case } : undefined); }
  });
  document.addEventListener('click', function(e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    var el;
    if ((el = t.closest('#run'))) { if (el.getAttribute('aria-pressed') === 'false') goal('sim_run', { mode: 'live' }); return; }
    if (t.closest('[data-fast]')) { goal('sim_run', { mode: 'fast' }); return; }
    if (t.closest('[data-case-variant], [data-shared-ab]')) {
      if (!(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) goal('case_variant_switch');
      return;
    }
    if (t.closest('.case-card .variants a, #cases-pop a, #case-menu a')) { goal('case_switch'); return; }
    if (t.closest('#pal [data-type], [data-chaos]')) { goal('interact'); return; }
    if (t.closest('button[data-copy-cmd]')) { goal('copy_cli'); return; }
    if (t.closest('#share, [data-dlg="json"]')) { goal('share_open'); return; }
  }, true);
})();
</script>
<!-- /Yandex.Metrika counter -->`;
}

function withMetrika(html) {
  // Keep Webvisor out of the review, including its input fields and generated link.
  const dialog = '<dialog id="dlg-review"';
  if (!html.includes(dialog)) throw new Error('Missing review dialog in the staged editor');
  return html.replace(dialog, dialog + ' class="ym-hide-content"').replace(/<\/head>/, () => `${metrikaSnippet()}\n</head>`);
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

function caseTags(record) {
  const tags = new Set();
  const nodes = record.scenario?.nodes || [];
  const types = new Set(nodes.map((n) => n.type));
  const events = [...(record.scenario?.events || []), ...(record.variants?.a?.events || []), ...(record.variants?.b?.events || [])];
  const claimMetrics = new Set((record.copy?.en?.claims || []).map((c) => c.metric));
  if (types.has('api')) tags.add('api');
  if (types.has('agent')) tags.add('agents');
  if (claimMetrics.has('hit') || /cache|prefix|timestamp|affinity/.test(record.slug)) tags.add('cache');
  if (events.some((e) => e.do === 'kill' || e.do === 'slow') || /retry|outcome|percentile/.test(record.slug)) tags.add('failures');
  if (types.has('llm') || !tags.size) tags.add('gpu');
  return [...tags];
}

const GALLERY_CATS = [
  { id: 'all', en: 'All', ru: 'Все' },
  { id: 'api', en: 'API & Cost', ru: 'API и деньги' },
  { id: 'agents', en: 'Agents', ru: 'Агенты' },
  { id: 'cache', en: 'Prefix Cache', ru: 'Кэш префиксов' },
  { id: 'gpu', en: 'GPU & Sizing', ru: 'GPU и мощность' },
  { id: 'failures', en: 'Failures', ru: 'Сбои и отказы' },
];

const dec = (s, ru) => (ru ? s.replace('.', ',') : s);
const GALLERY_METRICS = {
  ttft95: { en: 'TTFT p95', ru: 'TTFT p95', f: (v, ru) => dec(v < 1 ? v.toFixed(2) : v < 10 ? v.toFixed(2) : v.toFixed(1), ru) + (ru ? ' с' : ' s') },
  ttft50: { en: 'TTFT p50', ru: 'TTFT p50', f: (v, ru) => dec(v < 1 ? v.toFixed(2) : v.toFixed(1), ru) + (ru ? ' с' : ' s') },
  e2e95: { en: 'End-to-end p95', ru: 'Полное время p95', f: (v, ru) => dec(v < 10 ? v.toFixed(2) : v.toFixed(1), ru) + (ru ? ' с' : ' s') },
  tpot95: { en: 'TPOT p95', ru: 'TPOT p95', f: (v, ru) => dec(v.toFixed(1), ru) + (ru ? ' мс' : ' ms') },
  tpot50: { en: 'TPOT p50', ru: 'TPOT p50', f: (v, ru) => dec(v.toFixed(1), ru) + (ru ? ' мс' : ' ms') },
  hit: { en: 'Prompt from cache', ru: 'Промпт из кэша', f: (v, ru) => `${dec((v * 100).toFixed(1), ru)}%` },
  perHour: { en: '$ per hour', ru: '$ в час', f: (v, ru) => `$${dec(v < 10 ? v.toFixed(2) : v.toFixed(1), ru)}` },
  perReq: { en: '$ per request', ru: '$ за запрос', f: (v, ru) => `$${dec(v < 0.01 ? v.toFixed(4) : v.toFixed(3), ru)}` },
  peak: { en: 'Peak pool load', ru: 'Пик загрузки', f: (v, ru) => `${dec((v * 100).toFixed(1), ru)}%` },
  util: { en: 'Pool utilization', ru: 'Загрузка пула', f: (v, ru) => `${dec((v * 100).toFixed(1), ru)}%` },
  okShare: { en: 'Successful', ru: 'Успешных', f: (v, ru) => `${dec((v * 100).toFixed(1), ru)}%` },
  need: { en: 'Nodes needed', ru: 'Нужно нод', f: (v, ru, side) => (side && side.needAtLeast ? '≥ ' : '') + dec(v % 1 ? v.toFixed(1) : String(v), ru) },
  tokPerSec: { en: 'Output tok/s', ru: 'Выход ток/с', f: (v) => String(Math.round(v)) },
  arr: { en: 'Requests', ru: 'Запросов', f: (v) => String(Math.round(v)) },
};

function deltaInfo(k, va, vb) {
  if (va == null || vb == null || !Number.isFinite(va) || !Number.isFinite(vb)) return { text: '—', cls: '' };
  if (va === 0) return { text: vb === 0 ? '0%' : '—', cls: '' };
  const x = (vb - va) / Math.abs(va);
  if (Math.abs(x) < 0.005) return { text: '0%', cls: '' };
  const text = `${x > 0 ? '+' : '−'}${Math.round(Math.abs(x) * 100)}%`;
  const better = getMetric(k)?.better;
  const cls = better ? ((x < 0) === (better === 'low') ? 'good' : 'bad') : '';
  return { text, cls };
}

function galleryCardData(record) {
  const en = record.copy.en, ru = record.copy.ru || en;
  const tags = caseTags(record);
  const g = record.golden;
  const defaults = ['ttft95', 'hit', 'perHour', 'okShare', 'peak', 'tpot95', 'need'];
  const claimMetrics = (en.claims || []).map((c) => c.metric);
  const keys = [];
  if (g && g.a) {
    for (const k of [...claimMetrics, ...defaults]) {
      if (GALLERY_METRICS[k] && g.a[k] != null && !keys.includes(k)) keys.push(k);
      if (keys.length >= 3) break;
    }
  }
  const rows = keys.map((k) => {
    const m = GALLERY_METRICS[k], va = g.a[k], vb = g.b ? g.b[k] : null;
    const d = g.b ? deltaInfo(k, va, vb) : { text: '', cls: '' };
    return {
      en: m.en, ru: m.ru,
      aEn: m.f(va, false, g.a), aRu: m.f(va, true, g.a),
      bEn: vb == null ? null : m.f(vb, false, g.b), bRu: vb == null ? null : m.f(vb, true, g.b),
      delta: d.text, cls: d.cls,
    };
  });
  const head = rows.find((r) => r.bEn != null && r.delta && r.delta !== '0%' && r.delta !== '—') || rows[0] || null;
  return {
    slug: record.slug,
    tags,
    basis: record.scenario?.basis || 'assumed',
    hasB: !!record.variants?.b,
    en: { title: en.title, question: en.question, answer: en.answer || '', a: en.variants?.a || 'A', b: en.variants?.b || null },
    ru: { title: ru.title, question: ru.question, answer: ru.answer || '', a: ru.variants?.a || 'A', b: ru.variants?.b || null },
    head,
    rows,
  };
}

function casesGalleryPage(records, siteBase = 'https://drylay.tech/') { // rename: keep
  const base = siteBase.replace(/\/+$/, '') + '/';
  const url = `${base}cases/`;
  const title = 'LLM Platform Cases — Drylay';
  const desc = `${records.length} interactive AI-platform failure and sizing cases: prompt prefix caching, multi-step agents, API vs GPU, retry storms and KV limits. Run in browser or CLI.`;
  const items = records.map(galleryCardData);
  const safeJson = JSON.stringify({ base, cats: GALLERY_CATS, items }).replace(/[</]/g, (c) => (c === '<' ? '\\u003c' : '\\/'));
  const cardsHtml = items.map((c) => {
    const badge = c.head
      ? `<div class="delta ${escAttr(c.head.cls)}"><span>${escHtml(c.head.en)}</span><b>${escHtml(c.head.bEn ? `${c.head.aEn} → ${c.head.bEn} (${c.head.delta})` : c.head.aEn)}</b></div>`
      : '';
    const trs = c.rows.map((r) => (r.bEn != null
      ? `<tr><th>${escHtml(r.en)}</th><td>${escHtml(r.aEn)}</td><td>${escHtml(r.bEn)}</td><td class="${escAttr(r.cls)}">${escHtml(r.delta)}</td></tr>`
      : `<tr><th>${escHtml(r.en)}</th><td colspan="3">${escHtml(r.aEn)}</td></tr>`)).join('');
    const tbl = c.rows.length
      ? `<table class="mini"><thead><tr><th></th>${c.hasB ? '<th>A</th><th>B</th><th>Δ</th>' : '<th colspan="3">A</th>'}</tr></thead><tbody>${trs}</tbody></table>`
      : '';
    const cmd = `npx @ser_no/drylay case run ${c.slug}`;
    return `<article class="card" data-slug="${escAttr(c.slug)}" data-tags="${escAttr(c.tags.join(' '))}">
      <div class="meta">${c.tags.map((t) => `<span class="tag">${escHtml(GALLERY_CATS.find((x) => x.id === t)?.en || t)}</span>`).join('')}${c.basis === 'validated' ? '<span class="tag ok">Validated</span>' : ''}</div>
      <h2><a href="./${escAttr(c.slug)}/">${escHtml(c.en.title)}</a></h2>
      <p class="q">${escHtml(c.en.question)}</p>
      ${badge}${tbl}
      ${c.en.answer ? `<p class="ans">${escHtml(c.en.answer)}</p>` : ''}
      <div class="acts">
        <a class="btn primary" href="./${escAttr(c.slug)}/">Open in simulator</a>
        <button type="button" class="btn" data-embed="${escAttr(c.slug)}">Embed &lt;iframe&gt;</button>
        <button type="button" class="btn ghost" data-copy-cmd="${escAttr(cmd)}" title="${escAttr(cmd)}">Copy CLI</button>
      </div>
    </article>`;
  }).join('\n');

  const metrika = metrikaSnippet()
    .replace(/var source = .*?;/, () => "var source = 'gallery';")
    .replace(/if \(t\.closest\('#share, \[data-dlg="json"\]'\)\) \{ goal\('share_open'\); return; \}/, () => "if (t.closest('[data-embed], #g-embed-copy')) { goal('share_open'); return; }");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escHtml(title)}</title>
<meta name="description" content="${escAttr(desc)}">
<link rel="canonical" href="${escAttr(url)}">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22%3E%3Crect width=%2232%22 height=%2232%22 rx=%227%22 fill=%22%2318263A%22/%3E%3Cpath d=%22M8 16h6m0 0 6-7m-6 7h6m-6 0 6 7%22 fill=%22none%22 stroke=%22%23F6F8F9%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22/%3E%3Ccircle cx=%228%22 cy=%2216%22 r=%223%22 fill=%22%23F6F8F9%22/%3E%3Crect x=%2220%22 y=%226.5%22 width=%226%22 height=%225%22 rx=%221.2%22 fill=%22%236EA0F5%22/%3E%3Crect x=%2220%22 y=%2213.5%22 width=%226%22 height=%225%22 rx=%221.2%22 fill=%22%236EA0F5%22/%3E%3Crect x=%2220%22 y=%2220.5%22 width=%226%22 height=%225%22 rx=%221.2%22 fill=%22%236EA0F5%22/%3E%3C/svg%3E">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Drylay">
<meta property="og:title" content="${escAttr(title)}">
<meta property="og:description" content="${escAttr(desc)}">
<meta property="og:url" content="${escAttr(url)}">
<meta property="og:image" content="${escAttr(base + 'og.png')}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escAttr(title)}">
<meta name="twitter:description" content="${escAttr(desc)}">
<meta name="twitter:image" content="${escAttr(base + 'og.png')}">
<script>
if (location.protocol === 'https:' || location.protocol === 'http:') {
  const f = document.createElement('link');
  f.rel = 'stylesheet';
  f.href = 'https://fonts.googleapis.com/css2?family=Sofia+Sans:wght@400;600;800&family=Sofia+Sans+Condensed:wght@500;700;800&display=swap';
  f.media = 'print'; f.onload = () => { f.media = 'all'; };
  document.head.append(f);
}
</script>
<style>
:root {
  --paper: #f6f6f7; --card: #ffffff; --ink: #16181d; --ink-2: #5b616e;
  --line: #dedee3; --flow: #2563eb; --ok: #15803d; --bad: #b91c1c;
  --sans: 'Sofia Sans', system-ui, -apple-system, sans-serif;
  --cond: 'Sofia Sans Condensed', 'Sofia Sans', system-ui, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #111318; --card: #191c24; --ink: #eef0f5; --ink-2: #9ba3b4;
    --line: #2a2f3d; --flow: #60a5fa; --ok: #4ade80; --bad: #f87171;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 400 15px/1.45 var(--sans); }
header { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 10px; padding: 12px 20px; background: var(--card); border-bottom: 1px solid var(--line); }
.brand { font: 800 19px/1 var(--cond); color: var(--ink); text-decoration: none; letter-spacing: .01em; }
.grow { flex: 1; }
main { max-width: 1180px; margin: 0 auto; padding: 28px 20px 56px; }
h1 { margin: 0 0 8px; font: 800 32px/1.15 var(--cond); }
.sub { margin: 0 0 20px; color: var(--ink-2); max-width: 68ch; font-size: 15.5px; }
.filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 22px; }
.pill { padding: 6px 12px; border: 1px solid var(--line); border-radius: 999px; background: var(--card); color: var(--ink); font: 600 13px/1.2 var(--sans); cursor: pointer; }
.pill[aria-pressed="true"] { background: var(--ink); color: var(--card); border-color: var(--ink); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 16px; }
.card { display: flex; flex-direction: column; gap: 10px; padding: 16px; background: var(--card); border: 1px solid var(--line); border-radius: 8px; }
.card[hidden] { display: none; }
.meta { display: flex; flex-wrap: wrap; gap: 6px; }
.tag { padding: 2px 7px; border-radius: 4px; background: var(--paper); border: 1px solid var(--line); color: var(--ink-2); font-size: 11.5px; font-weight: 600; }
.tag.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--line)); }
.card h2 { margin: 0; font: 700 19px/1.2 var(--cond); }
.card h2 a { color: var(--ink); text-decoration: none; }
.card h2 a:hover { color: var(--flow); }
.q { margin: 0; font-size: 14px; color: var(--ink-2); }
.delta { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding: 7px 10px; border-radius: 6px; background: var(--paper); border: 1px solid var(--line); font-size: 13px; }
.delta span { color: var(--ink-2); }
.delta b { font: 700 14px/1.2 var(--cond); font-variant-numeric: tabular-nums; }
.delta.good b { color: var(--ok); }
.delta.bad b { color: var(--bad); }
.mini { width: 100%; border-collapse: collapse; font-size: 12.5px; font-variant-numeric: tabular-nums; }
.mini th, .mini td { padding: 4px 6px; border-bottom: 1px solid var(--line); text-align: right; }
.mini th:first-child { text-align: left; color: var(--ink-2); font-weight: 500; }
.mini thead th { color: var(--ink-2); font-weight: 600; font-size: 11.5px; }
.mini td.good { color: var(--ok); font-weight: 600; }
.mini td.bad { color: var(--bad); font-weight: 600; }
.ans { margin: 0; font-size: 13px; color: var(--ink); line-height: 1.4; }
.acts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: auto; padding-top: 6px; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 6px 11px; border: 1px solid var(--line); border-radius: 5px; background: var(--card); color: var(--ink); font: 600 13px/1.2 var(--sans); text-decoration: none; cursor: pointer; }
.btn:hover { border-color: var(--ink); }
.btn.primary { background: var(--flow); border-color: var(--flow); color: #fff; }
.btn.primary:hover { filter: brightness(1.06); }
.btn.ghost { background: transparent; color: var(--ink-2); }
dialog { max-width: 560px; width: calc(100% - 24px); padding: 18px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: var(--ink); }
dialog::backdrop { background: rgba(0,0,0,.45); }
dialog h3 { margin: 0 0 8px; font: 700 19px/1.2 var(--cond); }
.opts { display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: center; margin: 10px 0; font-size: 13px; }
.opts select { padding: 4px 6px; border: 1px solid var(--line); border-radius: 4px; background: var(--paper); color: var(--ink); font: inherit; }
dialog textarea { width: 100%; padding: 8px; border: 1px solid var(--line); border-radius: 5px; background: var(--paper); color: var(--ink); font: 12px/1.35 ui-monospace, Menlo, Consolas, monospace; }
dialog .row { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
.note { font-size: 12.5px; color: var(--ink-2); }
@media (max-width: 600px) {
  main { padding: 20px 14px 40px; }
  .grid { grid-template-columns: 1fr; }
}
</style>
${metrika}
</head>
<body>
<header>
  <a class="brand" href="../">Drylay</a>
  <a class="btn" id="g-sim" href="../">Open simulator</a>
  <span class="grow"></span>
  <button type="button" class="btn" id="g-lang">RU</button>
  <a class="btn ghost" target="_blank" rel="noopener noreferrer" href="https://github.com/sernote/drylay">GitHub</a>
</header>
<main>
  <h1 id="g-h1">LLM Platform Cases</h1>
  <p class="sub" id="g-sub">Interactive before/after simulations of real AI-platform bottlenecks. Open any case in the browser, copy its CLI check, or embed it in a post or RFC.</p>
  <div class="filters" id="g-filters" role="group" aria-label="Case categories"></div>
  <div class="grid" id="g-grid">${cardsHtml}</div>
</main>
<dialog id="g-embed-dlg">
  <h3 id="g-embed-title">Embed case</h3>
  <div class="opts">
    <label><span id="g-lbl-theme">Theme</span> <select id="g-e-theme"><option value="light">Light</option><option value="dark">Dark</option></select></label>
    <label><span id="g-lbl-var">Variant</span> <select id="g-e-var"><option value="a">A</option><option value="b">B</option></select></label>
    <label><span id="g-lbl-lang">Language</span> <select id="g-e-lang"><option value="en">EN</option><option value="ru">RU</option></select></label>
    <label><input type="checkbox" id="g-e-auto"> <span id="g-lbl-auto">Autorun</span></label>
  </div>
  <textarea id="g-e-code" rows="4" readonly spellcheck="false"></textarea>
  <div class="row">
    <button type="button" class="btn primary" id="g-embed-copy">Copy &lt;iframe&gt;</button>
    <span class="note" id="g-e-msg" role="status"></span>
    <span class="grow"></span>
    <button type="button" class="btn" id="g-e-close">Close</button>
  </div>
</dialog>
<script id="g-data" type="application/json">${safeJson}</script>
<script>
(function(){
  const data = JSON.parse(document.getElementById('g-data').textContent);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const qLang = new URLSearchParams(location.search).get('lang');
  let lang = qLang === 'ru' || qLang === 'en' ? qLang : ((() => { try { return localStorage.getItem('drylay.lang'); } catch { return null; } })() === 'ru' ? 'ru' : 'en');
  let cat = 'all';
  let activeSlug = null;
  const t = (en, ru) => (lang === 'ru' ? ru : en);
  const $ = (id) => document.getElementById(id);

  function render() {
    document.documentElement.lang = lang;
    $('g-lang').textContent = lang === 'ru' ? 'EN' : 'RU';
    $('g-sim').textContent = t('Open simulator', 'Открыть симулятор');
    $('g-sim').href = lang === 'ru' ? '../?lang=ru' : '../';
    $('g-h1').textContent = t('LLM Platform Cases', 'Кейсы AI-платформ');
    $('g-sub').textContent = t(
      'Interactive before/after simulations of real AI-platform bottlenecks. Open any case in the browser, copy its CLI check, or embed it in a post or RFC.',
      'Интерактивные симуляции «до и после» для типовых узких мест AI-платформ. Откройте кейс в браузере, скопируйте CLI-команду или встройте в статью или RFC.'
    );
    $('g-filters').innerHTML = data.cats.map((c) => {
      const n = c.id === 'all' ? data.items.length : data.items.filter((x) => x.tags.includes(c.id)).length;
      return '<button type="button" class="pill" data-cat="' + esc(c.id) + '" aria-pressed="' + (cat === c.id) + '">' + esc(c[lang]) + ' (' + n + ')</button>';
    }).join('');
    $('g-grid').innerHTML = data.items.map((c) => {
      const copy = c[lang] || c.en;
      const show = cat === 'all' || c.tags.includes(cat);
      const href = './' + encodeURIComponent(c.slug) + '/' + (lang === 'ru' ? '?lang=ru' : '');
      const cmd = 'npx @ser_no/drylay' + (lang === 'ru' ? ' --lang ru' : '') + ' case run ' + c.slug;
      const tagsHtml = c.tags.map((id) => '<span class="tag">' + esc((data.cats.find((x) => x.id === id) || {})[lang] || id) + '</span>').join('')
        + (c.basis === 'validated' ? '<span class="tag ok">' + esc(t('Validated', 'Сверено с фактом')) + '</span>' : '');
      const head = c.head ? '<div class="delta ' + esc(c.head.cls) + '"><span>' + esc(c.head[lang]) + '</span><b>'
        + esc(c.head.bEn ? ((lang === 'ru' ? c.head.aRu : c.head.aEn) + ' → ' + (lang === 'ru' ? c.head.bRu : c.head.bEn) + ' (' + c.head.delta + ')') : (lang === 'ru' ? c.head.aRu : c.head.aEn))
        + '</b></div>' : '';
      const trs = c.rows.map((r) => {
        const a = lang === 'ru' ? r.aRu : r.aEn, b = lang === 'ru' ? r.bRu : r.bEn;
        return b != null
          ? '<tr><th>' + esc(r[lang]) + '</th><td>' + esc(a) + '</td><td>' + esc(b) + '</td><td class="' + esc(r.cls) + '">' + esc(r.delta) + '</td></tr>'
          : '<tr><th>' + esc(r[lang]) + '</th><td colspan="3">' + esc(a) + '</td></tr>';
      }).join('');
      const tbl = c.rows.length ? '<table class="mini"><thead><tr><th></th>' + (c.hasB ? '<th>A</th><th>B</th><th>Δ</th>' : '<th colspan="3">A</th>') + '</tr></thead><tbody>' + trs + '</tbody></table>' : '';
      return '<article class="card" data-slug="' + esc(c.slug) + '"' + (show ? '' : ' hidden') + '>'
        + '<div class="meta">' + tagsHtml + '</div>'
        + '<h2><a href="' + esc(href) + '">' + esc(copy.title) + '</a></h2>'
        + '<p class="q">' + esc(copy.question) + '</p>'
        + head + tbl
        + (copy.answer ? '<p class="ans">' + esc(copy.answer) + '</p>' : '')
        + '<div class="acts">'
        + '<a class="btn primary" href="' + esc(href) + '">' + esc(t('Open in simulator', 'Открыть')) + '</a>'
        + '<button type="button" class="btn" data-embed="' + esc(c.slug) + '">' + esc(t('Embed <iframe>', 'Встроить')) + '</button>'
        + '<button type="button" class="btn ghost" data-copy-cmd="' + esc(cmd) + '" title="' + esc(cmd) + '">' + esc(t('Copy CLI', 'CLI')) + '</button>'
        + '</div></article>';
    }).join('');
  }

  function updateEmbed() {
    const item = data.items.find((x) => x.slug === activeSlug);
    if (!item) return;
    const theme = $('g-e-theme').value, v = $('g-e-var').value, elang = $('g-e-lang').value, auto = $('g-e-auto').checked;
    const q = new URLSearchParams();
    if (elang === 'ru') q.set('lang', 'ru');
    q.set('case', item.slug);
    if (v === 'b' && item.hasB) q.set('variant', 'b');
    q.set('embed', '1');
    q.set('theme', theme);
    if (auto) q.set('autorun', '1');
    const src = data.base + '?' + q.toString();
    const title = (item[elang] || item.en).title;
    $('g-e-code').value = '<iframe src="' + esc(src) + '" title="' + esc(title) + '" width="100%" height="560" style="border:1px solid #d7d7dc;border-radius:8px" loading="lazy"></iframe>';
    $('g-e-msg').textContent = '';
  }

  $('g-lang').addEventListener('click', () => {
    lang = lang === 'ru' ? 'en' : 'ru';
    try { localStorage.setItem('drylay.lang', lang); } catch {}
    const u = new URL(location.href);
    if (lang === 'ru') u.searchParams.set('lang', 'ru'); else u.searchParams.delete('lang');
    history.replaceState(null, '', u.href);
    render();
  });

  $('g-filters').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    cat = b.dataset.cat;
    render();
  });

  $('g-grid').addEventListener('click', async (e) => {
    const emb = e.target.closest('[data-embed]');
    if (emb) {
      activeSlug = emb.dataset.embed;
      const item = data.items.find((x) => x.slug === activeSlug);
      if (!item) return;
      $('g-embed-title').textContent = t('Embed: ', 'Встроить: ') + (item[lang] || item.en).title;
      $('g-lbl-theme').textContent = t('Theme', 'Тема');
      $('g-e-theme').options[0].textContent = t('Light', 'Светлая');
      $('g-e-theme').options[1].textContent = t('Dark', 'Тёмная');
      $('g-lbl-var').textContent = t('Variant', 'Вариант');
      $('g-lbl-lang').textContent = t('Language', 'Язык');
      $('g-lbl-auto').textContent = t('Autorun', 'Автозапуск');
      $('g-embed-copy').textContent = t('Copy <iframe>', 'Скопировать <iframe>');
      $('g-e-close').textContent = t('Close', 'Закрыть');
      $('g-e-var').disabled = !item.hasB;
      $('g-e-var').value = 'a';
      $('g-e-lang').value = lang;
      $('g-e-theme').value = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      $('g-e-auto').checked = false;
      updateEmbed();
      $('g-embed-dlg').showModal();
      return;
    }
    const cp = e.target.closest('[data-copy-cmd]');
    if (cp) {
      try { await navigator.clipboard.writeText(cp.dataset.copyCmd); } catch {}
      const old = cp.textContent;
      cp.textContent = t('Copied', 'Скопировано');
      setTimeout(() => { cp.textContent = old; }, 1400);
    }
  });

  for (const id of ['g-e-theme', 'g-e-var', 'g-e-lang', 'g-e-auto']) $(id).addEventListener('change', updateEmbed);
  $('g-embed-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('g-e-code').value); $('g-e-msg').textContent = t('Copied.', 'Скопировано.'); }
    catch { $('g-e-code').select(); $('g-e-msg').textContent = t('Press Ctrl+C to copy.', 'Нажмите Ctrl+C.'); }
  });
  $('g-e-close').addEventListener('click', () => $('g-embed-dlg').close());
  render();
})();
</script>
</body>
</html>`;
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
  fs.mkdirSync(path.join(outDir, 'cases'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'cases', 'index.html'), casesGalleryPage(records));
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
  console.log(`Staged ${out} with index.html, cases gallery and ${slugs.length} case pages.`);
}

module.exports = { casePage, caseTags, casesGalleryPage, stageSite, GALLERY_METRICS };
