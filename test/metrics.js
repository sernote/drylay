'use strict';
// Run metrics have one definition in metrics/catalog.js: key, units, display scale, missing values, direction and the
// fold across seeds. The CLI and the page read it and add their own labels, decimals and locale. These checks pin the
// 20 metrics the CLI reports, in order and in both languages, and the TPOT pilot from the catalog to both clients.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');

const repo = path.join(__dirname, '..');
const cli = (lang, ...args) => execFileSync(process.execPath, ['cli.js', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });

// What the CLI reported before the catalog existed: key, display scale, decimals, which direction is better.
const REPORTED = [
  ['arr', 1, 0, null], ['okShare', 100, 2, 'high'], ['ttft50', 1, 3, 'low'], ['ttft95', 1, 3, 'low'], ['e2e50', 1, 2, 'low'], ['e2e95', 1, 2, 'low'],
  ['tpot50', 1, 2, 'low'], ['tpot95', 1, 2, 'low'], ['perHour', 1, 2, 'low'], ['perReq', 1, 6, 'low'], ['perYear', 1, 0, 'low'], ['perMTok', 1, 3, 'low'],
  ['util', 100, 1, null], ['peak', 100, 1, null], ['need', 1, 0, null], ['nLlm', 1, 0, null], ['hit', 100, 1, 'high'], ['tokPerSec', 1, 0, null],
  ['bOk', 1, 0, null], ['bFail', 1, 0, 'low'],
];
const KEYS = REPORTED.map(([k]) => k);
const LABELS = {
  en: ['Requests', 'Successful, %', 'TTFT p50, s', 'TTFT p95, s', 'End-to-end p50, s', 'End-to-end p95, s', 'TPOT p50, ms per token', 'TPOT p95, ms per token',
    '$ per hour', '$ per successful request', '$ per year', '$ per million output tokens', 'Paid-hour utilization, %', 'Peak one-minute pool load, %',
    'Nodes needed at target utilization', 'LLM nodes', 'Prompt served from cache, %', 'Output tokens per second', 'Batch requests completed', 'Batch requests missed deadline'],
  ru: ['Запросов', 'Успешных, %', 'TTFT p50, с', 'TTFT p95, с', 'Ответ p50, с', 'Ответ p95, с', 'TPOT p50, мс на токен', 'TPOT p95, мс на токен',
    '$ в час', '$ за успешный запрос', '$ в год', '$ за млн ток. ответа', 'Загрузка оплаченных часов, %', 'Пик пула за минуту, %',
    'Нужно нод при пороге', 'Нод LLM', 'Промпт из кэша, %', 'Токенов ответа в секунду', 'Пакетных выполнено', 'Пакетных не успели'],
};
const RUN = ['run', 'scenarios/gateway.json', '--seed', '1', '--seeds', '1', '--duration', '120', '--warmup', '0'];
let runJson;
const gatewayRun = () => (runJson ??= JSON.parse(cli('en', ...RUN, '--json')));
// Rows of a Markdown table that starts after the line `head`: first cell → the remaining cells.
const rows = (text, head) => {
  const lines = text.split('\n'), at = lines.indexOf(head);
  assert.notEqual(at, -1, `no table with ${head}`);
  const out = [];
  for (const line of lines.slice(at + 2)) { if (!line.startsWith('| ')) break; out.push(line.slice(2, -2).split(' | ')); }
  return out;
};

/* ---------- the CLI contract the extraction keeps ---------- */
for (const lang of ['en', 'ru']) {
  test(`schema (${lang}) lists the 20 metrics in order with their labels`, () => {
    const text = cli(lang, 'schema'), head = lang === 'ru' ? '| Ключ | Что это |' : '| Key | Description |';
    const metrics = rows(text, head).map(([key, desc]) => [key.slice(1, -1), desc.split(': ')[0]]);
    assert.deepEqual(metrics, KEYS.map((k, i) => [k, LABELS[lang][i]]));
  });

  test(`run (${lang}) shows each reported mean at its scale and decimals`, () => {
    const r = gatewayRun(), head = lang === 'ru' ? '| Метрика | Среднее | Мин | Макс |' : '| Metric | Mean | Min | Max |';
    const shown = rows(cli(lang, ...RUN), head);
    const want = REPORTED.filter(([k]) => r.mean[k] != null && !(/^b(Ok|Fail)$/.test(k) && !r.runs[0].bArr))
      .map(([k, scale, digits]) => { const v = (r.mean[k] * scale).toFixed(digits); return [LABELS[lang][KEYS.indexOf(k)], v, v, v]; });
    assert.ok(want.some(([label]) => /^TPOT p95/.test(label)), 'gateway reports TPOT');
    assert.deepEqual(shown, want);
  });
}

test('run --json keeps the 20 means in order and in stored units', () => {
  const r = gatewayRun();
  assert.deepEqual(Object.keys(r.mean), KEYS);
  assert.deepEqual(Object.keys(r.min), KEYS);
  assert.equal(r.mean.arr, 891);
  for (const k of ['okShare', 'util', 'peak', 'hit']) assert.ok(r.mean[k] > 0 && r.mean[k] <= 1, `${k} is a share: ${r.mean[k]}`);
  assert.ok(r.mean.tpot95 > 15 && r.mean.tpot95 < 45, `tpot95 is in ms per token: ${r.mean.tpot95}`);
});

test('SLO thresholds accept a percent or a share and print at the display scale', () => {
  const slo = (expr) => JSON.parse(cli('en', 'compare', 'scenarios/gateway.json', '--set-b', 'traffic=1', '--seed', '1', '--seeds', '1', '--duration', '60', '--warmup', '0', '--slo', expr, '--json')).slo.a;
  const percent = slo('okShare>=99.95%,tpot95<=1'), share = slo('okShare>=0.9995,tpot95<=1');
  assert.deepEqual(share, percent);
  assert.match(percent.find((x) => x.startsWith('TPOT')), /^TPOT p95, ms per token: \d+\.\d\d \(requires <= 1\.00\)$/);
  assert.equal(percent.length, 1, 'gateway meets okShare >= 99.95 % on seed 1');
  assert.deepEqual(slo('okShare>=100.5'), ['Successful, %: 100.00 (requires >= 100.50)']);
});

test('compare judges direction by the metric', () => {
  process.env.DRYLAY_LANG = 'en';
  const { compareMetric } = require('../cli.js');
  const side = (k, v) => ({ mean: { [k]: v }, runs: [{ s: { [k]: v } }] });
  const dir = (k, a, b) => compareMetric(k, side(k, a), side(k, b), 1).direction;
  assert.deepEqual([dir('tpot95', 25, 20), dir('tpot95', 20, 25), dir('okShare', 0.9, 0.99), dir('util', 0.5, 0.9), dir('bFail', 4, 2)], ['better', 'worse', 'better', '', 'better']);
  assert.equal(compareMetric('tpot95', side('tpot95', null), side('tpot95', 25), 1).verdict, 'no data');
});

/* ---------- the shared catalog ---------- */
test('the catalog holds the reported metrics in order with their scale and direction', () => {
  const { METRICS, getMetric } = require('../metrics/catalog.js');
  assert.deepEqual(METRICS.map((m) => m.key), KEYS);
  assert.deepEqual(REPORTED.map(([k]) => [k, getMetric(k).displayScale, getMetric(k).better]), REPORTED.map(([k, scale, , better]) => [k, scale, better]));
  assert.ok(METRICS.every((m) => m.slo === true), 'every reported metric is accepted in --slo, as before');
  assert.equal(getMetric('nope'), undefined);
  assert.throws(() => { METRICS[0].displayScale = 2; }, TypeError, 'definitions are read-only');
});

test('TPOT is stored and shown in ms per token, lower is better, and may be missing', () => {
  const { getMetric } = require('../metrics/catalog.js');
  assert.deepEqual(getMetric('tpot95'), { key: 'tpot95', unit: 'ms/token', displayUnit: 'ms/token', displayScale: 1, nullable: true, better: 'low', slo: true });
  assert.equal(getMetric('okShare').unit, 'share');
  assert.equal(getMetric('okShare').displayUnit, '%');
  assert.equal(getMetric('arr').nullable, false);
});

test('summarizeMetric folds the finite values of the seeds: zero is a value, null is missing', () => {
  const { summarizeMetric } = require('../metrics/catalog.js');
  assert.deepEqual(summarizeMetric('tpot95', [null, 0, 25]), { mean: 12.5, min: 0, max: 25 });
  assert.deepEqual(summarizeMetric('tpot95', [null]), { mean: null, min: null, max: null });
  assert.deepEqual(summarizeMetric('tpot95', []), { mean: null, min: null, max: null });
  assert.deepEqual(summarizeMetric('ttft95', [undefined, NaN, Infinity, 0.3, 0.1]), { mean: 0.2, min: 0.1, max: 0.3 });
  assert.throws(() => summarizeMetric('nope', [1]), /Unknown metric nope/);
});

test('toDisplay and fromDisplay convert between stored and shown units', () => {
  const { toDisplay, fromDisplay } = require('../metrics/catalog.js');
  assert.equal(toDisplay('okShare', 0.995), 99.5);
  assert.equal(fromDisplay('okShare', 99.5), 0.995);
  assert.equal(toDisplay('tpot95', 25), 25);
  assert.equal(toDisplay('tpot95', 0), 0);
  assert.equal(toDisplay('tpot95', null), null);
  assert.equal(toDisplay('tpot95', NaN), null);
  assert.throws(() => toDisplay('nope', 1), /Unknown metric nope/);
});

// Text, booleans and boxed numbers are parsed by the client that reads them; the catalog does not coerce them.
test('the catalog takes only finite numbers: other values are missing, not coerced', () => {
  const { summarizeMetric, toDisplay, fromDisplay } = require('../metrics/catalog.js');
  assert.deepEqual(summarizeMetric('tpot95', [false, '25', 0, 25]), { mean: 12.5, min: 0, max: 25 });
  assert.deepEqual(summarizeMetric('okShare', [true, '', ' ', '0.5', [], [1], new Number(1)]), { mean: null, min: null, max: null });
  for (const v of [false, true, '', '0.5', [2], new Number(2), Infinity, -Infinity, NaN, undefined, null]) {
    assert.equal(toDisplay('okShare', v), null, `toDisplay ${String(v)}`);
    assert.equal(fromDisplay('okShare', v), null, `fromDisplay ${String(v)}`);
  }
  assert.equal(toDisplay('tpot95', false), null);
  assert.equal(fromDisplay('tpot95', 0), 0);
});

// --slo keeps the v0.1 reading of every spelling its pattern accepts: a dotted bound that is not a number is a condition
// no value meets, printed with a dash, and a decimal bound too large for a double is Infinity. Both exit 0. The strict
// finite check belongs to the catalog, not to this human CLI adapter.
test('--slo reads a non-numeric or overflowing bound as v0.1 did: unmet with a dash, or Infinity; exit 0', () => {
  const run = (expr, ...more) => spawnSync(process.execPath, ['cli.js', 'compare', 'scenarios/gateway.json', '--set-b', 'traffic=1', '--seeds', '1', '--duration', '10', '--warmup', '0', '--slo', expr, ...more], { cwd: repo, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } });
  const nines = '9'.repeat(315);
  for (const [expr, op] of [['okShare<=..', '<='], ['okShare>=1.2.3', '>=']]) {
    const r = run(expr, '--json');
    assert.equal(r.status, 0, `${expr}: ${r.stderr}`);
    assert.equal(r.stderr, '', expr);
    const { slo } = JSON.parse(r.stdout);
    for (const side of [slo.a, slo.b]) assert.match(side.join('|'), new RegExp(`^Successful, %: \\d+\\.\\d\\d \\(requires ${op} —\\)$`), expr);
  }
  for (const expr of [`okShare<=${nines}`, `ttft95<=${nines}`]) {
    const r = run(expr, '--json');
    assert.equal(r.status, 0, `${expr}: ${r.stderr}`);
    assert.equal(r.stderr, '', expr);
    assert.deepEqual(JSON.parse(r.stdout).slo, { a: [], b: [] }, expr);
  }
  const text = run('okShare<=..');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^SLO for A: failed — Successful, %: \d+\.\d\d \(requires <= —\)\.$/m);
  assert.match(run(`okShare<=${nines}`).stdout, /^SLO for A: met\.$/m);
  for (const expr of ['nope<=1', 'okShare<=abc', 'okShare=>1']) {
    const r = run(expr);
    assert.equal(r.status, 2, expr);
    assert.match(r.stderr, /Invalid condition/, expr);
  }
});

/* ---------- the TPOT pilot reaches both clients through the catalog ---------- */
test('the CLI and the page load their metric definitions from metrics/catalog.js', () => {
  const { bundle } = require('../build.js');
  const page = bundle('ui/ui.js', repo);
  assert.match(page, /^"ui\/results\.js": \[\{[^\n]*"\.\.\/metrics\/catalog\.js":"metrics\/catalog\.js"/m, 'the page requires the catalog');
  const loaded = execFileSync(process.execPath, ['-e', "require('./cli.js'); console.log(Object.keys(require.cache).map((f) => require('path').relative(process.cwd(), f)).join('\\n'))"], { cwd: repo, encoding: 'utf8' });
  assert.ok(loaded.split('\n').includes(path.join('metrics', 'catalog.js')), 'the CLI requires the catalog');
  assert.ok(require('../package.json').files.includes('metrics/'), 'the packed CLI carries the catalog');
});

/* ---------- sweep judges every seed, compare the means ---------- */
test('sweep says its condition holds on every seed and names the first failing seed; compare says it judges the means', () => {
  const args = ['scenarios/gateway.json', '--vary', 'traffic=1', '--slo', 'ttft95<=1.05'];
  const en = cli('en', 'sweep', ...args, '--metrics', 'ttft95');
  assert.match(en, /^Conditions are checked on every seed\.$/m);
  assert.match(en, /^- traffic=1 — Seed 9: TTFT p95, s: 1\.\d+ \(requires <= 1\.050\)$/m, en);
  assert.match(JSON.parse(cli('en', 'sweep', ...args, '--json')).rows[0].violations[0], /^Seed 9: TTFT p95, s: /);
  assert.match(cli('ru', 'sweep', ...args), /^Условие проверяется на каждом seed\.$/m);
  const compare = cli('en', 'compare', 'scenarios/gateway.json', '--set-b', 'traffic=1', '--slo', 'ttft95<=1.05');
  assert.match(compare, /^SLO conditions compare the seed means\.\nSLO for A: met\.$/m, compare);
  assert.match(cli('ru', 'compare', 'scenarios/gateway.json', '--set-b', 'traffic=1', '--slo', 'ttft95<=1.05'), /^Условия SLO в compare проверяются по средним по seed\.$/m);
});

/* ---------- a saturated pool with oversized requests shows both sizing notes ---------- */
test('run prints the lower-bound node note and the KV note when queue_full and kv_oom happen together', () => {
  const out = cli('en', 'run', 'scenarios/gateway.json', '--set', '@llm.cacheK=3.4', '--set', '@source.rps=40', '--duration', '60', '--seeds', '1');
  assert.match(out, /queue full — \d+/, out);
  assert.match(out, /KV cache full — \d+/, out);
  assert.match(out, /Nodes needed is a lower bound\./, out);
  assert.match(out, /increase cacheK or shorten prompts\./, out);
});

/* ---------- lower spend that drops requests is not a saving ---------- */
test('compare does not call lower spend a saving when B loses requests', () => {
  const args = ['compare', 'scenarios/gateway.json', '--set-b', '@llm.costHour=3', '--set-b', '@llm.maxSeqs=4', '--duration', '120', '--seeds', '1'];
  const en = cli('en', ...args);
  assert.doesNotMatch(en, /savings of/, en);
  assert.match(en, /^Hourly spend is \$\d+\/year lower at this load, but the success rate dropped from \d+\.\d+ % to \d+\.\d+ % \(not a valid saving\)\.$/m, en);
  const ru = cli('ru', ...args);
  assert.match(ru, /^Почасовой расход ниже на \$\d+ в год при такой нагрузке, но доля успешных упала с \d+[.,]\d+ % до \d+[.,]\d+ %: это не экономия\.$/m, ru);
  // The same lower spend without lost requests stays a saving.
  assert.match(cli('en', 'compare', 'scenarios/gateway.json', '--set-b', '@llm.costHour=3', '--duration', '120', '--seeds', '1'), /savings of \$/);
});

/* ---------- the platform starter opens with headroom ---------- */
test('the platform starter peaks under the 75 % target and needs the two nodes it has; losing LLM-1 hurts latency and spend', () => {
  const T = require('../types.js');
  const fs = require('node:fs'), os = require('node:os');
  const file = path.join(os.tmpdir(), `drylay-platform-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify(T.template('platform', 'h')));
  try {
    assert.equal(T.template('platform', 'h').nodes[0].p.rps, 4);
    const base = JSON.parse(cli('en', 'run', file, '--json')), kill = JSON.parse(cli('en', 'run', file, '--event', '0:kill:LLM-1', '--json'));
    assert.ok(base.mean.peak <= 0.75, `peak ${base.mean.peak}`);
    assert.equal(base.mean.need, 2);
    assert.equal(base.needAtLeast, false);
    assert.ok(kill.mean.ttft95 > base.mean.ttft95 * 1.5, `TTFT p95 ${base.mean.ttft95} → ${kill.mean.ttft95}`);
    assert.ok(kill.mean.perHour > base.mean.perHour * 1.2, `spend ${base.mean.perHour} → ${kill.mean.perHour}`);
  } finally { fs.rmSync(file, { force: true }); }
});
