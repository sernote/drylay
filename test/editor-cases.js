#!/usr/bin/env node
'use strict';
// The bundled cases as the editor opens them: node test/editor-cases.js
// The build reads every case directory once and embeds its scenario, trace files, variants and copy in the page. A case
// opened in the editor must be the case the CLI runs: same graph, same events, same numbers for every variant.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const i18n = require('../i18n.js');
const { inspectDocument, userInputErrors } = require('../scenario/document.js');
const { registry } = require('../nodes/index.js');
const { runSeeds, parseDuration } = require('../experiments/run.js');
const { readCases, caseJSON } = require('../ui/case-pack.js');
const { createCaseCatalog } = require('../ui/cases.js');

const root = path.join(__dirname, '..');
let n = 0;
const ok = (name, f) => { f(); n++; console.log('ok  ' + name); };
const slugs = fs.readdirSync(path.join(root, 'cases')).filter((d) => fs.existsSync(path.join(root, 'cases', d, 'case.json'))).sort();
const records = readCases(root);
const catalog = createCaseCatalog(records);
const caseFile = (slug) => JSON.parse(fs.readFileSync(path.join(root, 'cases', slug, 'case.json'), 'utf8'));

ok('every bundled case directory is in the catalog, in directory order', () => {
  assert.equal(slugs.length, 12);
  assert.deepEqual(records.map((r) => r.slug), slugs);
  assert.deepEqual(catalog.list().map((c) => c.slug), slugs);
});

ok('the catalog speaks the language of the page: titles, questions, answers and variant labels from case.json', () => {
  for (const lang of ['en', 'ru']) {
    i18n.set(lang);
    for (const slug of slugs) {
      const c = caseFile(slug), t = (s) => (lang === 'ru' ? c.translations.ru[s] : s);
      const copy = catalog.copy(slug);
      assert.equal(copy.title, t(c.title), `${slug} title in ${lang}`);
      assert.equal(copy.question, t(c.question));
      assert.equal(copy.answer, t(c.answer));
      for (const id of Object.keys(c.variants)) assert.equal(copy.variants[id], t(c.variants[id].label), `${slug} variant ${id} in ${lang}`);
      assert.equal(catalog.list().find((x) => x.slug === slug).title, copy.title);
    }
  }
  i18n.set('en');
});

ok('an unknown case or variant opens nothing', () => {
  assert.equal(catalog.document('no-such-case'), null);
  assert.equal(catalog.document('timestamp-in-prompt', 'c'), null);
  assert.equal(catalog.document('__proto__'), null);
  assert.equal(catalog.document('constructor', 'a'), null);
  assert.equal(catalog.copy('no-such-case'), null);
  assert.equal(catalog.document('inferencex-glm5-decode', 'b'), null, 'a case without variant B');
});

ok('trace files are embedded as request rows the browser can replay', () => {
  for (const slug of ['replica-prefix-cache', 'inferencex-glm5-decode']) {
    const doc = catalog.document(slug);
    const sources = doc.nodes.filter((x) => x.type === 'source');
    assert.ok(sources.every((x) => Array.isArray(x.trace) && x.trace.length > 0), `${slug}: rows, not a file path`);
    const { diagnostics } = inspectDocument(doc, registry);
    assert.deepEqual(userInputErrors(diagnostics), []);
  }
  const rows = catalog.document('replica-prefix-cache').nodes[0].trace;
  assert.deepEqual(rows.map((r) => r.t), [0, 6, 12]);
});

ok('each document is a fresh copy: editing one does not change the next', () => {
  const one = catalog.document('timestamp-in-prompt');
  one.nodes[0].name = 'changed'; one.nodes[0].p.rps = 999;
  const two = catalog.document('timestamp-in-prompt');
  assert.equal(two.nodes[0].name, 'Product teams');
  assert.equal(two.nodes[0].p.rps, 5.5);
});

ok('a variant event names its node by ID, so renaming the node in the editor keeps the event', () => {
  const doc = catalog.document('timestamp-in-prompt', 'b');
  assert.deepEqual(doc.events, [{ t: 0, do: 'bust', node: 'n1' }]);
  assert.equal(catalog.document('timestamp-in-prompt', 'a').events, undefined);
});

ok('the data block of the page is one JSON value that cannot end the block or match a placeholder of the shell', () => {
  const text = caseJSON(root);
  assert.equal(/[<]|\/\*/.test(text), false, 'no < and no /*');
  assert.equal(caseJSON(root), text, 'byte for byte the same between builds');
  assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(records)));
  const { generate } = require('../build.js');
  const page = Object.entries(generate(root)).find(([name]) => name.endsWith('.html'))[1];
  assert.ok(page.includes(`<script type="application/json" id="case-data">${text}</script>`), 'the page carries the block');
});

// A contributor's case may leave out what case run defaults: variants (one variant A without overrides, labeled A),
// run (600 s after 60 s warmup, five seeds from seed 7), answer and the scenario file name. The editor reads the same.
const os = require('node:os');
const { template, exportScenario } = require('../types.js');
function contributorCase(caseFile, scenarioName = 'scenario.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-case-')), at = path.join(dir, 'cases', 'minimal');
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, 'case.json'), JSON.stringify(caseFile));
  fs.writeFileSync(path.join(at, scenarioName), JSON.stringify(exportScenario(template('gateway', 'h'))));
  return { root: dir, at, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
ok('the bundled demo cannot silently fall back to another SLO in the editor', () => {
  const tmp = contributorCase({ title: 'API', question: 'Cost?', variants: { a: {}, b: {} } });
  try {
    fs.renameSync(tmp.at, path.join(tmp.root, 'cases', 'gpu-burst-to-api'));
    assert.throws(() => readCases(tmp.root), /case\.json.*reviewSlo/);
  } finally { tmp.done(); }
});
ok('review targets are opt-in, validated and separate from a claim describing a failure', () => {
  const base = { title: 'Cache miss', question: 'Will the prefix survive?', variants: { a: {}, b: {} },
    claims: [{ on: 'b', metric: 'hit', max: 0.02 }] };
  const tmp = contributorCase(base);
  try {
    const load = () => createCaseCatalog(readCases(tmp.root)).copy('minimal');
    assert.equal(load().reviewSlo, undefined);
    const write = (reviewSlo) => fs.writeFileSync(path.join(tmp.at, 'case.json'), JSON.stringify({ ...base, reviewSlo }));
    write('hit>=70,okShare>=99');
    assert.equal(load().reviewSlo, 'hit>=70,okShare>=99');
    assert.equal(load().claims[0].max, 0.02);
    write('source:n1.okShare>=99');
    assert.equal(load().reviewSlo, 'source:n1.okShare>=99');
    write('source:absent.okShare>=99');
    assert.throws(load, /case\.json.*reviewSlo.*unknown_source/);
    write('invalid>=1');
    assert.throws(load, /case\.json.*reviewSlo/);
  } finally { tmp.done(); }
});
ok('a case without variants, run, answer or scenario name opens as case run reads it: one variant A', () => {
  const tmp = contributorCase({ title: 'Minimal', question: 'Does a case need variants?' });
  try {
    const [record] = readCases(tmp.root), local = createCaseCatalog([record]);
    assert.deepEqual(local.copy('minimal').variants, { a: 'A' });
    assert.deepEqual(local.copy('minimal').run, { duration: 600, warmup: 60, seeds: 5 });
    assert.equal(local.copy('minimal').answer, '');
    assert.equal(local.document('minimal', 'b'), null);
    const out = JSON.parse(execFileSync(process.execPath, [path.join(root, 'cli.js'), 'case', 'run', tmp.at, '--format', 'agent-v1'], { cwd: root, encoding: 'utf8' }));
    assert.deepEqual(out.result.variants.b, null, 'case run reports no variant B');
    assert.equal(out.result.variants.a.label, 'A');
    const r = runSeeds(inspectDocument(local.document('minimal'), registry).graph, { duration: null, warmup: null, seed: 7, seeds: 5 });
    for (const [k, m] of Object.entries(out.result.variants.a.metrics)) assert.deepEqual(r.mean[k], m.mean, k);
  } finally { tmp.done(); }
});
ok('an empty variant list, a variant without a label and a named scenario file keep the CLI defaults', () => {
  const tmp = contributorCase({ title: 'T', question: 'Q', scenario: 'base.json', variants: { b: { set: ['@llm.costHour=3'] } }, run: { duration: '30', seeds: 2 } }, 'base.json');
  try {
    const local = createCaseCatalog(readCases(tmp.root));
    assert.deepEqual(local.copy('minimal').variants, { a: 'A', b: 'B' });
    assert.deepEqual(local.copy('minimal').run, { duration: 30, warmup: 60, seeds: 2 });
    assert.ok(local.document('minimal', 'b').nodes.filter((x) => x.type === 'llm').every((x) => x.p.costHour === 3));
  } finally { tmp.done(); }
});
ok('a duration case run refuses stops the build too', () => {
  const tmp = contributorCase({ title: 'T', question: 'Q', run: { duration: 'ten minutes' } });
  try { assert.throws(() => readCases(tmp.root), /duration/); } finally { tmp.done(); }
});

// The CLI is the reference: case run --format agent-v1 reports the mean of each metric over the case's seeds.
for (const slug of slugs) {
  ok(`${slug}: every variant opened in the editor gives the numbers of case run`, () => {
    const out = JSON.parse(execFileSync(process.execPath, [path.join(root, 'cli.js'), 'case', 'run', slug, '--format', 'agent-v1'], { cwd: root, encoding: 'utf8' }));
    const c = caseFile(slug), run = c.run || {};
    for (const id of Object.keys(c.variants)) {
      const doc = catalog.document(slug, id), { graph } = inspectDocument(doc, registry);
      const r = runSeeds(graph, {
        duration: parseDuration(run.duration), warmup: run.warmup != null ? parseDuration(run.warmup) : null,
        seed: run.seed != null ? +run.seed : 7, seeds: run.seeds != null ? +run.seeds : 5,
      });
      const want = out.result.variants[id].metrics;
      for (const [k, m] of Object.entries(want)) assert.deepEqual(r.mean[k], m.mean, `${slug} ${id} ${k}`);
      assert.equal(graph.basis, JSON.parse(fs.readFileSync(path.join(root, 'cases', slug, 'scenario.json'), 'utf8')).basis, `${slug}: the evidence level of the scenario`);
    }
  });
}

ok('a case scenario’s evidence note speaks the language of the page; any other note stays as written', () => {
  const slug = 'inferencex-glm5-decode', c = caseFile(slug);
  const note = JSON.parse(fs.readFileSync(path.join(root, 'cases', slug, 'scenario.json'), 'utf8')).basisNote;
  i18n.set('ru');
  assert.equal(catalog.basisNote(slug, note), c.translations.ru[note]);
  assert.equal(catalog.basisNote(slug, 'measured elsewhere'), 'measured elsewhere');
  assert.equal(catalog.basisNote(slug, undefined), undefined);
  i18n.set('en');
  assert.equal(catalog.basisNote(slug, note), note);
});

function checkReviewGoals(html, hostname) {
  const source = /<!-- Yandex\.Metrika counter -->\s*<script[^>]*>([\s\S]*?)<\/script>/.exec(html)[1];
  const calls = [], events = new EventTarget(), script = { parentNode: { insertBefore() {} } };
  const host = Object.assign(events, {
    document: { scripts: [], referrer: '', createElement: () => ({}), getElementsByTagName: () => [script], addEventListener() {} },
    location: new URL('https://' + hostname + '/#s=private'), URLSearchParams,
    ym: (_id, method, ...args) => { if (method === 'reachGoal') calls.push(args); },
  });
  vm.runInNewContext(source, { ...host, window: host });
  const send = (name, detail) => events.dispatchEvent(Object.assign(new Event('drylay:review-' + name), { detail }));
  send('open', { name: 'private' });
  send('complete', { preset: 'demo', verdict: 'fail', user: 'private' });
  send('complete', { preset: 'empty', verdict: 'missing' });
  for (const kind of ['markdown', 'plan', 'link']) send('share', { kind, url: 'private' });
  send('share', { kind: 'cli' });
  send('share', { kind: ['link'] });
  send('complete', { preset: 'private', verdict: 'pass' });
  send('complete', { preset: 'demo', verdict: 'private' });
  send('complete', null);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), hostname !== 'drylay.tech' ? [] : [
    ['review_open'], ['review_complete', { verdict: 'fail', preset: 'demo' }],
    ['review_complete', { verdict: 'missing', preset: 'empty' }],
    ['review_share', { kind: 'markdown' }], ['review_share', { kind: 'plan' }], ['review_share', { kind: 'link' }],
  ]);
}
ok('packed cases carry golden numbers, translated claims and stageSite writes static OG pages', () => {
  const { casePage, stageSite, GALLERY_METRICS } = require('../scripts/stage-site.js');
  for (const slug of slugs) {
    const c = caseFile(slug);
    for (const cl of c.claims || []) {
      assert.ok(GALLERY_METRICS[cl.metric], `${slug}: claim metric "${cl.metric}" is in GALLERY_METRICS`);
    }
  }
  for (const lang of ['en', 'ru']) {
    i18n.set(lang);
    const copy = catalog.copy('timestamp-in-prompt');
    assert.ok(copy.golden && copy.golden.a && copy.golden.b, 'golden A and B are packed');
    assert.ok(Array.isArray(copy.claims) && copy.claims.length > 0, 'claims are packed');
    if (lang === 'ru') assert.match(copy.claims[0].text, /[А-Яа-яЁё]/, 'claims are translated');
  }
  i18n.set('en');
  // Regression: $ patterns ($<, $&, $`, $$) in case copy must never trigger String.replace injection.
  const baseHtml = fs.readFileSync(path.join(root, 'drylay.html'), 'utf8');
  const injected = casePage(baseHtml, {
    slug: 'dollar-test',
    copy: {
      en: { title: 'Under $<0.01 & $` cost', question: "What's $& worth?", answer: 'About $$1.' },
      ru: { title: 'Дешевле $<0.01', question: 'Q', answer: 'A' },
    },
  });
  assert.match(injected, /<title data-ru="Дешевле \$&lt;0\.01 — Drylay">Under \$&lt;0\.01 &amp; \$` cost — Drylay<\/title>/);
  assert.match(injected, /<link rel="canonical" href="https:\/\/drylay\.tech\/cases\/dollar-test\/">/);
  assert.equal(baseHtml.includes('mc.yandex.ru'), false, 'offline drylay.html has no Metrika loader');
  assert.equal(baseHtml.includes('114981788'), false, 'offline drylay.html has no Metrika counter ID');
  assert.doesNotMatch(baseHtml, /reachGoal|ym-hide-content|review_(?:open|complete|share)/);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-site-'));
  try {
    const staged = stageSite(root, out);
    assert.equal(staged.length, 12);
    const indexHtml = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    const galleryHtml = fs.readFileSync(path.join(out, 'cases', 'index.html'), 'utf8');
    const html = fs.readFileSync(path.join(out, 'cases', 'timestamp-in-prompt', 'index.html'), 'utf8');
    for (const [label, doc] of [['index.html', indexHtml], ['cases/index.html', galleryHtml], ['case page', html]]) {
      assert.ok(doc.includes('114981788'), `${label} carries Metrika counter ID`);
      assert.ok(doc.includes("location.hostname !== 'drylay.tech'"), `${label} guards Metrika by drylay.tech hostname`);
      assert.ok(doc.includes('location.origin + location.pathname + location.search'), `${label} strips #s= hash from Metrika url`);
      assert.ok(doc.includes('reachGoal'), `${label} wires anonymous Metrika goals`);
    }
    for (const doc of [indexHtml, html]) {
      checkReviewGoals(doc, 'drylay.tech');
      checkReviewGoals(doc, 'localhost');
      assert.match(doc, /<dialog id="dlg-review"[^>]*class="ym-hide-content"/);
    }
    for (const slug of slugs) assert.ok(galleryHtml.includes(slug), `cases gallery lists ${slug}`);
    assert.ok(galleryHtml.includes('TPOT p50'), 'cases gallery renders TPOT p50 for inferencex-glm5-decode');
    assert.ok(galleryHtml.includes('id="g-filters"') && galleryHtml.includes('id="g-embed-dlg"'), 'cases gallery has category filters and embed dialog');
    assert.match(html, /<meta property="og:title" content="A timestamp at the start of a prompt — Drylay">/);
    assert.match(html, /<meta property="og:url" content="https:\/\/drylay\.tech\/cases\/timestamp-in-prompt\/">/);
    assert.match(html, /<meta name="drylay-case" content="timestamp-in-prompt">/);
    assert.match(html, /<link rel="canonical" href="https:\/\/drylay\.tech\/cases\/timestamp-in-prompt\/">/);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

console.log(`\n${n} checks passed`);
