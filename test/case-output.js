'use strict';
// The numbers a person reads in case run and compare: each printed change agrees with the printed values, a change
// never reads as -0.0 %, a small value is not printed as zero, and claims about shares are printed in % or percentage
// points rather than as raw fractions. The bundled cases run in the same deterministic windows as case check.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { fixed, pair, change, short } = require('../cli/format.js');

const repo = path.join(__dirname, '..');
function cli(lang, ...args) {
  const r = spawnSync(process.execPath, ['cli.js', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
// Rows of the Markdown table whose header starts with `| first |`: first cell → the remaining cells.
function rows(text, first) {
  const lines = text.split('\n'), at = lines.findIndex((l) => l.startsWith(`| ${first} |`));
  assert.notEqual(at, -1, `no table with ${first}`);
  const out = [];
  for (const line of lines.slice(at + 2)) { if (!line.startsWith('| ')) break; out.push(line.slice(2, -2).split(' | ')); }
  return out;
}
const value = (cell) => Number(cell.replace(/^≥ /, ''));

test('fixed keeps a small nonzero value visible and never prints negative zero', () => {
  assert.equal(fixed(59.54, 1), '59.5');
  assert.equal(fixed(0, 2), '0.00');
  assert.equal(fixed(-0, 1), '0.0');
  assert.equal(fixed(0.0029684, 1), '0.0030');
  assert.equal(fixed(-0.000012, 1), '-0.000012');
  assert.equal(fixed(3, 0), '3');
});

test('pair adds decimals until the change between the printed values agrees with the change of the means', () => {
  assert.deepEqual(pair(3, 3.8, 0), ['3.0', '3.8']);
  assert.deepEqual(pair(59.54, 66.98, 1), ['59.5', '67.0']);
  assert.deepEqual(pair(0.14, 0.11, 1), ['0.14', '0.11']);
  assert.deepEqual(pair(69.86, 0.0029684, 1), ['69.9', '0.0030']);
  assert.deepEqual(pair(2, 4, 0), ['2', '4']);
  assert.deepEqual(pair(0, 0, 0), ['0', '0']);
});

test('change prints a relative change with one decimal and no negative zero', () => {
  assert.equal(change(null), '—');
  assert.equal(change(0), '0.0 %');
  assert.equal(change(-3e-15), '0.0 %', 'floating-point noise is no change');
  assert.equal(change(0.2667), '+26.7 %');
  assert.equal(change(-0.5), '-50.0 %');
});

test('change keeps a small change visible with one significant digit instead of rounding it to zero', () => {
  assert.equal(change(0.0004), '+0.04 %');
  assert.equal(change(-1.02e-7), '-0.00001 %');
  assert.equal(change(-0.00049), '-0.05 %');
});

test('change prints -100.0 % only when B is exactly zero and shows how close a nonzero B comes', () => {
  assert.equal(change(-1), '-100.0 %');
  assert.equal(change(0 / 0.698 - 1), '-100.0 %');
  assert.equal(change(0.0000296843 / 0.6985556 - 1), '-99.996 %');
  assert.equal(change(-0.9996), '-99.96 %');
  assert.equal(change(-0.9994), '-99.9 %');
  assert.equal(change(-1 + 1e-7), '-99.99999 %');
});

test('short trims trailing zeros and keeps a small value', () => {
  assert.equal(short(9.731, 2), '9.73');
  assert.equal(short(5, 2), '5');
  assert.equal(short(0.0029684, 2), '0.003');
  assert.equal(short(-1, 4), '-1');
});

const cases = fs.readdirSync(path.join(repo, 'cases')).filter((d) => fs.existsSync(path.join(repo, 'cases', d, 'case.json'))).sort();
const output = new Map();
const caseRun = (slug, lang = 'en') => {
  const key = slug + lang;
  if (!output.has(key)) output.set(key, cli(lang, 'case', 'run', slug));
  return output.get(key);
};

test('every bundled case prints changes that agree with its printed values', () => {
  assert.equal(cases.length, 11);
  for (const slug of cases) {
    const text = caseRun(slug);
    assert.doesNotMatch(text, /-0\.0 %|<0\.1 %/, slug);
    if (!text.includes('| Metric | A: ')) continue;
    for (const [label, a, b, shown] of rows(text, 'Metric')) {
      if (!/^[+-]?\d/.test(shown)) continue;
      const A = value(a), B = value(b), printed = Number(shown.replace(/ %$/, ''));
      if (!A) continue;
      const fromValues = (B / A - 1) * 100;
      assert.ok(Math.abs(fromValues - printed) <= 0.6 + 0.01 * Math.abs(printed), `${slug}, ${label}: ${a} → ${b} is ${fromValues.toFixed(1)} %, printed ${shown}`);
    }
  }
});

test('the headline case prints the node count, the small cache share and its claims in % and percentage points', () => {
  const text = caseRun('timestamp-in-prompt'), table = new Map(rows(text, 'Metric').map(([label, ...rest]) => [label, rest]));
  assert.deepEqual(table.get('Nodes needed at target utilization'), ['3', '≥ 4', '+33.3 %']);
  assert.deepEqual(table.get('Prompt served from cache, %'), ['69.8', '0.0', '-100.0 %']);
  assert.deepEqual(table.get('Successful, %'), ['99.99', '99.61', '-0.4 %']);
  assert.deepEqual(table.get('$ per hour'), ['15.00', '15.00', '0.0 %']);
  assert.match(text, /^- pass: At most 0\.01 % of prompt tokens come from cache \(B = 0 %, requires ≤ 0\.01 %\)$/m);
  assert.match(text, /^- pass: Peak pool load rises by at least 5 percentage points \(B − A = 43\.52 pp, requires ≥ 5 pp\)$/m);
  assert.match(text, /^- pass: Requests still succeed, so error rates do not reveal the problem \(B = 99\.61 %, requires ≥ 99 %\)$/m);
  assert.match(text, /^- pass: TTFT p95 is at least three times worse \(B\/A = 9\.1904, requires ≥ 3\)$/m);
  assert.match(text, /relative change of the means over seeds/);
});

test('the Russian report writes percentage points as п. п.', () => {
  const text = caseRun('timestamp-in-prompt', 'ru');
  assert.match(text, /\(B − A = 43\.52 п\. п\., нужно ≥ 5 п\. п\.\)/);
  assert.doesNotMatch(text, /-0\.0 %/);
});

test('the headline cache claim checks at most 0.01 % of prompt tokens, below which the recorded share stays', () => {
  const c = JSON.parse(fs.readFileSync(path.join(repo, 'cases', 'timestamp-in-prompt', 'case.json'), 'utf8'));
  const hit = c.claims.find((q) => q.metric === 'hit' && q.on === 'b');
  assert.equal(hit.max, 0.0001);
  assert.ok(c.golden.b.hit < hit.max, 'the recorded baseline stays strictly below the threshold');
});

test('the headline answer reports the measured peaks and the sizing target they cross, in both languages', () => {
  const dir = path.join(repo, 'cases', 'timestamp-in-prompt');
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8'));
  const thr = JSON.parse(fs.readFileSync(path.join(dir, c.scenario), 'utf8')).cfg.thr;
  const peak = rows(caseRun('timestamp-in-prompt'), 'Metric').find(([label]) => label === 'Peak one-minute pool load, %').slice(1, 3).map(Number);
  assert.ok(peak[0] < thr && peak[1] > thr, `peak ${peak.join(' → ')} % crosses the ${thr} % sizing target`);
  const [a, b] = peak.map(Math.round), ru = c.translations.ru[c.answer];
  assert.ok(ru, 'the Russian answer is keyed by the English answer');
  assert.ok(c.answer.endsWith(`from about ${a}% to ${b}%, past the ${thr}% sizing target.`), c.answer);
  assert.ok(ru.endsWith(`примерно с ${a} до ${b} %, выше порога закупки в ${thr} %.`), ru);
  assert.ok(caseRun('timestamp-in-prompt').includes(`Author’s answer: ${c.answer}\n`));
  assert.ok(caseRun('timestamp-in-prompt', 'ru').includes(`Ответ автора: ${ru}\n`));
});

test('case run shows each claimed metric in its table: stream-speed-limit prints TPOT p95', () => {
  const tpot = rows(cli('en', 'case', 'run', 'stream-speed-limit'), 'Metric').find((r) => r[0] === 'TPOT p95, ms per token');
  assert.ok(tpot, 'a TPOT p95 row');
  assert.deepEqual([value(tpot[1]), value(tpot[2]), tpot[3]], [29.89, 36.58, '+22.4 %']);
});

test('compare prints the same changes as case run', () => {
  const text = cli('en', 'compare', 'scenarios/gateway.json', '--set-b', 'traffic=1.3', '--seed', '1', '--seeds', '5', '--duration', '300');
  assert.doesNotMatch(text, /-0\.0 %/);
  for (const [label, a, b, shown] of rows(text, 'Metric')) {
    if (!/^[+-]?\d/.test(shown)) continue;
    const A = value(a), B = value(b), printed = Number(shown.replace(/ %$/, ''));
    if (A) assert.ok(Math.abs((B / A - 1) * 100 - printed) <= 0.6 + 0.01 * Math.abs(printed), `${label}: ${a} → ${b}, printed ${shown}`);
  }
  assert.match(text, /relative change of the means over seeds/);
});

test('case run --json keeps each claim requirement in stored units, as before the printed form changed', () => {
  const r = JSON.parse(cli('en', 'case', 'run', 'timestamp-in-prompt', '--json'));
  assert.deepEqual(r.claims.map((q) => q.need), ['≤ 0.0001', '≥ 3', '≥ 0.05', '≥ 0.999 and ≤ 1.001', '≥ 0.99']);
});

test('case run keeps a claimed metric that only variant B has in its table', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'drylay-case-b-'));
  fs.copyFileSync(path.join(repo, 'scenarios', 'gateway.json'), path.join(dir, 'scenario.json'));
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify({ title: 'T', question: 'Q', run: { duration: '30', warmup: '0', seeds: 1 },
    variants: { a: { label: 'idle', set: ['@source.rps=0'] }, b: { label: 'busy', set: [] } }, claims: [{ metric: 'tpot50', on: 'b', min: 0 }] }));
  const row = rows(cli('en', 'case', 'run', dir), 'Metric').find((r) => r[0] === 'TPOT p50, ms per token');
  assert.ok(row, 'the claimed TPOT row is printed');
  assert.equal(row[1], '—');
});
