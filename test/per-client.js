'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Sim, STEP } = require('../sim.js');
const T = require('../types.js');
const { runSeeds, resolveSlo, violations } = require('../experiments/run.js');
const { compare } = require('../experiments/compare.js');
const { capacity } = require('../experiments/capacity.js');
const { sweep } = require('../experiments/sweep.js');

const repo = path.join(__dirname, '..');
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const N = (id, type, p = {}, extra = {}) => ({ id, type, name: extra.name || id, x: extra.x || 0, y: extra.y || 0, p: { ...T.defaults(type), ...p }, ...extra });
const G = (nodes, edges, cfg = {}) => T.sanitize({ dir: 'h', basis: 'assumed', cfg: { thr: 75, ...cfg }, nodes, edges: edges.map(([from, to]) => ({ from, to })) });
const run = (g, sec, { seed = 1, warmup = 0, events = [] } = {}) => {
  const s = new Sim(g, seed);
  if (events.length) s.plan = T.planOf(g, events).map((a) => ({ ...a, t: a.t + warmup }));
  for (let i = 0; i < Math.round(warmup / STEP); i++) s.step(STEP);
  if (warmup) s.resetStats();
  for (let i = 0; i < Math.round(sec / STEP); i++) s.step(STEP);
  return s;
};

test('engine: single-source bySource matches aggregate summary including warmup reset', () => {
  const gw = T.sanitize(JSON.parse(fs.readFileSync(path.join(repo, 'scenarios/gateway.json'), 'utf8')));
  const s = run(gw, 60, { warmup: 20, seed: 3 });
  const sm = s.summary(gw.cfg.thr, true);
  assert.ok(sm.bySource && typeof sm.bySource === 'object', 'summary exposes bySource');
  assert.deepEqual(Object.keys(sm.bySource), ['n1']);
  const c = sm.bySource.n1;
  assert.equal(c.arr, sm.arr);
  assert.equal(c.ok, sm.ok);
  assert.equal(c.fail, sm.fail);
  assert.equal(c.okShare, sm.okShare);
  assert.equal(c.ttft50, sm.ttft50);
  assert.equal(c.ttft95, sm.ttft95);
  assert.equal(c.e2e50, sm.e2e50);
  assert.equal(c.e2e95, sm.e2e95);
  assert.equal(c.tpot50, sm.tpot50);
  assert.equal(c.tpot95, sm.tpot95);
  assert.deepEqual(c.errs, sm.errs);
  near(c.cost, sm.cost, 1e-12, 'single-source cost matches aggregate');
  near(c.perReq, sm.perReq, 1e-12, 'single-source $/task matches aggregate');
});

test('engine: two sources sharing an LLM pool get exact counts, independent latencies, and usage-weighted $/task', () => {
  const g = G([
    N('s_short', 'source', { rps: 6, prompt: 200, sharedPct: 0, out: 20, timeout: 10 }, { name: 'Short', y: 0 }),
    N('s_long', 'source', { rps: 2, prompt: 3000, sharedPct: 0, out: 300, timeout: 20 }, { name: 'Long', y: 100 }),
    N('l', 'llm', { maxSeqs: 8, prefillTps: 6000, decodeTps: 60, batchPenalty: 0, cacheK: 100, warmup: 0, costHour: 36, billing: 'hour', sleepAfter: 5 }, { x: 200 }),
  ], [['s_short', 'l'], ['s_long', 'l']]);
  const s = run(g, 40, { seed: 2 });
  const sm = s.summary(75, true);
  assert.deepEqual(Object.keys(sm.bySource).sort(), ['s_long', 's_short']);
  const a = sm.bySource.s_short, b = sm.bySource.s_long;
  assert.equal(a.arr + b.arr, sm.arr);
  assert.equal(a.ok + b.ok, sm.ok);
  assert.equal(a.fail + b.fail, sm.fail);
  near(a.cost + b.cost, sm.cost, 1e-9, 'source costs sum to total cost');
  assert.ok(b.perReq > a.perReq * 3, `long tasks cost much more per request than short tasks (${b.perReq} vs ${a.perReq})`);
  assert.ok(b.e2e50 > a.e2e50 * 2, `long responses have much higher e2e p50 (${b.e2e50} vs ${a.e2e50})`);
  assert.equal(a.okShare, a.ok / (a.ok + a.fail));
  assert.equal(b.okShare, b.ok / (b.ok + b.fail));
  near(a.perReq, a.cost / a.ok, 1e-12, 'perReq = cost / ok');
});

test('engine: isolated paths attribute 100% of each backend spend to its source', () => {
  const g = G([
    N('c_llm', 'source', { rps: 5, prompt: 400, sharedPct: 0, out: 50 }, { y: 0 }),
    N('c_api', 'source', { rps: 4, prompt: 500, sharedPct: 0, out: 100 }, { y: 100 }),
    N('l', 'llm', { costHour: 36, billing: 'own', warmup: 0 }, { x: 200, y: 0 }),
    N('a', 'api', { priceIn: 1, priceCached: 0.1, priceOut: 2, ttftMs: 50, tps: 100 }, { x: 200, y: 100 }),
  ], [['c_llm', 'l'], ['c_api', 'a']]);
  const s = run(g, 30, { warmup: 5, seed: 1 });
  const sm = s.summary(75, true);
  near(sm.bySource.c_llm.cost, s.R('l').cost, 1e-12, 'LLM source gets exact LLM node cost');
  near(sm.bySource.c_api.cost, s.R('a').cost, 1e-12, 'API source gets exact API node cost');
  near(sm.bySource.c_llm.cost + sm.bySource.c_api.cost, sm.cost, 1e-12, 'total matches');
});

test('engine: shared API attributes output token generation cost per source including timed-out and killed jobs', () => {
  const rowsA = [{ t: 0.1, prompt: 100, out: 10 }, { t: 2.0, prompt: 100, out: 10 }];
  const rowsB = [{ t: 0.1, prompt: 100, out: 300 }, { t: 2.0, prompt: 100, out: 500 }];
  const g = G([
    N('a', 'source', { timeout: 60 }, { trace: rowsA }),
    N('b', 'source', { timeout: 3.0 }, { trace: rowsB }),
    N('api', 'api', { priceIn: 1, priceCached: 0.1, priceOut: 10, ttftMs: 100, tps: 50, cacheTtl: 0 }),
  ], [['a', 'api'], ['b', 'api']]);
  const s = run(g, 10, { seed: 1, events: [{ t: 4.5, do: 'kill', node: 'api' }] });
  const sm = s.summary(75, true);
  near(sm.bySource.a.cost + sm.bySource.b.cost, sm.cost, 1e-12, 'sum equals API total spend across completion + timeout + kill');
  // Expected spend for a: 2 * (100 * 1 + 10 * 10) / 1e6 = 0.0004; b: 2 * 100 * 1 / 1e6 + ~265 out * 10 / 1e6 = 0.00285
  near(sm.bySource.a.cost, 2 * (100 * 1 + 10 * 10) / 1e6, 1e-9, 'small source pays exact input+output tokens');
  assert.ok(sm.bySource.b.errs.timeout >= 1 && sm.bySource.b.errs.down >= 1, 'b experienced timeout and down errors');
  near(sm.bySource.b.cost, (2 * 100 * 1 + 265 * 10) / 1e6, 1e-5, 'heavy output client pays exact generated output tokens until timeout/kill');
});

test('engine: paid service (sub-step 5ms and queued) and classifier attribute usage-weighted cost, with zero-RPS source at 0', () => {
  const g = G([
    N('s1', 'source', { rps: 10, prompt: 100, out: 10 }, { y: 0 }),
    N('s2', 'source', { rps: 2, prompt: 100, out: 10 }, { y: 100 }),
    N('s0', 'source', { rps: 0, prompt: 100, out: 10 }, { y: 200 }),
    N('cls', 'classifier', { ms: 5, tokens: 1000, price: 0.5, resolvePct: 0 }),
    N('svc', 'service', { conc: 2, ms: 5, queueMax: 100, costHour: 36 }),
    N('l', 'llm', { costHour: 18, billing: 'own', warmup: 0 }),
    N('idle_standby', 'llm', { costHour: 9, billing: 'own', warmup: 0 }),
    N('r', 'router', { strategy: 'standby', primary: 'l', standby: 'idle_standby' }),
  ], [['s1', 'cls'], ['s2', 'cls'], ['s0', 'cls'], ['cls', 'svc'], ['svc', 'r'], ['r', 'l'], ['r', 'idle_standby']]);
  const s = run(g, 30, { seed: 1 });
  const sm = s.summary(75, true);
  assert.equal(sm.bySource.s0.arr, 0);
  assert.equal(sm.bySource.s0.ok, 0);
  assert.equal(sm.bySource.s0.okShare, null);
  assert.equal(sm.bySource.s0.cost, 0);
  assert.equal(sm.bySource.s0.perReq, null);
  near(sm.bySource.s1.cost + sm.bySource.s2.cost + sm.bySource.s0.cost, sm.cost, 1e-9, '100% of cluster cost accounted including standby');
  const ratio = sm.bySource.s1.cost / sm.bySource.s2.cost;
  assert.ok(ratio > 3 && ratio < 7, `s1/s2 cost ratio reflects ~5:1 traffic (${ratio})`);
});

test('engine: mixed interactive + batch sources (day.json) leave batch percentiles null while tracking batch counts and spend', () => {
  const day = T.sanitize(JSON.parse(fs.readFileSync(path.join(repo, 'scenarios/day.json'), 'utf8')));
  const s = run(day, 60, { warmup: 10, seed: 1 });
  const sm = s.summary(day.cfg.thr, true);
  assert.deepEqual(Object.keys(sm.bySource).sort(), ['n1', 'n2']);
  const chat = sm.bySource.n1, batch = sm.bySource.n2;
  assert.ok(chat.arr > 0 && chat.ttft95 != null && chat.e2e95 != null && chat.tpot95 != null);
  assert.ok(batch.arr > 0 && batch.ttft50 === null && batch.ttft95 === null && batch.e2e50 === null && batch.e2e95 === null && batch.tpot50 === null && batch.tpot95 === null);
  assert.equal(chat.arr + batch.arr, sm.arr);
  near(chat.cost + batch.cost, sm.cost, 1e-9, 'day.json costs sum to total');
});

const cli = (args, opts = {}) => spawnSync(process.execPath, ['cli.js', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...(opts.env || {}) } });

test('experiments: runSeeds aggregates bySource across seeds and compare/capacity/sweep support source-scoped SLOs', () => {
  const gA = G([
    N('apps', 'source', { rps: 6, prompt: 1500, out: 150, timeout: 10 }, { name: 'Product apps', y: 0 }),
    N('assist', 'source', { rps: 2, prompt: 3000, out: 300, timeout: 15 }, { name: 'Assistant', y: 100 }),
    N('l', 'llm', { maxSeqs: 4, queueMax: 16, costHour: 5, warmup: 0 }, { x: 200 }),
  ], [['apps', 'l'], ['assist', 'l']]);
  // Distinct IDs in gB with the same human source names + ample capacity
  const gB = G([
    N('s_a', 'source', { rps: 6, prompt: 1500, out: 150, timeout: 10 }, { name: 'Product apps', y: 0 }),
    N('s_b', 'source', { rps: 2, prompt: 3000, out: 300, timeout: 15 }, { name: 'Assistant', y: 100 }),
    N('l', 'llm', { maxSeqs: 128, decodeTps: 180, prefillTps: 36000, queueMax: 64, costHour: 10, warmup: 0 }, { x: 200 }),
  ], [['s_a', 'l'], ['s_b', 'l']]);

  const o = { duration: 40, warmup: 0, seed: 1, seeds: 2, events: [] };
  const rs = runSeeds(gA, o);
  assert.ok(rs.bySource && rs.bySource.apps && rs.bySource.assist, 'runSeeds aggregates bySource');
  assert.ok(rs.bySource.apps.mean.perReq > 0 && rs.bySource.apps.min.arr <= rs.bySource.apps.max.arr);
  near(rs.bySource.apps.mean.arr, (rs.runs[0].s.bySource.apps.arr + rs.runs[1].s.bySource.apps.arr) / 2, 1e-12, 'mean arr over seeds');

  // resolveSlo validation & violations
  assert.throws(() => resolveSlo([{ source: 'Missing', k: 'ttft95', op: '<=', v: 1 }], gA), (e) => e.code === 'unknown_source');
  const resolved = resolveSlo([{ source: 'Product apps', k: 'ttft95', op: '<=', v: 0.2 }, { source: 'Assistant', k: 'okShare', op: '>=', v: 0.99 }], gA);
  assert.equal(resolved[0].src, 'apps');
  assert.ok(violations(resolved, rs.runs[0].s).length >= 1, 'tight latency fails on congested 4-slot pool');

  // compare resolves per graph even when IDs differ (apps/assist vs s_a/s_b)
  const slo = [{ source: 'Product apps', k: 'ttft95', op: '<=', v: 0.35 }, { source: 'Assistant', k: 'e2e95', op: '<=', v: 15 }, { k: 'okShare', op: '>=', v: 0.99 }];
  const cmp = compare(gA, gB, o, slo);
  assert.ok(cmp.slo.a.some((v) => v.source === 'Product apps' && v.k === 'ttft95'), 'variant A violates Product apps TTFT');
  assert.deepEqual(cmp.slo.b, [], 'variant B passes all source-scoped and global SLOs');

  // capacity supports source-scoped SLO
  const cap = capacity(gB, { find: 'traffic' }, { duration: 30, warmup: 0, seed: 1, seeds: 1, events: [] }, [{ source: 'Product apps', k: 'ttft95', op: '<=', v: 1.5 }]);
  assert.ok(cap.maxFactor >= 1 && cap.probes.length >= 2, 'capacity finds multiplier under source SLO');

  // sweep supports source-scoped SLO
  const sw = sweep(gB, [{ lhs: 'traffic', values: ['0.5', '1'] }], { duration: 20, warmup: 0, seed: 1, seeds: 1, events: [] }, [{ source: 'Assistant', k: 'e2e95', op: '<=', v: 15 }], 'perReq');
  assert.equal(sw.rows.length, 2);
  assert.equal(sw.rows[0].slo, true);
});

test('CLI: multi-source prints By client / По клиентам table and includes bySource in json & agent-v1, while single-source stays unchanged', () => {
  const singleText = cli(['run', 'scenarios/gateway.json', '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1']);
  assert.equal(singleText.status, 0, singleText.stderr);
  assert.doesNotMatch(singleText.stdout, /## By client|## По клиентам/);

  const singleJson = cli(['run', 'scenarios/gateway.json', '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--json']);
  assert.equal(singleJson.status, 0, singleJson.stderr);
  const sj = JSON.parse(singleJson.stdout);
  assert.equal('bySource' in sj, false, 'single-source run --json omits top-level bySource');
  assert.equal('bySource' in sj.runs[0], false, 'single-source run --json omits runs[].bySource');

  const multiText = cli(['run', 'scenarios/day.json', '--duration', '60', '--warmup', '0', '--seed', '1', '--seeds', '2']);
  assert.equal(multiText.status, 0, multiText.stderr);
  assert.match(multiText.stdout, /## By client/);
  assert.match(multiText.stdout, /Chat \(daytime peak\)/);
  assert.match(multiText.stdout, /Batch labeling/);

  const multiRu = cli(['--lang', 'ru', 'run', 'scenarios/day.json', '--duration', '60', '--warmup', '0', '--seed', '1', '--seeds', '1']);
  assert.equal(multiRu.status, 0, multiRu.stderr);
  assert.match(multiRu.stdout, /## По клиентам/);

  const multiJson = cli(['run', 'scenarios/day.json', '--duration', '60', '--warmup', '0', '--seed', '1', '--seeds', '2', '--json']);
  assert.equal(multiJson.status, 0, multiJson.stderr);
  const mj = JSON.parse(multiJson.stdout);
  assert.ok(mj.bySource && mj.bySource.n1 && mj.bySource.n2, 'multi-source run --json includes top-level bySource');
  assert.ok(mj.runs[0].bySource && mj.runs[0].bySource.n1 && mj.runs[0].bySource.n2, 'multi-source run --json keeps per-seed bySource');

  const multiAgent = cli(['run', 'scenarios/day.json', '--duration', '60', '--warmup', '0', '--seed', '1', '--seeds', '2', '--format', 'agent-v1']);
  assert.equal(multiAgent.status, 0, multiAgent.stderr);
  const ma = JSON.parse(multiAgent.stdout);
  assert.equal(ma.status, 'ok');
  assert.ok(ma.result.bySource && ma.result.bySource.n1 && ma.result.bySource.n2, 'agent-v1 result includes bySource for multi-source');
  assert.equal(ma.result.bySource.n1.name, 'Chat (daytime peak)');
  assert.equal(ma.result.bySource.n1.metrics.perReq.unit, 'USD/request');
});

test('CLI: source-scoped --slo works across compare/capacity/sweep and reports clear validation errors for missing or ambiguous sources', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-perclient-'));
  try {
    const plat = T.template('platform', 'h');
    const platFile = path.join(dir, 'platform.json');
    fs.writeFileSync(platFile, JSON.stringify(plat));

    // Valid source-scoped SLO with spaces in source name
    const cmp = cli(['compare', platFile, '--set-b', 'Assistant.rps=1', '--duration', '40', '--warmup', '0', '--seed', '1', '--seeds', '1', '--slo', 'source:Product apps.ttft95<=1.5,source:Assistant.e2e95<=15,okShare>=99.5', '--format', 'agent-v1']);
    assert.equal(cmp.status, 0, cmp.stderr);
    const out = JSON.parse(cmp.stdout);
    assert.equal(out.result.slo.conditions.length, 3);
    assert.equal(out.result.slo.conditions[0].source, 'Product apps');
    assert.equal(out.result.slo.conditions[0].metric, 'ttft95');

    // Nonexistent source name -> exit 2 with unknown_source in agent-v1 and clear message in text & RU
    const badAgent = cli(['capacity', platFile, '--slo', 'source:DoesNotExist.ttft95<=1.5', '--format', 'agent-v1']);
    assert.equal(badAgent.status, 2);
    const ba = JSON.parse(badAgent.stdout);
    assert.equal(ba.error.code, 'unknown_source');
    assert.equal(ba.error.field, '--slo');
    assert.match(ba.error.message, /DoesNotExist/);
    assert.match(ba.error.message, /Product apps/);

    const badRu = cli(['--lang', 'ru', 'compare', platFile, '--set-b', 'traffic=1.2', '--slo', 'source:Ghost.ttft95<=1.5']);
    assert.equal(badRu.status, 2);
    assert.match(badRu.stderr, /Ghost/);

    // Invalid per-source metric (pool-only metric like util) -> exit 2 invalid_condition
    const badMetric = cli(['capacity', platFile, '--slo', 'source:Assistant.util<=80', '--format', 'agent-v1']);
    assert.equal(badMetric.status, 2);
    assert.equal(JSON.parse(badMetric.stdout).error.code, 'invalid_condition');

    // Ambiguous duplicate source name -> exit 2 ambiguous_source, while ID works
    const dup = T.template('platform', 'h');
    dup.nodes[1].name = dup.nodes[0].name; // both named "Product apps"
    const dupFile = path.join(dir, 'dup.json');
    fs.writeFileSync(dupFile, JSON.stringify(dup));
    const ambig = cli(['capacity', dupFile, '--slo', 'source:Product apps.ttft95<=1.5', '--format', 'agent-v1']);
    assert.equal(ambig.status, 2);
    assert.equal(JSON.parse(ambig.stdout).error.code, 'ambiguous_source');

    const byId = cli(['sweep', dupFile, '--vary', 'traffic=1', '--duration', '20', '--warmup', '0', '--seed', '1', '--seeds', '1', '--slo', `source:${dup.nodes[0].id}.ttft95<=5`, '--json']);
    assert.equal(byId.status, 0, byId.stderr);
    assert.equal(JSON.parse(byId.stdout).rows[0].slo, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('engine regressions: timed kill, overlapping API price change, deleted backend conservation, and step-boundary service split', () => {
  // 1. Timed kill() inside sim.after does not double-credit API output
  const g1 = G([
    N('s', 'source', { timeout: 10 }, { trace: [{ t: 0, prompt: 100, out: 500 }] }),
    N('a', 'api', { priceIn: 1, priceCached: 0, priceOut: 100, ttftMs: 10, tps: 100, cacheTtl: 0 }),
  ], [['s', 'a']]);
  const s1 = new Sim(g1, 1);
  s1.after(0.105, () => s1.kill('a'));
  for (let i = 0; i < 50; i++) s1.step(STEP);
  const sm1 = s1.summary(75, true);
  near(sm1.bySource.s.cost, sm1.cost, 1e-12, 'timed kill does not double-credit API output');

  // 2. Deleting a paid backend in live editor preserves conservation (summary.cost === sum bySource.cost)
  g1.nodes = g1.nodes.filter((n) => n.id !== 'a');
  g1.edges = [];
  s1.touch();
  const sm1After = s1.summary(75, true);
  near(sm1After.bySource.s.cost, sm1After.cost, 1e-12, 'deleting backend keeps total and per-source cost conserved');

  // 3. Overlapping API calls with different job prices attribute each job's monetary delta
  const g2 = G([
    N('a', 'source', { timeout: 10 }, { trace: [{ t: 0, prompt: 10, out: 200 }] }),
    N('b', 'source', { timeout: 10 }, { trace: [{ t: 0.05, prompt: 10, out: 200 }] }),
    N('api', 'api', { priceIn: 0, priceCached: 0, priceOut: 1000, ttftMs: 0, tps: 100, cacheTtl: 0 }),
  ], [['a', 'api'], ['b', 'api']]);
  const s2 = new Sim(g2, 1);
  s2.after(0.02, () => { s2.node('api').p = { ...s2.node('api').p, priceOut: 0 }; });
  for (let i = 0; i < 300; i++) s2.step(STEP);
  const sm2 = s2.summary(75, true);
  near(sm2.bySource.a.cost, sm2.cost, 1e-12, 'priced job pays 100% of API output spend');
  near(sm2.bySource.b.cost, 0, 1e-12, 'zero-priced overlapping job pays $0');

  // 4. Paid service step-boundary split: equal 2ms work pays equally regardless of step alignment
  const g3 = G([
    N('a', 'source', { timeout: 10 }, { trace: [{ t: 0.002, prompt: 10, out: 10 }] }),
    N('b', 'source', { timeout: 10 }, { trace: [{ t: 0.018, prompt: 10, out: 10 }] }),
    N('svc', 'service', { conc: 4, ms: 2, queueMax: 10, costHour: 3600 }),
  ], [['a', 'svc'], ['b', 'svc']]);
  const s3 = new Sim(g3, 1);
  s3.logn = () => 1; // deterministic 2ms service time for both
  for (let i = 0; i < 5; i++) s3.step(STEP);
  const sm3 = s3.summary(75, true);
  near(sm3.bySource.a.cost, sm3.bySource.b.cost, 1e-9, 'equal service occupancy pays equally across step boundaries');
  near(sm3.bySource.a.cost + sm3.bySource.b.cost, sm3.cost, 1e-12, 'service cost conserved');
});

test('per-client attribution handles External API priceCacheWrite surcharge and discount', () => {
  for (const [priceIn, priceCacheWrite, label] of [[2, 5, 'surcharge'], [5, 2, 'discount']]) {
    const g = G([
      N('a', 'source', { timeout: 10 }, { trace: [{ t: 0, prompt: 1000, shared: 1000, out: 100 }] }),
      N('b', 'source', { timeout: 10 }, { trace: [{ t: 0, prompt: 1000, shared: 0, out: 100 }] }),
      N('api', 'api', { priceIn, priceCached: 0.5, priceCacheWrite, priceOut: 10, ttftMs: 20, tps: 100, cacheTtl: 300 }),
    ], [['a', 'api'], ['b', 'api']]);
    const sim = new Sim(g, 1);
    for (let i = 0; i < 300; i++) sim.step(STEP);
    const sm = sim.summary(75, true);
    const expA = (1000 * priceCacheWrite + 100 * 10) / 1e6;
    const expB = (1000 * priceIn + 100 * 10) / 1e6;
    near(sm.bySource.a.cost, expA, 1e-9, `${label}: client A pays priceCacheWrite for its cached prefix`);
    near(sm.bySource.b.cost, expB, 1e-9, `${label}: client B pays regular priceIn`);
    near(sm.bySource.a.cost + sm.bySource.b.cost, sm.cost, 1e-9, `${label}: total cost conserved`);
  }
});

