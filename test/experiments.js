'use strict';
// Experiment operations take prepared graphs and return numbers and objects. Each operation keeps its own window rule:
// compare plans each side on its own unless a duration is given, sweep and capacity plan each candidate after its
// change, and capacity checks the condition on every seed. Expected numbers come from the CLI at the revision before the extraction.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Sim, STEP, kindOf } = require('../sim.js');
const T = require('../types.js');
const R = require('../replicas.js');
const { loadScenario } = require('../cli.js');
const { plan, runOnce, runSeeds, aggregate, violations } = require('../experiments/run.js');
const { withSets, cloneGraph, InputError } = require('../experiments/variants.js');
const { compare, compareMetric } = require('../experiments/compare.js');
const { sweep, combinations, checkSweepSize, MAX_RUNS } = require('../experiments/sweep.js');
const { capacity, checkSeeds, classifyNodeSearch, searchNodes, searchTraffic } = require('../experiments/capacity.js');

const repo = path.join(__dirname, '..');
const scenario = (name) => loadScenario(path.join(repo, 'scenarios', name)).g;
const near = (actual, expected, tolerance, what) => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} is not within ${tolerance} of ${expected}`);

test('three gateway seeds from seed 1 in a 120 s window without warmup', () => {
  const r = runSeeds(scenario('gateway.json'), { duration: 120, warmup: 0, seed: 1, seeds: 3, events: [] });
  assert.deepEqual(r.runs.map((x) => x.s.arr), [891, 932, 1013]);
  assert.deepEqual([r.duration, r.warmup], [120, 0]);
  assert.equal(r.mean.arr, (891 + 932 + 1013) / 3);
});

test('a replay sweep over traffic plans each candidate after its change and replays the whole trace', () => {
  const r = sweep(scenario('replay.json'), [{ lhs: 'traffic', values: ['0.5', '1', '2'] }], { duration: null, warmup: null, seed: 1, seeds: 1, events: [] }, [], 'perReq');
  assert.deepEqual(r.rows.map((x) => x.mean.arr), [1851, 1851, 1851]);
  assert.deepEqual(r.rows.map((x) => x.duration), [1431, 731, 381]);
  near(r.rows[1].mean.tokPerSec, 734.591, 0.001, 'traffic ×1');
  near(r.rows[2].mean.tokPerSec, 1409.412, 0.001, 'traffic ×2');
});

test('compare plans each side on its own when no duration is given, so B is not padded with idle time', () => {
  const g = scenario('replay.json'), gB = withSets(g, ['traffic=2']);
  const r = compare(g, gB, { duration: null, warmup: null, seed: 1, seeds: 1, events: [] }, []);
  assert.deepEqual([r.duration, r.a.duration, r.b.duration], [731, 731, 381]);
  assert.deepEqual([r.a.mean.arr, r.b.mean.arr], [1851, 1851]);
  near(r.a.mean.tokPerSec, 734.591, 0.001, 'A in its own window');
  near(r.b.mean.tokPerSec, 1409.412, 0.001, 'B in its own window');
  near(r.metrics.tokPerSec.b, 1409.412, 0.001, 'compared B');
  assert.deepEqual(plan(gB, {}), { duration: 381, warmup: 0 });

  // An explicit duration still runs both sides in the same window.
  const same = compare(g, gB, { duration: 731, warmup: null, seed: 1, seeds: 1, events: [] }, []);
  assert.deepEqual([same.a.duration, same.b.duration], [731, 731]);
  near(same.b.mean.tokPerSec, 734.591, 0.001, 'B in the given window');
});

test('a metric that leaves zero is a change: no relative delta, but a direction and a consistency', () => {
  const side = (v) => ({ mean: { hit: v.reduce((a, b) => a + b, 0) / v.length }, runs: v.map((x) => ({ s: { hit: x } })) });
  assert.deepEqual(compareMetric('hit', side([0, 0]), side([0.69, 0.692]), 2), { a: 0, b: 0.691, delta: null, sameSign: 2, pairs: 2, seeds: 2, status: 'consistent', direction: 'better' });
  assert.deepEqual(compareMetric('hit', side([0.69, 0.692]), side([0, 0]), 2), { a: 0.691, b: 0, delta: -1, sameSign: 2, pairs: 2, seeds: 2, status: 'consistent', direction: 'worse' });
  assert.equal(compareMetric('hit', side([0, 0]), side([0, 0]), 2).status, 'unchanged');
  const ttft = (v) => ({ mean: { ttft95: v.reduce((a, b) => a + b, 0) / v.length }, runs: v.map((x) => ({ s: { ttft95: x } })) });
  assert.deepEqual(compareMetric('ttft95', ttft([0, 0, 0]), ttft([0.5, 0, 1]), 3), { a: 0, b: 0.5, delta: null, sameSign: 2, pairs: 3, seeds: 3, status: 'mixed', direction: 'worse' });
});

test('a small shift the paired seeds do not hold apart from their spread is unconfirmed; a steady one stays consistent', () => {
  const side = (v) => ({ mean: { tpot95: v.reduce((a, b) => a + b, 0) / v.length }, runs: v.map((x) => ({ s: { tpot95: x } })) });
  // rag.json with Reranker.conc=1, seeds 7–9: TPOT p95 +0.9 % with per-seed differences 0.14, 0.66, 0.44 (t = 2.8).
  const jitter = compareMetric('tpot95', side([40.0, 44.0, 48.0]), side([40.142, 44.658, 48.44]), 3);
  assert.deepEqual([jitter.status, jitter.direction, jitter.sameSign], ['unconfirmed', null, 3]);
  // Under 0.5 % stays unchanged, whatever the spread.
  assert.deepEqual([compareMetric('tpot95', side([40, 44, 48]), side([40.1, 44.1, 48.1]), 3).status], ['unchanged']);
  // Two seeds: a 2.6 % drop that a paired test cannot hold apart is unconfirmed, not unchanged; 100 → 97 % over five too.
  const ok = (v) => ({ mean: { okShare: v.reduce((a, b) => a + b, 0) / v.length }, runs: v.map((x) => ({ s: { okShare: x } })) });
  assert.deepEqual([compareMetric('okShare', ok([1, 0.9992]), ok([0.99, 0.9562]), 2)].map((m) => [m.status, m.direction, m.sameSign]), [['unconfirmed', null, 2]]);
  assert.equal(compareMetric('okShare', ok([1, 1, 1, 1, 1]), ok([0.99, 0.95, 1, 0.98, 0.93]), 5).status, 'unconfirmed');
  // Every seed moves by the same 0.5: a steady shift even under a large spread.
  const steady = compareMetric('tpot95', side([20, 22, 24]), side([20.5, 22.5, 24.5]), 3);
  assert.deepEqual([steady.status, steady.direction], ['consistent', 'worse']);
  // A large change is never called noise.
  assert.equal(compareMetric('tpot95', side([10, 20, 30]), side([12, 21, 36]), 3).status, 'consistent');
});

test('compare of rag.json with a single-slot reranker: TPOT p95 jitter is unconfirmed, the TTFT p95 shift stays', () => {
  const g = scenario('rag.json'), r = compare(g, withSets(g, ['Reranker.conc=1']), { duration: null, warmup: null, seed: 7, seeds: 3, events: [] }, []);
  assert.deepEqual([r.metrics.tpot95.status, r.metrics.tpot95.direction], ['unconfirmed', null]);
  assert.deepEqual([r.metrics.ttft95.status, r.metrics.ttft95.direction], ['consistent', 'better']);
});

test('compare of gateway.json with no shared prefix against 70 % shared: the cache hit leaves zero', () => {
  const g = scenario('gateway.json');
  const r = compare(withSets(g, ['@source.sharedPct=0']), withSets(g, ['@source.sharedPct=70']), { duration: 120, warmup: 0, seed: 1, seeds: 2, events: [] }, []);
  assert.equal(r.metrics.hit.a, 0);
  assert.ok(r.metrics.hit.b > 0.5, String(r.metrics.hit.b));
  assert.deepEqual([r.metrics.hit.delta, r.metrics.hit.status, r.metrics.hit.direction], [null, 'consistent', 'better']);
});

test('a condition the mean meets fails on the first seed that violates it, and capacity stops there', () => {
  const okShare = [{ k: 'okShare', op: '>=', v: 0.99 }], seeds = [{ s: { okShare: 0.98 } }, { s: { okShare: 1 } }];
  const mean = aggregate(seeds).mean;
  assert.equal(mean.okShare, 0.99);
  assert.deepEqual(violations(okShare, mean), [], 'compare judges the mean');
  const asked = [];
  const r = checkSeeds(2, (i) => { asked.push(i); return seeds[i]; }, okShare);
  assert.equal(r.ok, false);
  assert.deepEqual(asked, [0], 'capacity runs no further seed after the first violation');
  assert.deepEqual(r.bad, [{ k: 'okShare', op: '>=', v: 0.99, value: 0.98 }]);
  assert.equal(r.runs.length, 1);
  assert.equal(checkSeeds(2, (i) => ({ s: { okShare: [0.995, 1][i] } }), okShare).ok, true);
});

test('an empty value and NaN bound violate a condition, as in the CLI before', () => {
  assert.deepEqual(violations([{ k: 'tpot95', op: '<=', v: 50 }], { tpot95: null }), [{ k: 'tpot95', op: '<=', v: 50, value: null }]);
  assert.deepEqual(violations([{ k: 'ttft95', op: '<', v: NaN }], { ttft95: 1 }), [{ k: 'ttft95', op: '<', v: NaN, value: 1 }]);
  assert.deepEqual(violations([{ k: 'ttft95', op: '>', v: 0.5 }], { ttft95: 1 }), []);
});

test('a pair with too few TPOT samples keeps the count of comparable seeds', () => {
  const side = (values) => ({ mean: { tpot95: aggregate(values.map((v) => ({ s: { tpot95: v } }))).mean.tpot95 }, runs: values.map((v) => ({ s: { tpot95: v } })) });
  const m = compareMetric('tpot95', side([10, null]), side([12, 11]), 2);
  assert.deepEqual(m, { a: 10, b: 11.5, delta: 0.15, sameSign: 1, pairs: 1, seeds: 2, status: 'partial', direction: null });
  assert.deepEqual(compareMetric('tpot95', side([null, null]), side([12, 11]), 2), { a: null, b: 11.5, delta: null, sameSign: null, pairs: 0, seeds: 2, status: 'no data', direction: null });
  assert.deepEqual(compareMetric('tpot95', side([10, 10]), side([12, 9]), 2), { a: 10, b: 10.5, delta: 0.05, sameSign: 1, pairs: 2, seeds: 2, status: 'mixed', direction: 'worse' });
  assert.deepEqual(compareMetric('okShare', { mean: { okShare: 0.9 }, runs: [{ s: { okShare: 0.9 } }] }, { mean: { okShare: 0.99 }, runs: [{ s: { okShare: 0.99 } }] }, 1).direction, 'better');
});

// The run contract: events shift by the warmup, the warmup steps the same simulator, and only its meters reset.
function reference(g, o) {
  const sim = new Sim(g, o.seed);
  sim.plan = T.planOf(g, o.events).map((a) => ({ ...a, t: a.t + o.warmup }));
  for (let i = 0; i < Math.round(o.warmup / STEP); i++) sim.step(STEP);
  sim.resetStats();
  for (let i = 0; i < Math.round(o.duration / STEP); i++) sim.step(STEP);
  return { s: sim.summary(g.cfg.thr, true), nodes: sim.nodeReport() };
}

test('an event at the warmup boundary takes effect in the same simulator and the warmup resets only the meters', () => {
  const g = scenario('gateway.json'), events = [{ t: 0, do: 'kill', node: 'LLM-2', sec: 20 }];
  const o = { duration: 60, warmup: 30, seed: 1, events };
  const r = runOnce(g, o);
  assert.deepEqual(r, reference(g, o));
  // Before the extraction this run gave these numbers. The failure at 30 s, restored at 50 s, slows the first answers.
  assert.equal(r.s.arr, 442);
  assert.deepEqual(r.s.errs, { timeout: 2 });
  assert.equal(r.s.ttft95, 11.339329284419762);
  const calm = runOnce(g, { ...o, events: [] });
  assert.equal(calm.s.arr, 442, 'the event does not change arrivals');
  assert.ok(calm.s.ttft95 < r.s.ttft95, 'the event falls inside the measured window');
  const llm2 = (x) => x.nodes.find((n) => n.name === 'LLM-2').rps;
  assert.ok(llm2(r) < llm2(calm));
});

test('replica windows run one after another in one simulator per seed, with a snapshot after each window', () => {
  const g = scenario('gateway.json'), obs = JSON.parse(fs.readFileSync(path.join(repo, 'examples/observed-replicas.json'), 'utf8'));
  const llm = new Set(g.nodes.filter((n) => kindOf(n.type) === 'llm').map((n) => n.id));
  const rep = R.parseReplicas(obs.replicas, llm, STEP), duration = rep.intervalSeconds * rep.windows.length;
  const r = runSeeds(g, { duration, warmup: 30, seed: 1, seeds: 1, events: [], replicas: rep });
  assert.deepEqual(r.runs[0].replicas, [[22.834633333331347, 22.751599999998266, 29.51579999999755], [25.924233333326196, 24.368033333324334, 30.47633333331826]]);
  const plain = runSeeds(g, { duration, warmup: 30, seed: 1, seeds: 1, events: [] });
  assert.deepEqual(r.runs[0].s, plain.runs[0].s, 'windows do not reset the simulator or its meters');
  assert.equal(r.runs[0].s.arr, 4852);
});

const SLO = [{ k: 'ttft95', op: '<=', v: 1.5 }, { k: 'okShare', op: '>=', v: 0.995 }];
test('capacity of traffic bisects between the last passing and the first failing multiplier', () => {
  const r = capacity(scenario('gateway.json'), { find: 'traffic' }, { duration: 120, warmup: 0, seed: 1, seeds: 2, events: [] }, SLO);
  assert.equal(r.maxFactor, 1.078125);
  assert.equal(r.failsAt, 1.09375);
  assert.equal(r.atLimit.mean.okShare, 1);
  assert.equal(r.atLimit.mean.ttft95, 1.046620573393973);
  assert.equal(r.firstViolation.length, 1);
  assert.equal(r.firstViolation[0].k, 'ttft95');
  assert.deepEqual(r.probes.map((p) => p.value), [1, 2, 1.5, 1.25, 1.125, 1.0625, 1.09375, 1.078125]);
});

test('capacity of nodes doubles the pool up to its legacy bound and reports no minimum when every size fails', () => {
  const conditions = [...SLO, { k: 'perHour', op: '<=', v: 25.01 }];
  const r = capacity(scenario('gateway.json'), { find: 'nodes', pool: '@llm', traffic: 2 }, { duration: 60, warmup: 0, seed: 1, seeds: 3, events: [] }, conditions);
  assert.equal(r.current, 3);
  assert.equal(r.minNodes, null);
  assert.equal(r.atMin, null);
  assert.equal(r.below.nodes, 192);
  const [cost, ...rest] = r.below.violations;
  assert.deepEqual([{ ...cost, value: null }, rest], [{ k: 'perHour', op: '<=', v: 25.01, value: null }, []]);
  near(cost.value, 960, 1e-9, '$ per hour of 192 nodes');
  assert.deepEqual(r.probes.map((p) => [p.value, p.ok]), [[3, false], [6, false], [12, false], [24, false], [48, false], [96, false], [192, false], [384, false]]);
});

// ---------- what a node search has shown ----------

// An observation of one pool size on one seed: it passed every condition, or it names the violated thresholds.
const pass = (nodes, seed) => ({ nodes, seed, ok: true, violations: [] });
const fail = (nodes, seed) => ({ nodes, seed, ok: false, violations: [{ k: 'ttft95', op: '<=', v: 1.5, value: 2 }] });
const refutedEach = (sizes, seed = 1) => sizes.map((n) => fail(n, seed));
const allSeeds = (nodes, seeds) => seeds.map((s) => pass(nodes, s));

test('a node search is a minimum, feasible, incomplete or infeasible from the sizes it actually checked', () => {
  const seeds = [1, 2, 3], range = { lo: 1, hi: 5, requiredSeeds: seeds };
  const table = [
    ['only the passing 5 was checked', range, allSeeds(5, seeds), { status: 'feasible', minimum: null, smallestPassing: 5, passing: [5], refuted: [], unknown: [[1, 4]] }],
    ['1–4 are refuted and 5 passes every seed', range, [...refutedEach([1, 2, 3, 4]), ...allSeeds(5, seeds)], { status: 'minimum', minimum: 5, smallestPassing: 5, passing: [5], refuted: [1, 2, 3, 4], unknown: [] }],
    ['only the failing 3 and 6 were checked in 1–8', { ...range, hi: 8 }, refutedEach([3, 6]), { status: 'incomplete', minimum: null, smallestPassing: null, passing: [], refuted: [3, 6], unknown: [[1, 2], [4, 5], [7, 8]] }],
    ['every size of 1–5 is refuted', range, refutedEach([1, 2, 3, 4, 5]), { status: 'infeasible', minimum: null, smallestPassing: null, passing: [], refuted: [1, 2, 3, 4, 5], unknown: [] }],
  ];
  for (const [what, query, observations, expected] of table) {
    const r = classifyNodeSearch({ ...query, observations });
    assert.deepEqual({ status: r.status, minimum: r.minimum, smallestPassing: r.smallestPassing, passing: r.passing, refuted: r.refuted, unknown: r.unknown }, expected, what);
    assert.deepEqual(r.range, { min: query.lo, max: query.hi }, what);
  }
});

test('a size passes only on every required seed; a repeat or a seed outside the set confirms nothing', () => {
  const once = [pass(5, 1)];
  assert.equal(classifyNodeSearch({ lo: 1, hi: 5, requiredSeeds: [1], observations: once }).status, 'feasible');
  assert.equal(classifyNodeSearch({ lo: 1, hi: 5, requiredSeeds: [1, 2, 3], observations: once }).status, 'incomplete');
  // Seed 1 three times and seed 4, outside the set, do not stand for the missing seeds 2 and 3.
  const repeated = classifyNodeSearch({ lo: 1, hi: 5, requiredSeeds: [1, 2, 3], observations: [pass(5, 1), pass(5, 1), pass(5, 1), pass(5, 4)] });
  assert.deepEqual([repeated.status, repeated.passing, repeated.unknown], ['incomplete', [], [[1, 5]]]);
  // A violation on a seed outside the set refutes nothing either; one violation on a required seed is enough.
  const outside = classifyNodeSearch({ lo: 1, hi: 2, requiredSeeds: [1, 2], observations: [fail(1, 9), pass(2, 1), pass(2, 2)] });
  assert.deepEqual([outside.status, outside.refuted, outside.unknown], ['feasible', [], [[1, 1]]]);
  const second = classifyNodeSearch({ lo: 1, hi: 2, requiredSeeds: [1, 2], observations: [pass(1, 1), fail(1, 2), pass(2, 1), pass(2, 2)] });
  assert.deepEqual([second.status, second.minimum, second.refuted], ['minimum', 2, [1]]);
  // A size that passed some seeds and violated one is refuted, never passing.
  const mixed = classifyNodeSearch({ lo: 1, hi: 1, requiredSeeds: [1, 2], observations: [pass(1, 1), pass(1, 2), fail(1, 2)] });
  assert.deepEqual([mixed.status, mixed.passing, mixed.refuted], ['infeasible', [], [1]]);
  // Sizes outside the range prove nothing about it.
  const beyond = classifyNodeSearch({ lo: 2, hi: 3, requiredSeeds: [1], observations: [fail(1, 1), pass(4, 1)] });
  assert.deepEqual([beyond.status, beyond.passing, beyond.refuted, beyond.unknown], ['incomplete', [], [], [[2, 3]]]);
});

test('an adjacent failure alone does not make a minimum without the sizes below it', () => {
  // The price counterexample: 4 fails on seed 1, 5 passes every seed and 6 breaks the cost limit. Bisection checks 4 and
  // 5 only, which shows a feasible 5, not the smallest one.
  const seeds = [1, 2, 3], adjacent = [fail(4, 1), ...allSeeds(5, seeds), fail(6, 1)];
  const r = classifyNodeSearch({ lo: 1, hi: 256, requiredSeeds: seeds, observations: adjacent });
  assert.deepEqual([r.status, r.minimum, r.smallestPassing, r.unknown], ['feasible', null, 5, [[1, 3]]]);
  const proof = classifyNodeSearch({ lo: 1, hi: 6, requiredSeeds: seeds, observations: [...refutedEach([1, 2, 3]), ...adjacent] });
  assert.deepEqual([proof.status, proof.minimum, proof.refuted], ['minimum', 5, [1, 2, 3, 4, 6]]);
});

// ---------- bounded searches ----------

const PRICE = [...SLO, { k: 'perHour', op: '<=', v: 30.01 }], MINUTE = { duration: 60, warmup: 0, seed: 1, seeds: 3, events: [] };
const sizes = (r) => r.observations.map((x) => [x.nodes, x.seed, x.ok]);

test('a node range is checked upward to the first size that passes every seed, which is then the proven minimum', () => {
  const r = searchNodes(scenario('gateway.json'), { pool: '@llm', traffic: 2, range: { min: 1, max: 6 } }, MINUTE, PRICE);
  assert.deepEqual([r.method, r.status, r.minimum, r.range, r.unknown, r.stopped], ['ascending', 'minimum', 6, { min: 1, max: 6 }, [], null]);
  assert.deepEqual(sizes(r), [[1, 1, false], [2, 1, false], [3, 1, false], [4, 1, false], [5, 1, false], [6, 1, true], [6, 2, true], [6, 3, true]], 'a failure stops a size at its first violating seed');
  const at6 = r.observations.filter((x) => x.nodes === 6);
  assert.deepEqual(at6.map((x) => +x.summary.ttft95.toFixed(3)), [0.814, 1.264, 0.76]);
  for (const x of at6) { near(x.summary.perHour, 30, 1e-9, '$ per hour of six nodes'); assert.equal(x.summary.okShare, 1); assert.deepEqual(x.window, { duration: 60, warmup: 0 }); }
  for (const x of r.observations.filter((o) => !o.ok)) assert.ok(x.violations.length > 0 && x.violations.every((v) => PRICE.some((c) => c.k === v.k && c.v === v.v)), `size ${x.nodes} names what it violated`);
  assert.deepEqual(r.observations.find((x) => x.nodes === 5).violations.map((v) => v.k), ['ttft95'], 'five nodes are too slow on seed 1');
  assert.deepEqual([r.used.pairs, r.used.steps], [8, 8 * 6000], 'pairs and engine steps, the warmup included');
  assert.deepEqual(r.budget, { pairs: 3000, steps: 12000000 });
  // A wider range does not check beyond the first passing size.
  assert.deepEqual(sizes(searchNodes(scenario('gateway.json'), { pool: '@llm', traffic: 2, range: { min: 1, max: 7 } }, MINUTE, PRICE)), sizes(r));
});

test('without a range the doubling search stops at 256 nodes and reports the coverage it reached', () => {
  const r = searchNodes(scenario('gateway.json'), { pool: '@llm', traffic: 2, range: null }, MINUTE, [...SLO, { k: 'perHour', op: '<=', v: 25.01 }]);
  assert.deepEqual([r.method, r.range, r.status, r.minimum, r.smallestPassing], ['bisection', { min: 1, max: 256 }, 'incomplete', null, null]);
  assert.deepEqual([...new Set(r.observations.map((x) => x.nodes))], [3, 6, 12, 24, 48, 96, 192, 256], 'no graph larger than 256 nodes');
  assert.deepEqual(r.unknown[0], [1, 2]);
  // Bisection finds a passing size, and its failing neighbour alone proves no minimum.
  const two = searchNodes(scenario('gateway.json'), { pool: '@llm', traffic: 2, range: null }, MINUTE, SLO);
  assert.deepEqual([...new Set(two.observations.map((x) => x.nodes))], [3, 6, 4, 5]);
  assert.deepEqual([two.status, two.minimum, two.smallestPassing, two.unknown], ['feasible', null, 6, [[1, 2]]]);
});

test('a search reserves each run before it starts and stops with the points it checked when the budget runs out', () => {
  const g = scenario('gateway.json'), range = { pool: '@llm', traffic: 2, range: { min: 1, max: 6 } };
  const pairs = searchNodes(g, range, MINUTE, PRICE, { pairs: 6, steps: 12000000 });
  assert.deepEqual(sizes(pairs), [[1, 1, false], [2, 1, false], [3, 1, false], [4, 1, false], [5, 1, false], [6, 1, true]]);
  assert.deepEqual(pairs.stopped, { code: 'pairs', limit: 6, used: 6, next: { nodes: 6, seed: 2, steps: 6000 } });
  assert.deepEqual([pairs.status, pairs.unknown], ['incomplete', [[6, 6]]], 'a size short of its seeds is not passing');
  const steps = searchNodes(g, range, MINUTE, PRICE, { pairs: 3000, steps: 5 * 6000 + 5999 });
  assert.deepEqual(steps.stopped, { code: 'steps', limit: 5 * 6000 + 5999, used: 5 * 6000, next: { nodes: 6, seed: 1, steps: 6000 } });
  assert.equal(steps.observations.length, 5);
  // A passing size confirmed before the stop stays feasible.
  const early = searchNodes(g, { ...range, range: null }, MINUTE, SLO, { pairs: 4, steps: 12000000 });
  assert.deepEqual([sizes(early), early.status, early.smallestPassing, early.unknown], [[[3, 1, false], [6, 1, true], [6, 2, true], [6, 3, true]], 'feasible', 6, [[1, 2], [4, 5]]]);
  // A run that alone exceeds the budget never starts: the window and the warmup count.
  const long = searchNodes(g, range, { ...MINUTE, duration: 120000, warmup: 1 }, PRICE);
  assert.deepEqual([long.observations, long.status, long.stopped], [[], 'incomplete', { code: 'steps', limit: 12000000, used: 0, next: { nodes: 1, seed: 1, steps: 12000100 } }]);
});

test('a traffic search reserves the window of each multiplier: a slower replay plays longer', () => {
  const g = scenario('replay.json'), never = [{ k: 'perHour', op: '<=', v: 0 }], once = { duration: null, warmup: null, seed: 1, seeds: 1, events: [] };
  const r = searchTraffic(g, once, never, { pairs: 3000, steps: 73100 + 143100 });
  assert.deepEqual(r.observations.map((x) => [x.factor, x.window.duration]), [[1, 731], [0.5, 1431]]);
  assert.deepEqual(r.stopped, { code: 'steps', limit: 73100 + 143100, used: 73100 + 143100, next: { factor: 0.25, seed: 1, steps: 283100 } });
  assert.deepEqual([r.status, r.highestPassing, r.lowestFailing, r.width], ['incomplete', null, 0.5, null]);
});

test('a traffic search names the tested passing and failing multipliers closest to each other, never a maximum', () => {
  const window = { duration: 120, warmup: 0, seed: 1, seeds: 3, events: [] }, g = scenario('gateway.json');
  const bracket = searchTraffic(g, window, SLO);
  assert.deepEqual([bracket.status, bracket.highestPassing, bracket.lowestFailing, bracket.width, bracket.stopped], ['bracketed', 1.046875, 1.0625, 0.015625, null]);
  const failing = bracket.observations.filter((x) => !x.ok);
  assert.deepEqual(failing.find((x) => x.factor === 1.0625).seed, 3, 'seeds 1 and 2 pass at 1.0625, seed 3 fails');
  near(failing.find((x) => x.factor === 1.0625).summary.ttft95, 1.8600990332172813, 1e-9, 'TTFT p95 of seed 3');
  const none = searchTraffic(g, window, [{ k: 'perHour', op: '<=', v: 0 }]);
  assert.deepEqual([none.status, none.highestPassing, none.lowestFailing, none.width], ['no_pass_observed', null, 1 / 64, null], 'the innermost failure that was really checked');
  assert.deepEqual([...new Set(none.observations.map((x) => x.factor))], [1, 0.5, 0.25, 0.125, 0.0625, 0.03125, 0.015625]);
});

test('the base traffic of a bounded traffic search counts every node of the source family, a registered client type too', (t) => {
  // An edition that registers its own client type as a source: one definition file and one line in the node list.
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'drylay-source-family-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const part of ['sim.js', 'types.js', 'replicas.js', 'i18n.js', 'core', 'nodes', 'scenario', 'metrics', 'experiments', 'scenarios']) fs.cpSync(path.join(repo, part), path.join(dir, part), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nodes', 'company-client.js'), "'use strict';\nmodule.exports = { ...require('./source.js'), id: 'company-client' };\n");
  const index = path.join(dir, 'nodes', 'index.js');
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace("  require('./source.js'),\n", "  require('./source.js'),\n  require('./company-client.js'),\n"));
  const probe = `const { kindOf } = require('./sim.js'), { searchTraffic } = require('./experiments/capacity.js');
const doc = require('./scenarios/gateway.json'), company = JSON.parse(JSON.stringify(doc));
for (const n of company.nodes) if (n.type === 'source') n.type = 'company-client';
const rps = (d) => searchTraffic(d, { duration: 10, warmup: 0, seed: 1, seeds: 1, events: [] }, [], { pairs: 0, steps: 0 }).baseRps;
process.stdout.write(JSON.stringify({ family: kindOf('company-client'), stock: rps(doc), company: rps(company) }));`;
  const r = require('node:child_process').spawnSync(process.execPath, ['-e', probe], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { family: 'source', stock: 8, company: 8 });
});

test('variants copy the graph and report a bad override as a coded input error', () => {
  const g = scenario('gateway.json'), before = JSON.stringify(g);
  const b = withSets(g, ['pool:@llm=5', '@router.strategy=rr']);
  assert.equal(b.nodes.filter((n) => n.type === 'llm').length, 5);
  assert.equal(JSON.stringify(g), before, 'the prepared graph is not changed');
  assert.notEqual(cloneGraph(g).nodes[0].p, g.nodes[0].p);
  assert.throws(() => withSets(g, ['@llm.nope=1']), (e) => e instanceof InputError && e.code === 'unknown_parameter' && e.details.key === 'nope');
  assert.throws(() => withSets(g, ['pool:Nobody=2']), (e) => e instanceof InputError && e.code === 'pool_not_found' && e.details.available.includes('LLM-1'));
});

// Values that record every read except their length: the run limit must be checked from the sizes alone.
function watched(n, reads) {
  const values = Array.from({ length: n }, (_, i) => String(i + 1));
  return new Proxy(values, { get: (target, key, receiver) => { if (key !== 'length') reads.push(key); return Reflect.get(target, key, receiver); } });
}

test('a grid just over the run limit is refused from its sizes before any combination is built', () => {
  const reads = [], grid = [{ lhs: 'traffic', values: watched(61, reads) }, { lhs: 'pool:@llm', values: watched(50, reads) }];
  assert.throws(() => sweep(scenario('gateway.json'), grid, { duration: 10, warmup: 0, seed: 1, seeds: 1, events: [] }, [], 'perReq'),
    (e) => e instanceof InputError && e.code === 'too_many_runs' && e.details.combinations === 3050 && e.details.seeds === 1 && e.details.limit === 3000);
  assert.deepEqual(reads, [], 'no value was read');
  assert.throws(() => checkSweepSize([{ lhs: 'traffic', values: watched(601, reads) }], 5), (e) => e.code === 'too_many_runs' && e.details.combinations === 601 && e.details.seeds === 5);
  assert.equal(checkSweepSize([{ lhs: 'traffic', values: watched(60, reads) }, { lhs: 'pool:@llm', values: watched(50, reads) }], 1), 3000, 'the limit itself is allowed');
  assert.equal(checkSweepSize([{ lhs: 'traffic', values: watched(600, reads) }], 5), 600, '600 combinations × 5 seeds is the limit itself');
  assert.deepEqual(reads, []);
  assert.equal(MAX_RUNS, 3000);
});

test('combinations change the last variation fastest and the first best row wins a tie', () => {
  assert.deepEqual(combinations([{ lhs: 'a', values: ['1', '2'] }, { lhs: 'b', values: ['x', 'y'] }]), [['1', 'x'], ['1', 'y'], ['2', 'x'], ['2', 'y']]);
  // The sizing target changes no cost: both rows tie on $ per request.
  const r = sweep(scenario('gateway.json'), [{ lhs: 'cfg.thr', values: ['80', '90'] }], { duration: 10, warmup: 0, seed: 1, seeds: 1, events: [] }, [], 'perReq');
  assert.equal(r.rows[0].mean.perReq, r.rows[1].mean.perReq);
  assert.equal(r.best, r.rows[0]);
});

test('sweep checks the conditions on every seed: a mean that passes does not hide a seed that fails', () => {
  // gateway.json at traffic ×1.3, seeds 1–3: success 100 %, 96.6 % and 92.7 %, a mean of 96.4 %.
  const r = sweep(scenario('gateway.json'), [{ lhs: 'traffic', values: ['1.3', '0.5'] }], { duration: 120, warmup: null, seed: 1, seeds: 3, events: [] }, [{ k: 'okShare', op: '>=', v: 0.95 }], 'perReq');
  near(r.rows[0].mean.okShare, 0.96421, 0.0001, 'the mean meets the condition');
  assert.equal(r.rows[0].slo, false);
  assert.equal(r.rows[0].violations.length, 1);
  assert.deepEqual([r.rows[0].violations[0].k, r.rows[0].violations[0].op, r.rows[0].violations[0].v], ['okShare', '>=', 0.95]);
  near(r.rows[0].violations[0].value, 0.92687, 0.0001, 'the value of the first seed that fails');
  assert.deepEqual([r.rows[1].slo, r.rows[1].violations], [true, []]);
  assert.equal(r.best, r.rows[1], 'only a row that passes on every seed can be best');
});

test('sweep picks the best row in the direction it is given, and each row says whether an override lowered its basis', () => {
  const grid = [{ lhs: '@llm.maxSeqs', values: ['16', '32', '64'] }], o = { duration: 120, warmup: 0, seed: 1, seeds: 1, events: [] };
  assert.deepEqual(sweep(scenario('gateway.json'), grid, o, [], 'tokPerSec', 'high').best.values, ['32']);
  assert.deepEqual(sweep(scenario('gateway.json'), grid, o, [], 'tokPerSec', 'low').best.values, ['16']);
  assert.deepEqual(sweep(scenario('gateway.json'), grid, o, [], 'perReq').best.values, sweep(scenario('gateway.json'), grid, o, [], 'perReq', 'low').best.values, 'the catalog direction by default');
  const calibrated = { ...scenario('gateway.json'), basis: 'calibrated' };
  const rows = sweep(calibrated, [{ lhs: '@llm.decodeTps', values: ['60', '70'] }], { ...o, duration: 10 }, [], 'perReq').rows;
  assert.deepEqual(rows.map((r) => r.lowered), [false, true], '60 is the value already there');
});

test('the CLI reports too many runs before an unknown metric, with the old wording and exit code', () => {
  const cli = (...args) => { try { execFileSync(process.execPath, [path.join(repo, 'cli.js'), ...args], { cwd: repo, env: { ...process.env, DRYLAY_LANG: 'en' }, encoding: 'utf8', stdio: 'pipe' }); return null; } catch (e) { return [e.status, e.stderr]; } };
  assert.deepEqual(cli('sweep', 'scenarios/gateway.json', '--vary', 'traffic=1:61:1', '--vary', 'pool:@llm=1:50:1', '--seeds', '1', '--metrics', 'nope'),
    [2, 'Error: Too many runs: 3050 combinations × 1 seeds. Reduce the combinations or --seeds\n']);
  assert.deepEqual(cli('sweep', 'scenarios/gateway.json', '--vary', 'traffic=1:60:1', '--vary', 'pool:@llm=1:50:1', '--seeds', '1', '--metrics', 'nope'),
    [2, 'Error: Unknown metric nope. Available: ' + require('../metrics/catalog.js').METRICS.map((m) => m.key).join(', ') + '\n']);
  // A metric with no better direction needs one on --best rather than a silent pick of the lowest value.
  const [code, text] = cli('sweep', 'scenarios/gateway.json', '--vary', 'traffic=1', '--seeds', '1', '--duration', '10', '--best', 'tokPerSec');
  assert.equal(code, 2);
  assert.match(text, /--best tokPerSec:high/);
  // Only :high or :low may follow the metric.
  for (const [best, direction] of [['perReq:up', 'up'], ['perReq:high:low', 'high:low'], ['perReq:', '']])
    assert.deepEqual(cli('sweep', 'scenarios/gateway.json', '--vary', 'traffic=1', '--seeds', '1', '--duration', '10', '--best', best),
      [2, `Error: --best: invalid direction "${direction}". Use :high or :low.\n`], best);
});

test('sweep without --slo warns when the best variant completes less than 99 % of requests', () => {
  const run = (lang, ...args) => execFileSync(process.execPath, [path.join(repo, 'cli.js'), 'sweep', 'scenarios/gateway.json', '--vary', 'traffic=0.5,2', '--seeds', '1', '--duration', '60', ...args],
    { cwd: repo, env: { ...process.env, DRYLAY_LANG: lang }, encoding: 'utf8', stdio: 'pipe' });
  const text = run('en').trimEnd().split('\n');
  assert.equal(text.at(-2), 'Best by $ per successful request: traffic=2.');
  assert.match(text.at(-1), /^Warning: this variant completes only 58\.\d+ % of requests\. Add --slo "okShare>=99" to exclude overloaded variants\.$/);
  assert.match(run('ru'), /Лучший по «\$ за успешный запрос»: traffic=2\.\nВнимание: этот вариант успешно завершает только 58\.\d+ % запросов\. Чтобы отсеять перегруженные варианты, добавьте --slo "okShare>=99"\./);
  const doc = JSON.parse(run('en', '--json'));
  assert.deepEqual(doc.best, ['2']);
  assert.ok(doc.warnings.some((w) => /completes only 58\.\d+ % of requests/.test(w)), doc.warnings);
  // With a condition the best row already meets it, and a healthy best row needs no warning.
  assert.doesNotMatch(run('en', '--slo', 'okShare>=50'), /^Warning: this variant/m);
  assert.doesNotMatch(run('en', '--best', 'ttft95'), /^Warning: this variant/m);
});

// Operations stay portable: no files, process, locale or CLI formatting, and the dependency points one way.
// Only the case runner composes them with evidence/, which itself builds on the measured run.
test('experiment modules depend only on the engine facades, replicas and the metric catalog, and ship in the package', () => {
  const dir = path.join(repo, 'experiments'), allowed = new Set(['../sim.js', '../types.js', '../replicas.js', '../metrics/catalog.js']);
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [, spec] of text.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) assert.ok(allowed.has(spec) || /^\.\/[\w-]+\.js$/.test(spec) || (file === 'cases.js' && /^\.\.\/evidence\/[\w-]+\.js$/.test(spec)), `${file} requires ${spec}`);
    assert.doesNotMatch(text, /\bprocess\.|\bconsole\./, file);
  }
  const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const packed = new Set(files.map((f) => f.path));
  for (const f of ['run', 'variants', 'compare', 'sweep', 'capacity']) assert.ok(packed.has(`experiments/${f}.js`), f);
});
