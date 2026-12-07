'use strict';
// Evidence and case evaluation without the filesystem: measurements → fitted node parameters, observations and a run →
// errors and a proposed mark, a case's prepared inputs → claims, baseline and proof. Files, words and writes stay in
// the CLI. Expected numbers and texts come from the CLI at the revision before the extraction.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadScenario } = require('../cli/load-scenario.js');
const { InputError } = require('../experiments/variants.js');
const R = require('../replicas.js');
const { fitNode, calibrationProof } = require('../evidence/calibration.js');
const { compareFacts, judgeObservations, backtestGraph, proposeMark } = require('../evidence/backtest.js');
const { evaluateCase } = require('../experiments/cases.js');
const { caseDirectory, loadCase } = require('../cli/case-files.js');

const repo = path.join(__dirname, '..');
const cli = path.join(repo, 'cli.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-evidence-'));
const scenario = (file) => loadScenario(file).g;
const example = (name) => JSON.parse(fs.readFileSync(path.join(repo, 'examples', name), 'utf8'));
const inputError = (code) => (e) => e instanceof InputError && e.code === code;
const run = (args, { cwd = repo, lang = 'en' } = {}) => {
  try { return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang }, stdio: ['ignore', 'pipe', 'pipe'] }) }; }
  catch (e) { return { code: e.status, out: e.stdout, err: e.stderr }; }
};

/* ---------- calibration ---------- */

// Selected fields of a GuideLLM v0.8.1 report. Concurrency covers the entire
// run. The streaming latency comes from successful requests and excludes TTFT.
function benchmark(mean, max, itl, requests = []) {
  return { metrics: {
    request_concurrency: { total: { mean, max }, successful: { mean: mean / 2 } },
    inter_token_latency_ms: { successful: { count: 50, mean: itl }, total: { mean: 350 } },
    time_per_output_token_ms: { successful: { mean: 100 } },
  }, requests: { successful: requests } };
}

test('calibrate applies GuideLLM streaming decode and single-request cache-miss measurements', () => {
  const dir = tmp(), obs = path.join(dir, 'benchmarks.json'), out = path.join(dir, 'fitted.json');
  const row = (prompt_tokens, cached_tokens, time_to_first_token_ms) => ({ prompt_tokens, cached_tokens, time_to_first_token_ms });
  fs.writeFileSync(obs, JSON.stringify({ metadata: { version: 2 }, benchmarks: [
    benchmark(0.9, 1, 20, [row(120, 20, 30), row(600, 200, 60), row(700, null, 999)]),
    benchmark(4.5, 5, 27, [row(1000, 0, 1500)]),
    benchmark(8, 8, 34),
  ] }));
  const r = run(['calibrate', '--obs', obs, '--apply', path.join(repo, 'scenarios', 'gateway.json'), '-o', out, '--json']);
  assert.equal(r.code, 0, r.err);
  const { fitted } = JSON.parse(r.out);
  assert.deepEqual(fitted, { decodeTps: 50, batchPenalty: 10, maxBatchedTokens: 0, decodePoints: 3, decodeR2: 1,
    prefillTps: 10000, fixedTtftMs: 20, prefillR2: 1, prefillPoints: 2 });
  const g = scenario(out);
  assert.equal(g.basis, 'calibrated');
  assert.equal(g.nodes.find((n) => n.type === 'llm').p.prefillTps, 10000);
  assert.deepEqual(calibrationProof(g, '@llm', fitNode(JSON.parse(fs.readFileSync(obs))).sets), []);
});

test('GuideLLM with only isolated decode rows estimates baseline and leaves the batch penalty unmeasured', () => {
  const r = fitNode({ benchmarks: [benchmark(0.99, 1, 20, [{ prompt_tokens: 400, time_to_first_token_ms: 60 }])] });
  assert.deepEqual(r.sets, [['decodeTps', 50]]);
});

test('GuideLLM fit quality describes the nonnegative slowdown the simulator can apply', () => {
  const r = fitNode({ benchmarks: [benchmark(1, 1, 40), benchmark(2, 2, 20)] });
  assert.deepEqual(r.fitted, { decodeTps: 33.33, batchPenalty: 0, maxBatchedTokens: 0, decodeR2: 0, decodePoints: 2 });
  assert.ok(r.diagnostics.some((d) => d.code === 'decode_poor_fit'));
});

test('GuideLLM prefill uses successful streaming requests inside the measurement window', () => {
  const sample = benchmark(0.9, 1, 0);
  Object.assign(sample, { start_time: 100, end_time: 160 });
  const row = (prompt_tokens, time_to_first_token_ms, first_token_iteration) =>
    ({ prompt_tokens, cached_tokens: 0, time_to_first_token_ms, info: { timings: { first_token_iteration } } });
  sample.requests.successful = [row(100, 30, 110), row(400, 60, 150), row(500, 999, 90), row(800, 999, 170)];
  assert.deepEqual(fitNode({ benchmarks: [sample] }).fitted,
    { prefillTps: 10000, fixedTtftMs: 20, prefillR2: 1, prefillPoints: 2 });
});

test('an unusable GuideLLM export explains the missing evidence before writing a scenario', () => {
  const dir = tmp(), obs = path.join(dir, 'benchmarks.json'), out = path.join(dir, 'fitted.json');
  const mixed = benchmark(1, 1, 20);
  mixed.metrics.inter_token_latency_ms.successful.min = 0; // 0.8.1 substitutes zero for missing ITL
  for (const benchmarks of [[mixed], [benchmark(4, 4, 20)], [{ metrics: { time_per_output_token_ms: { successful: { mean: 20 } } } }], []]) {
    fs.writeFileSync(obs, JSON.stringify({ benchmarks }));
    const r = run(['calibrate', '--obs', obs, '--apply', path.join(repo, 'scenarios', 'gateway.json'), '-o', out]);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /GuideLLM/);
    assert.equal(fs.existsSync(out), false);
  }
});

test('GuideLLM fails before --apply when the schema version or fitted speed is unsupported', () => {
  const dir = tmp(), obs = path.join(dir, 'benchmarks.json'), out = path.join(dir, 'fitted.json');
  for (const [version, itl, problem] of [[3, 20, /version/i], [2, 20000, /decodeTps/]]) {
    fs.writeFileSync(obs, JSON.stringify({ metadata: { version }, benchmarks: [benchmark(1, 1, itl)] }));
    const r = run(['calibrate', '--obs', obs, '--apply', path.join(repo, 'scenarios', 'gateway.json'), '-o', out]);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, problem);
    assert.equal(fs.existsSync(out), false);
  }
});

test('fitting the example node returns parameters, ordered overrides and diagnostics', () => {
  const r = fitNode(example('observed-node.json'));
  assert.deepEqual(r.fitted, { decodeTps: 65.98, batchPenalty: 2.599, maxBatchedTokens: 0, decodeR2: 0.9999108571568409, decodePoints: 4,
    prefillTps: 16652, fixedTtftMs: 31.5, prefillR2: 0.9999893018146129, prefillPoints: 3, maxSeqs: 32, costHour: 5 });
  assert.deepEqual(r.sets, [['decodeTps', 65.98], ['batchPenalty', 2.599], ['maxBatchedTokens', 0], ['prefillTps', 16652], ['maxSeqs', 32], ['costHour', 5]]);
  assert.deepEqual(r.diagnostics.map((d) => d.code), ['decode_fit', 'prefill_fit', 'fixed_ttft']);
});

test('few or scattered measurements are diagnosed, unusable ones are input errors', () => {
  const two = fitNode({ decode: [{ concurrency: 2, tok_per_sec: 50 }] });
  assert.deepEqual(two.diagnostics.map((d) => d.code), ['decode_fit', 'decode_few_points']);
  assert.equal(two.fitted.maxBatchedTokens, 0);
  const one = fitNode({ decode: [{ concurrency: 1, tok_per_sec: 50 }] });
  assert.equal(one.fitted.maxBatchedTokens, undefined);
  const noisy = fitNode({ prefill: [{ uncached_tokens: 10, ttft_ms: 5 }, { uncached_tokens: 20, ttft_ms: 50 }, { uncached_tokens: 30, ttft_ms: 6 }, { uncached_tokens: 40, ttft_ms: 60 }] });
  assert.deepEqual(noisy.diagnostics.map((d) => d.code), ['prefill_fit', 'fixed_ttft', 'prefill_poor_fit']);
  assert.throws(() => fitNode({ decode: [{ concurrency: 0, tpot_ms: 10 }] }), inputError('decode_points'));
  assert.throws(() => fitNode({ decode: [{ concurrency: 5, tpot_ms: 1 }, { concurrency: 10, tpot_ms: 100 }] }), inputError('decode_intercept'));
  assert.throws(() => fitNode({ prefill: [{ uncached_tokens: 10, ttft_ms: 5 }] }), inputError('prefill_points'));
  assert.throws(() => fitNode({ prefill: [{ uncached_tokens: 10, ttft_ms: 5 }, { uncached_tokens: 20, ttft_ms: 5 }] }), inputError('prefill_slope'));
});

test('an empty file fits nothing and configuration alone is copied as a setting', () => {
  assert.deepEqual(fitNode({}), { fitted: {}, sets: [], diagnostics: [] });
  assert.deepEqual(fitNode({ costHour: 3, queueMax: 'x' }).sets, [['costHour', 3]]);
});

test('calibration is confirmed by fitted model fields of every selected node within 5 %', () => {
  const g = scenario(path.join(repo, 'scenarios', 'gateway.json'));
  const n = g.nodes.find((x) => x.type === 'llm'), tps = n.p.decodeTps;
  assert.deepEqual(calibrationProof(g, n.name, [['decodeTps', tps * 1.05], ['costHour', 1e9]]), []);
  assert.deepEqual(calibrationProof(g, n.name, [['decodeTps', tps * 1.2]]), [{ code: 'calibration_mismatch', node: n.name, key: 'decodeTps', value: tps, fitted: tps * 1.2 }]);
});

test('calibration without a fitted model field, without selected nodes or without the field on a node is unconfirmed', () => {
  const g = scenario(path.join(repo, 'scenarios', 'gateway.json')), tps = g.nodes.find((x) => x.type === 'llm').p.decodeTps;
  assert.deepEqual(calibrationProof(g, '@llm', []), [{ code: 'calibration_unfitted' }]);
  assert.deepEqual(calibrationProof(g, '@llm', fitNode({ costHour: 0, maxSeqs: 32 }).sets), [{ code: 'calibration_unfitted' }]);
  assert.deepEqual(calibrationProof(g, 'no such node', [['decodeTps', tps]]), [{ code: 'calibration_no_nodes', node: 'no such node' }]);
  const gateways = g.nodes.filter((x) => x.type === 'gateway').map((x) => x.name);
  assert.ok(gateways.length);
  assert.deepEqual(calibrationProof(g, '@gateway', [['decodeTps', tps], ['costHour', 5]]), gateways.map((node) => ({ code: 'calibration_missing', node, key: 'decodeTps', fitted: tps })));
  // External API declares prefillTps without calibration: true, so it must not pass calibrationProof or calibrate --apply.
  const apiG = require('../types.js').sanitize({ nodes: [{ id: 'a', type: 'api', name: 'API', p: { prefillTps: 1000 } }], edges: [] });
  assert.deepEqual(calibrationProof(apiG, '@api', [['prefillTps', 1000]]), [{ code: 'calibration_missing', node: 'API', key: 'prefillTps', fitted: 1000 }]);
  const dir = tmp(), sc = path.join(dir, 'api.json'), obs = path.join(dir, 'pre.json'), out = path.join(dir, 'out.json');
  fs.writeFileSync(sc, JSON.stringify(apiG));
  fs.writeFileSync(obs, JSON.stringify({ prefill: [{ uncached_tokens: 1000, ttft_ms: 1000 }, { uncached_tokens: 2000, ttft_ms: 2000 }] }));
  const r = run(['calibrate', '--obs', obs, '--apply', sc, '--node', '@api', '-o', out]);
  assert.equal(r.code, 2, r.err);
  assert.equal(fs.existsSync(out), false);
});

// Measurements so small that the fitted rate overflows: no number on a node can be within 5 % of it.
const PREFILL_OVERFLOW = { prefill: [{ uncached_tokens: 1, ttft_ms: 1e-320 }, { uncached_tokens: 2, ttft_ms: 2e-320 }] };
const DECODE_OVERFLOW = { decode: [{ concurrency: 1, tpot_ms: 1e-320 }, { concurrency: 2, tpot_ms: 1e-320 }] };

test('a fit that overflows to a non-finite model field confirms no node, while finite fields are still compared', () => {
  const g = scenario(path.join(repo, 'scenarios', 'gateway.json')), n = g.nodes.find((x) => x.type === 'llm');
  assert.deepEqual(fitNode(PREFILL_OVERFLOW).sets, [['prefillTps', Infinity]]);
  assert.deepEqual(fitNode(DECODE_OVERFLOW).sets, [['decodeTps', Infinity], ['batchPenalty', 0], ['maxBatchedTokens', 0]]);
  assert.deepEqual(calibrationProof(g, '@llm', fitNode(PREFILL_OVERFLOW).sets), [{ code: 'calibration_overflow', key: 'prefillTps', fitted: Infinity }]);
  for (const v of [Infinity, -Infinity, NaN])
    assert.deepEqual(calibrationProof(g, n.name, [['decodeTps', v], ['batchPenalty', n.p.batchPenalty]]), [{ code: 'calibration_overflow', key: 'decodeTps', fitted: v }], String(v));
  assert.deepEqual(calibrationProof(g, n.name, [['decodeTps', Infinity], ['batchPenalty', n.p.batchPenalty * 2]]),
    [{ code: 'calibration_overflow', key: 'decodeTps', fitted: Infinity }, { code: 'calibration_mismatch', node: n.name, key: 'batchPenalty', value: n.p.batchPenalty, fitted: n.p.batchPenalty * 2 }]);
  assert.deepEqual(calibrationProof(g, n.name, [['prefillTps', n.p.prefillTps], ['decodeTps', n.p.decodeTps]]), []);
});

/* ---------- aggregate facts and the mark ---------- */

test('an error of exactly 15 % agrees and allows the mark, 30 % needs caution, 31 % is a mismatch', () => {
  const at = (model) => compareFacts({ arr: 100 }, { arr: model });
  assert.deepEqual(at(115), { metrics: { arr: { fact: 100, model: 115, error: 0.15, level: 'ok' } }, worst: 0.15 });
  assert.deepEqual(at(130).metrics.arr.level, 'caution');
  assert.deepEqual(at(131), { metrics: { arr: { fact: 100, model: 131, error: 0.31, level: 'mismatch' } }, worst: 0.31 });
  const calibrated = { basis: 'calibrated' };
  assert.deepEqual(proposeMark(calibrated, { ...at(115), windows: null, idle: null }, []), { allowed: true, worst: 0.15 });
  assert.deepEqual(proposeMark(calibrated, { ...at(131), windows: null, idle: null }, []), { allowed: false, reason: 'error', replicas: false });
});

test('a share written in percent is compared as a fraction', () => {
  assert.deepEqual(compareFacts({ okShare: 99 }, { okShare: 0.99 }).metrics.okShare, { fact: 0.99, model: 0.99, error: 0, level: 'ok' });
});

test('zero or missing values have no percentage error and are the worst; unknown or textual keys are skipped', () => {
  const r = compareFacts({ arr: 0, bFail: 3, nope: 1, okShare: '99', ttft95: 1 }, { arr: 478, bFail: 0, ttft95: null });
  assert.deepEqual(Object.keys(r.metrics), ['arr', 'bFail', 'ttft95']);
  assert.deepEqual(r.metrics.arr, { fact: 0, model: 478, error: null, level: 'mismatch' });
  assert.deepEqual(r.metrics.bFail, { fact: 3, model: 0, error: -1, level: 'mismatch' });
  assert.deepEqual(r.metrics.ttft95, { fact: 1, model: null, error: null, level: 'mismatch' });
  assert.equal(r.worst, Infinity);
});

test('an overflowing observed number or a non-finite model value has no error, is the worst and refuses the mark', () => {
  for (const [fact, mean] of [[{ ttft95: Infinity }, { ttft95: 0.16 }], [{ perHour: -Infinity }, { perHour: 15 }], [{ okShare: 99 }, { okShare: NaN }]]) {
    const r = compareFacts(fact, mean), [k] = Object.keys(fact);
    assert.deepEqual([r.metrics[k].error, r.metrics[k].level, r.worst], [null, 'mismatch', Infinity], k);
    assert.deepEqual(proposeMark({ basis: 'calibrated' }, { ...r, windows: null, idle: null }, []), { allowed: false, reason: 'error', replicas: false });
  }
});

test('observations prove the model only with a comparable metric or replica windows, all within 15 %', () => {
  const good = compareFacts({ arr: 100 }, { arr: 115 });
  assert.deepEqual(judgeObservations({ ...good, windows: null, idle: null }), { proven: true, worst: 0.15 });
  assert.deepEqual(judgeObservations({ metrics: {}, worst: 0, windows: null, idle: null }), { proven: false, reason: 'no_measurements' });
  assert.deepEqual(judgeObservations({ metrics: {}, worst: 0, windows: [], idle: null }), { proven: false, reason: 'no_measurements' });
  assert.deepEqual(judgeObservations({ metrics: {}, worst: 0, windows: [{ ok: true }], idle: null }), { proven: true, worst: 0 });
  assert.deepEqual(judgeObservations({ ...compareFacts({ arr: 100 }, { arr: 131 }), windows: null, idle: null }), { proven: false, reason: 'error', replicas: false });
  const idle = { start: 0, end: 300, ok: false };
  assert.deepEqual(judgeObservations({ metrics: {}, worst: Infinity, windows: [idle], idle }), { proven: false, reason: 'idle', window: idle });
  assert.deepEqual(proposeMark({ basis: 'calibrated' }, { metrics: {}, worst: 0, windows: null, idle: null }, []), { allowed: false, reason: 'no_measurements' });
});

test('the mark is refused for overrides first, then an idle window, then the error, then an assumed basis', () => {
  const good = { ...compareFacts({ arr: 100 }, { arr: 100 }), windows: null, idle: null }, idle = { start: 300, end: 600 };
  assert.deepEqual(proposeMark({ basis: 'calibrated' }, { ...good, worst: 1, idle }, ['traffic=1']), { allowed: false, reason: 'overrides' });
  assert.deepEqual(proposeMark({ basis: 'assumed' }, { ...good, worst: Infinity, idle }, []), { allowed: false, reason: 'idle', window: idle });
  assert.deepEqual(proposeMark({ basis: 'assumed' }, { ...good, worst: 0.2, windows: [{ ok: true }, { ok: false }] }, []), { allowed: false, reason: 'error', replicas: true });
  assert.deepEqual(proposeMark({ basis: 'assumed' }, good, []), { allowed: false, reason: 'assumed' });
  assert.deepEqual(proposeMark({ basis: 'calibrated', lowered: true }, good, []), { allowed: false, reason: 'assumed' });
});

/* ---------- a backtest run ---------- */

const WARMUP = 10, INTERVAL = 300;
// Two LLM replicas behind round robin. Ten long requests arrive during warmup and keep both replicas at 5 in flight.
function replicaGraph(basis = 'calibrated') {
  const trace = Array.from({ length: 10 }, (_, i) => ({ t: 0.1 * (i + 1), prompt: 10, out: 2000, prefix: i }));
  const llm = (id, i) => ({ id, type: 'llm', name: 'LLM-' + (i + 1), x: 400, y: 100 * i, p: { maxSeqs: 32, queueMax: 64, decodeTps: 1, batchPenalty: 0, warmup: 0, sleepAfter: 0, prefillTps: 12000 } });
  const doc = { dir: 'h', basis, cfg: { thr: 75 }, edges: [{ from: 'src', to: 'rt' }, { from: 'rt', to: 'a' }, { from: 'rt', to: 'b' }],
    nodes: [{ id: 'src', type: 'source', name: 'Client', x: 0, y: 0, p: { rps: 0, timeout: 1800 }, trace },
      { id: 'rt', type: 'router', name: 'Router', x: 200, y: 0, p: { strategy: 'rr', burst: false, failover: false } }, llm('a', 0), llm('b', 1)] };
  const f = path.join(tmp(), 'scenario.json'); fs.writeFileSync(f, JSON.stringify(doc)); return scenario(f);
}
const replicaObs = (windows, extra = {}) => ({ replicas: { intervalSeconds: INTERVAL, windows }, ...extra });
const backtestOptions = { duration: null, warmup: WARMUP, seed: 7, seeds: 1, events: [] };

test('replica windows set the measurement and an idle observed window is reported on the measurement clock', () => {
  const g = replicaGraph(), r = backtestGraph(g, replicaObs([{ a: 5, b: 5 }, { a: 0, b: 0 }]), backtestOptions);
  assert.deepEqual([r.run.duration, r.run.warmup, r.replicas.intervalSeconds], [600, WARMUP, INTERVAL]);
  assert.deepEqual(r.metrics, {});
  assert.deepEqual(r.windows.map((w) => [w.start, w.end, w.ok, w.idle]), [[0, 300, true, false], [300, 600, false, true]]);
  assert.equal(r.idle, r.windows[1]);
  assert.equal(r.worst, Infinity);
  assert.deepEqual(proposeMark(g, r, []), { allowed: false, reason: 'idle', window: r.windows[1] });
});

test('a replica window off by exactly 15 % agrees after rounding and allows the mark', () => {
  const g = replicaGraph(), r = backtestGraph(g, replicaObs([{ a: 5 / 1.15, b: 5 / 1.15 }]), backtestOptions);
  assert.equal(r.windows[0].error, R.LIMITS[0]);
  assert.equal(r.worst, 0.15);
  assert.deepEqual(proposeMark(g, r, []), { allowed: true, worst: 0.15 });
});

test('replica windows combine with aggregate metrics in the worst error', () => {
  const g = replicaGraph(), r = backtestGraph(g, replicaObs([{ a: 5, b: 5 }], { metrics: { tokPerSec: 13 } }), backtestOptions);
  assert.equal(r.metrics.tokPerSec.level, 'caution');
  near(r.worst, 3 / 13, 1e-6, 'worst of 10 tokens/s against 13');
  assert.deepEqual(proposeMark(g, r, []), { allowed: false, reason: 'error', replicas: false });
});

test('replica duration must match the observed and the explicit duration; a bad duration or replica is an input error', () => {
  const g = replicaGraph(), one = [{ a: 5, b: 5 }];
  assert.throws(() => backtestGraph(g, replicaObs(one, { duration: 30 }), backtestOptions),
    (e) => inputError('replica_duration')(e) && e.details.source === 'observations' && e.details.duration === 30 && e.details.total === 300);
  assert.throws(() => backtestGraph(g, replicaObs(one), { ...backtestOptions, duration: 60 }), (e) => inputError('replica_duration')(e) && e.details.source === 'option');
  assert.throws(() => backtestGraph(g, replicaObs(one, { duration: 'bad' }), backtestOptions), (e) => inputError('invalid_duration')(e) && e.details.value === 'bad');
  assert.throws(() => backtestGraph(g, replicaObs([{ zz: 1 }]), backtestOptions), R.ReplicaInputError);
  assert.equal(backtestGraph(g, replicaObs(one, { duration: '5m' }), backtestOptions).run.duration, 300);
});

test('aggregate observations use their own duration unless the command sets one, and need a known metric', () => {
  const g = scenario(path.join(repo, 'scenarios', 'gateway.json')), o = { duration: null, warmup: 0, seed: 1, seeds: 1, events: [] };
  assert.equal(backtestGraph(g, { duration: '1m', okShare: 99 }, o).run.duration, 60);
  assert.equal(backtestGraph(g, { duration: '1m', metrics: { okShare: 99 } }, { ...o, duration: 30 }).run.duration, 30);
  assert.throws(() => backtestGraph(g, { metrics: { nope: 1 } }, { ...o, duration: 30 }), inputError('no_known_metrics'));
  assert.throws(() => backtestGraph(g, {}, { ...o, duration: 30 }), inputError('no_known_metrics'));
});

/* ---------- cases ---------- */

const nodeObs = { decode: [{ concurrency: 1, tok_per_sec: 1 }, { concurrency: 4, tok_per_sec: 1 }] };
const caseInputs = (graph, extra = {}) => ({ case: { title: 'Windows', question: 'Do replicas agree?' }, graph,
  run: { duration: 30, warmup: WARMUP, seed: 7, seeds: 1 }, a: { set: [], events: [] }, b: null, calibration: null, observed: null, ...extra });
const validated = (observations, calibration = { node: '@llm', observations: nodeObs }) => caseInputs(replicaGraph('validated'), { calibration, observed: { observations } });

test('a validated case is proven by replica windows from its own run', () => {
  const r = evaluateCase(validated(replicaObs([{ a: 5, b: 5 }, { a: 5, b: 5 }])));
  assert.deepEqual([r.ok, r.basis, r.proof], [true, 'validated', []]);
  assert.deepEqual([r.duration, r.warmup], [30, WARMUP]);
  assert.deepEqual(r.fact.metrics, {});
});

test('failed proofs are returned as reasons with their numbers', () => {
  const windows = evaluateCase(validated(replicaObs([{ a: 8, b: 2 }, { a: 0, b: 0 }]))).proof;
  assert.deepEqual(windows.map((p) => [p.code, p.start, p.end, p.idle]), [['replica_window', 0, 300, false], ['replica_window', 300, 600, true]]);
  near(windows[0].error, 0.6, 1e-6, 'window error');
  assert.equal(windows[1].error, null);
  assert.deepEqual(evaluateCase(validated(replicaObs([{ a: 5, b: 5 }], { metrics: { okShare: 50 } }))).proof, [{ code: 'replica_metrics' }]);
  const unreadable = evaluateCase(validated(replicaObs([{ a: 5, b: 5 }], { duration: 'bad' })));
  assert.deepEqual([unreadable.ok, unreadable.fact, unreadable.proof.map((p) => p.code)], [false, null, ['observations_unreadable']]);
  assert.ok(inputError('invalid_duration')(unreadable.proof[0].error));
  assert.ok(evaluateCase(validated(replicaObs([{ a: 5, zz: 1 }]))).proof[0].error instanceof R.ReplicaInputError);
  const flat = evaluateCase(validated({ metrics: { okShare: 50, arr: 0 } }));
  assert.deepEqual(flat.proof, [{ code: 'metrics_error', worst: Infinity }]);
  assert.deepEqual(Object.keys(flat.fact.metrics), ['okShare', 'arr']);
  assert.deepEqual(evaluateCase({ ...validated({}), observed: null }).proof, [{ code: 'no_observed' }]);
  assert.deepEqual(evaluateCase(caseInputs(replicaGraph('validated'))).proof, [{ code: 'no_calibration', basis: 'validated' }, { code: 'no_observed' }]);
  const mismatch = evaluateCase(caseInputs(replicaGraph('calibrated'), { calibration: { node: '@llm', observations: { decode: [{ concurrency: 1, tok_per_sec: 2 }] } } }));
  assert.deepEqual(mismatch.proof, [{ code: 'calibration_mismatch', node: 'LLM-1', key: 'decodeTps', value: 1, fitted: 2 }, { code: 'calibration_mismatch', node: 'LLM-2', key: 'decodeTps', value: 1, fitted: 2 }]);
  assert.throws(() => evaluateCase(caseInputs(replicaGraph('calibrated'), { calibration: { node: '@llm', observations: { decode: [{ concurrency: 0 }] } } })), inputError('decode_points'));
  const overflow = evaluateCase(validated(replicaObs([{ a: 5, b: 5 }, { a: 5, b: 5 }]), { node: '@llm', observations: PREFILL_OVERFLOW }));
  assert.deepEqual([overflow.ok, overflow.proven, overflow.basis, overflow.proof], [false, false, 'validated', [{ code: 'calibration_overflow', key: 'prefillTps', fitted: Infinity }]]);
  assert.throws(() => evaluateCase(validated({}, { node: '@llm', observations: { prefill: [{ uncached_tokens: 1, ttft_ms: Infinity }, { uncached_tokens: 2, ttft_ms: 2 }] } })), inputError('prefill_slope'));
  assert.throws(() => evaluateCase(validated({}, { node: '@llm', observations: { decode: [{ concurrency: 1, tpot_ms: Infinity }, { concurrency: 2, tpot_ms: 1 }] } })), inputError('decode_intercept'));
});

test('empty calibration and observation files leave the declared basis unproven', () => {
  const both = evaluateCase(validated({}, { node: '@llm', observations: {} }));
  assert.deepEqual([both.ok, both.proven, both.basis, both.proof], [false, false, 'validated', [{ code: 'calibration_unfitted' }, { code: 'no_observed_metrics' }]]);
  const good = replicaObs([{ a: 5, b: 5 }, { a: 5, b: 5 }]);
  assert.deepEqual(evaluateCase(validated(good, { node: '@llm', observations: {} })).proof, [{ code: 'calibration_unfitted' }]);
  assert.deepEqual(evaluateCase(validated(good, { node: '@llm', observations: null })).proof, [{ code: 'calibration_unfitted' }]);
  for (const ob of [{}, { metrics: { extra_guess: 1 } }, { metrics: { okShare: '99' } }, null, [], 5])
    assert.deepEqual(evaluateCase(validated(ob)).proof, [{ code: 'no_observed_metrics' }], JSON.stringify(ob));
  const overflow = evaluateCase(validated({ metrics: { tokPerSec: Infinity } }));
  assert.deepEqual([overflow.ok, overflow.proof], [false, [{ code: 'metrics_error', worst: Infinity }]]);
  assert.deepEqual(evaluateCase(validated(replicaObs([{ a: 5, b: 5 }], { metrics: { tokPerSec: -Infinity } }))).proof, [{ code: 'replica_metrics' }]);
  const proven = evaluateCase(validated(good));
  assert.deepEqual([proven.ok, proven.proven, proven.basis], [true, true, 'validated']);
  assert.equal(evaluateCase(caseInputs(replicaGraph('assumed'))).proven, true);
});

test('B runs in the window of A with its own events; claims and the baseline are judged per side', () => {
  const g = scenario(path.join(repo, 'scenarios', 'gateway.json'));
  const r = evaluateCase(caseInputs(g, {
    case: { title: 'AB', question: 'Q?', claims: [{ metric: 'ttft95', on: 'ratio', max: 1, text: 'ratio' }, { metric: 'okShare', on: 'diff', min: 0 }, { metric: 'perHour', on: 'b', min: 0 }, { metric: 'tpot95', max: 0 }],
      golden: { tolerance: 0.05, a: { okShare: 1, ttft95: 0.2, perHour: 1 }, b: { hit: 0.5 } } },
    run: { duration: 120, warmup: 5, seed: 3, seeds: 2 },
    a: { set: [], events: [{ t: 30, do: 'kill', node: 'LLM-2' }] },
    b: { set: ['traffic=1.5', '@llm.decodeTps=40'], events: [{ t: 20, do: 'slow', node: 'LLM-1', sec: 10 }] } }));
  assert.deepEqual([r.a.mean.arr, r.b.mean.arr, r.a.mean.okShare, r.b.mean.tpot50], [980.5, 1439, 0.8819073447249297, 49.55235633284414]);
  assert.deepEqual([r.duration, r.warmup, r.b.duration, r.b.warmup], [120, 5, 120, 5]);
  assert.deepEqual(r.claims.map((q) => [q.metric, q.on, q.ok]), [['ttft95', 'ratio', false], ['okShare', 'diff', false], ['perHour', 'b', true], ['tpot95', 'a', false]]);
  near(r.claims[0].value, 1.4596347470448752, 1e-12, 'ratio claim');
  near(r.claims[3].value, 39.04460182092878, 1e-12, 'tpot95 claim');
  assert.deepEqual(Object.keys(r.claims[3]), ['metric', 'max', 'on', 'value', 'ok']);
  assert.equal(r.goldOk, false);
  assert.deepEqual(r.gold.map((x) => [x.side, x.metric, x.want]), [['a', 'okShare', 1], ['a', 'ttft95', 0.2], ['a', 'perHour', 1], ['b', 'hit', 0.5]]);
  assert.deepEqual([r.basis, r.proof, r.fact, r.ok], ['assumed', [], null, false]);
});

test('a recorded trace plays B in the window of A, not its own', () => {
  const g = scenario(path.join(repo, 'scenarios', 'replay.json'));
  const r = evaluateCase(caseInputs(g, { run: { duration: null, warmup: null, seed: 1, seeds: 1 }, b: { set: ['traffic=2'], events: [] } }));
  assert.deepEqual([r.duration, r.b.duration, r.a.mean.arr, r.b.mean.arr], [731, 731, 1851, 1851]);
});

test('an override of a model field lowers the evidence of its side to assumed', () => {
  const lowered = evaluateCase({ ...validated(replicaObs([{ a: 5, b: 5 }, { a: 5, b: 5 }])), b: { set: ['@llm.decodeTps=2'], events: [] } });
  assert.deepEqual([lowered.basis, lowered.ok], ['assumed', true]);
  assert.throws(() => evaluateCase(caseInputs(replicaGraph(), { case: { claims: [{ metric: 'nope' }] } })), inputError('unknown_claim_metric'));
});

/* ---------- case files and the command line ---------- */

test('an explicit path or a local slug wins over the bundled case', () => {
  const away = tmp(), local = tmp(), cwd = process.cwd();
  fs.cpSync(path.join(repo, 'cases', 'timestamp-in-prompt'), path.join(local, 'timestamp-in-prompt'), { recursive: true });
  try {
    process.chdir(away);
    assert.equal(caseDirectory('timestamp-in-prompt'), path.join(repo, 'cases', 'timestamp-in-prompt'));
    assert.equal(caseDirectory('no-such-case'), 'no-such-case');
    assert.equal(caseDirectory('Not_A_Slug'), 'Not_A_Slug');
    process.chdir(local);
    assert.equal(caseDirectory('timestamp-in-prompt'), 'timestamp-in-prompt');
  } finally { process.chdir(cwd); }
});

test('loading a case reads only the proof files its evidence needs', () => {
  const dir = tmp(), parse = { events: (list) => list.map((s) => ({ raw: s })), duration: (s) => (s == null ? null : +s) };
  const gateway = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify({ ...gateway, basis: 'assumed' }));
  fs.writeFileSync(path.join(dir, 'node.json'), '{');
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify({ title: 'T', question: 'Q', calibration: { obs: 'node.json' }, observed: 'missing.json',
    run: { duration: '30', seeds: 0 }, variants: { a: { label: 'base', events: ['x'] }, b: {} } }));
  const k = loadCase(dir, parse);
  assert.deepEqual([k.calibration, k.observed], [null, null]);
  assert.deepEqual([k.a, k.b], [{ label: 'base', set: [], events: [{ raw: 'x' }] }, { label: 'B', set: [], events: [] }]);
  assert.deepEqual(k.o, { duration: 30, warmup: null, seed: 7, seeds: 1 });
  fs.writeFileSync(path.join(dir, 'node.json'), JSON.stringify(nodeObs));
  fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify({ ...gateway, basis: 'validated' }));
  const v = loadCase(dir, parse);
  assert.deepEqual([v.calibration, v.observed], [{ node: '@llm', observations: nodeObs }, null]);
});

test('the command line words failed proofs in both languages and exits 1', () => {
  const dir = tmp(), c = path.join(dir, 'v');
  fs.mkdirSync(c);
  const f = path.join(c, 'scenario.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8')), basis: 'calibrated' }));
  fs.writeFileSync(path.join(c, 'node.json'), JSON.stringify({ decode: [{ concurrency: 1, tok_per_sec: 2 }] }));
  fs.writeFileSync(path.join(c, 'case.json'), JSON.stringify({ title: 'T', question: 'Q', run: { duration: '10', seeds: 1 }, calibration: { obs: 'node.json', node: 'LLM-1' } }));
  const en = run(['case', 'run', c]), ru = run(['case', 'run', c], { lang: 'ru' });
  assert.equal(en.code, 1); assert.equal(ru.code, 1);
  assert.match(en.out, /\nEvidence check failed:\n- LLM-1\.decodeTps = 60, but measurements give 2\. Calibration is unconfirmed\.\n- LLM-1\.batchPenalty = 2, but measurements give 0\. Calibration is unconfirmed\.\n\nResult: case FAILED\.\n$/);
  assert.match(ru.out, /\nОснование не подтверждено:\n- «LLM-1»\.decodeTps = 60, а замеры дают 2: калибровка не подтверждается\.\n- «LLM-1»\.batchPenalty = 2, а замеры дают 0: калибровка не подтверждается\.\n\nИтог: кейс НЕ держится\.\n$/);
});

// The public synthetic counterexample of docs/MODEL.md: a calibrated gateway claims validated evidence next to proof
// files that do not substantiate it. Each sample fails both case run and case check with a reason and exit code 1.
test('the command line refuses unproven validated evidence in both languages; an empty backtest stays an input error', () => {
  const root = tmp(), c = path.join(root, 'cases', 'one'), f = path.join(c, 'scenario.json');
  fs.mkdirSync(c, { recursive: true });
  fs.copyFileSync(path.join(repo, 'scenarios', 'gateway.json'), f);
  fs.copyFileSync(path.join(repo, 'examples', 'observed-node.json'), path.join(c, 'node.json'));
  assert.equal(run(['calibrate', '--obs', path.join(c, 'node.json'), '--apply', f]).code, 0);
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), basis: 'validated' }));
  const perHour = JSON.parse(run(['run', f, '--duration', '60', '--warmup', '0', '--seed', '1', '--seeds', '1', '--json']).out).mean.perHour;
  const good = JSON.stringify({ metrics: { perHour } }), node = fs.readFileSync(path.join(c, 'node.json'), 'utf8');
  const sample = (cal, obs, selector = '@llm') => {
    fs.writeFileSync(path.join(c, 'cal.json'), cal); fs.writeFileSync(path.join(c, 'observed.json'), obs);
    fs.writeFileSync(path.join(c, 'case.json'), JSON.stringify({ title: 'Proof', question: 'Usable?', scenario: 'scenario.json',
      run: { duration: '60', warmup: '0', seed: 1, seeds: 1 }, calibration: { node: selector, obs: 'cal.json' }, observed: 'observed.json' }));
    const one = run(['case', 'run', c, '--json']), all = run(['case', 'check', path.join(root, 'cases'), '--json']);
    return { run: one.code, check: all.code, ok: JSON.parse(one.out).ok, proof: JSON.parse(one.out).proof };
  };
  assert.deepEqual(sample(node, good), { run: 0, check: 0, ok: true, proof: [] });
  const refused = {
    'missing calibration': ['{}', good, '@llm', /^The calibration file has no decode or prefill measurements to fit model fields\. Calibration is unconfirmed\.$/],
    'missing observed': [node, '{}', '@llm', /^The observed file has neither known metrics nor replica windows to compare with the model\.$/],
    'unknown metric': [node, '{"metrics":{"extra_guess":1}}', '@llm', /neither known metrics/],
    'config only': ['{"costHour":0}', good, '@llm', /no decode or prefill measurements/],
    'wrong family': [node, good, '@gateway', /^LLM gateway\.decodeTps is missing, but measurements give 65\.98\. Calibration is unconfirmed\.$/],
    'no nodes': [node, good, 'LLM-9', /^Calibration selector LLM-9 matches no nodes\. Calibration is unconfirmed\.$/],
    'negative overflow': [node, '{"metrics":{"perHour":-1e999}}', '@llm', /exceeds 15 %/],
    'positive overflow': [node, '{"metrics":{"perHour":1e999}}', '@llm', /exceeds 15 %/],
    'prefill fit overflow': [JSON.stringify(PREFILL_OVERFLOW), good, '@llm', /^Measurements give prefillTps = Infinity, which is not a finite number\. Calibration is unconfirmed\.$/],
    'decode fit overflow': [JSON.stringify(DECODE_OVERFLOW), good, '@llm', /^Measurements give decodeTps = Infinity, which is not a finite number\. Calibration is unconfirmed\.$/],
  };
  for (const [name, [cal, obs, selector, reason]] of Object.entries(refused)) {
    const r = sample(cal, obs, selector);
    assert.deepEqual([r.run, r.check, r.ok], [1, 1, false], name);
    assert.ok(r.proof.some((x) => reason.test(x)), `${name}: ${JSON.stringify(r.proof)}`);
  }
  sample('{}', '{"metrics":{"extra_guess":1}}');
  const ru = run(['case', 'run', c], { lang: 'ru' });
  assert.equal(ru.code, 1);
  assert.match(ru.out, /\nОснование не подтверждено:\n- В файле калибровки нет замеров decode или prefill для подгонки полей модели: калибровка не подтверждается\.\n- В файле факта нет ни известных метрик, ни окон реплик для сверки с моделью\.\n\nИтог: кейс НЕ держится\.\n$/);
  sample(node, good, 'LLM-9');
  assert.match(run(['case', 'run', c], { lang: 'ru' }).out, /\n- Селектор калибровки LLM-9 не выбирает ни одной ноды: калибровка не подтверждается\.\n/);
  sample(node, good, '@gateway');
  assert.match(run(['case', 'run', c], { lang: 'ru' }).out, /\n- У «LLM gateway» нет поля decodeTps, а замеры дают 65\.98: калибровка не подтверждается\.\n/);
  sample(JSON.stringify(PREFILL_OVERFLOW), good);
  assert.match(run(['case', 'run', c], { lang: 'ru' }).out, /\nОснование не подтверждено:\n- Замеры дают prefillTps = Infinity — это не конечное число: калибровка не подтверждается\.\n\nИтог: кейс НЕ держится\.\n$/);
  const before = fs.readFileSync(f), empty = path.join(root, 'empty.json');
  fs.writeFileSync(empty, '{}');
  const bt = run(['backtest', f, '--obs', empty, '--seeds', '1', '--mark']);
  assert.equal(bt.code, 2); assert.match(bt.err, /no known metrics/);
  assert.deepEqual(fs.readFileSync(f), before);
});

test('a mark written by the command line carries the current UTC date', () => {
  const dir = tmp(), f = path.join(dir, 'scenario.json'), obs = path.join(dir, 'obs.json');
  fs.copyFileSync(path.join(repo, 'scenarios', 'gateway.json'), f);
  assert.equal(run(['calibrate', '--obs', path.join(repo, 'examples', 'observed-node.json'), '--apply', f]).code, 0);
  fs.writeFileSync(obs, JSON.stringify({ metrics: { ttft95: 0.149, okShare: 100 } }));
  const r = run(['backtest', f, '--obs', obs, '--seeds', '1', '--duration', '120', '--mark'], { cwd: dir });
  assert.equal(r.code, 0, r.err);
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(doc.basis, 'validated', r.out);
  assert.match(doc.basisNote, new RegExp(`^Validated on ${new Date().toISOString().slice(0, 10)} against obs\\.json, worst error \\d+ %$`));
});

// Evidence stays portable like the operations it builds on, and the case runner is the only module above both.
test('evidence modules depend only on the engine facades, replicas, the catalog and the measured run, and ship in the package', () => {
  const allowed = new Set(['../sim.js', '../types.js', '../replicas.js', '../metrics/catalog.js', '../experiments/run.js', '../experiments/variants.js']);
  const dir = path.join(repo, 'evidence');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [, spec] of text.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) assert.ok(allowed.has(spec) || /^\.\/[\w-]+\.js$/.test(spec), `${file} requires ${spec}`);
    assert.doesNotMatch(text, /\bprocess\.|\bconsole\./, file);
  }
  const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const packed = new Set(files.map((f) => f.path));
  for (const f of ['evidence/calibration.js', 'evidence/backtest.js', 'experiments/cases.js', 'cli/case-files.js']) assert.ok(packed.has(f), f);
});

function near(actual, expected, tolerance, what) { assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} is not within ${tolerance} of ${expected}`); }

// Validated evidence holds for the scenario as measured: any override that changes it, a pool size, traffic or an
// injected failure takes the run out of that scope. Calibrated evidence is a node fit and drops only when an override
// changes a calibration field.
test('an override or an --event takes a validated scenario to assumed; calibrated keeps its fit outside calibration fields', () => {
  const dir = tmp(), gateway = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8'));
  const write = (name, basis) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify({ ...gateway, basis })); return f; };
  const validated = write('validated.json', 'validated'), calibrated = write('calibrated.json', 'calibrated');
  const SHORT = ['--duration', '10', '--warmup', '0', '--seed', '1', '--seeds', '1', '--json'];
  const basis = (file, ...args) => { const r = run(['run', file, ...args, ...SHORT]); assert.equal(r.code, 0, r.err); return JSON.parse(r.out).basis; };
  assert.equal(basis(validated), 'validated');
  for (const args of [['--set', '@llm.cacheK=1'], ['--set', 'traffic=2'], ['--set', 'pool:@llm=4'], ['--set', '@router.strategy=rr'], ['--set', 'cfg.thr=80'], ['--event', '0:kill:LLM-2']])
    assert.equal(basis(validated, ...args), 'assumed', args.join(' '));
  for (const args of [['--set', '@llm.cacheK=400'], ['--set', 'traffic=1'], ['--set', 'pool:@llm=3']])
    assert.equal(basis(validated, ...args), 'validated', `${args.join(' ')} changes nothing`);
  assert.equal(basis(calibrated, '--set', 'traffic=2'), 'calibrated');
  assert.equal(basis(calibrated, '--event', '0:kill:LLM-2'), 'calibrated');
  assert.equal(basis(calibrated, '--set', '@llm.decodeTps=30'), 'assumed');

  const compare = JSON.parse(run(['compare', validated, '--set-b', 'traffic=2', ...SHORT]).out);
  assert.equal(compare.basis, 'assumed');
  assert.equal(JSON.parse(run(['compare', validated, '--set-b', '@router.strategy=affinity', ...SHORT]).out).basis, 'validated', 'both sides as measured');
  assert.equal(JSON.parse(run(['compare', validated, '--set', '@router.strategy=rr', '--set-b', '@router.strategy=least', ...SHORT]).out).basis, 'assumed', 'neither side as measured');
  assert.equal(JSON.parse(run(['compare', validated, '--set-b', '@router.strategy=rr', '--event', '0:kill:LLM-2', ...SHORT]).out).basis, 'assumed');
  const sweep = (...args) => JSON.parse(run(['sweep', validated, ...args, '--metrics', 'okShare', ...SHORT]).out).basis;
  assert.equal(sweep('--vary', 'traffic=1,2'), 'assumed');
  assert.equal(sweep('--vary', 'traffic=1'), 'validated');
  assert.equal(sweep('--vary', 'traffic=1', '--event', '0:kill:LLM-2'), 'assumed');
  assert.match(run(['run', validated, '--set', 'traffic=2', ...SHORT.slice(0, -1)]).out, /Evidence: assumed\..*The file specified "validated", but this run modified the scenario\./);
});

// Capacity reaches its answer through other traffic and pool sizes: a validated file stays validated only when every run
// was the scenario as measured. A backtest with an injected failure neither keeps validated nor writes the mark, and a
// mixed comparison prints the same basis it reports in JSON.
test('capacity searches, backtest --event and mixed compare never claim validated beyond the scenario as measured', () => {
  const dir = tmp(), gateway = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8'));
  const write = (name, extra) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify({ ...gateway, ...extra })); return f; };
  const validated = write('validated.json', { basis: 'validated', basisNote: 'Checked by hand' });
  const SHORT = ['--duration', '10', '--warmup', '0', '--seed', '1', '--seeds', '1'];
  const cap = (...args) => { const r = run(['capacity', validated, ...args, ...SHORT]); assert.equal(r.code, 0, r.err); return r.out; };
  const basis = (...args) => JSON.parse(cap(...args, '--json')).basis, agent = (...args) => JSON.parse(cap(...args, '--format', 'agent-v1')).basis;
  for (const args of [['--slo', 'ttft95<=1.5'], ['--find', 'nodes', '--slo', 'ttft95<=1.5'], ['--find', 'nodes', '--traffic', '4', '--slo', 'ttft95<=1.5'],
    ['--find', 'nodes', '--node-range', '3:3', '--slo', 'okShare>=0', '--event', '0:kill:LLM-2']]) {
    assert.equal(basis(...args), 'assumed', args.join(' '));
    assert.equal(agent(...args), 'assumed', `agent-v1 ${args.join(' ')}`);
    assert.match(cap(...args), /Evidence: assumed\..*The file specified "validated", but this run modified the scenario\./, args.join(' '));
  }
  assert.equal(basis('--find', 'nodes', '--node-range', '3:3', '--slo', 'okShare>=0'), 'validated', 'only the measured pool at 1×');
  assert.equal(agent('--find', 'nodes', '--node-range', '3:3', '--slo', 'okShare>=0'), 'validated', 'agent-v1: only the measured pool at 1×');

  const calibrated = write('calibrated.json', { basis: 'calibrated', basisNote: 'Fitted' });
  const mixed = run(['compare', validated, calibrated, ...SHORT]);
  assert.equal(JSON.parse(run(['compare', validated, calibrated, ...SHORT, '--json']).out).basis, 'assumed');
  assert.match(mixed.out, /^Evidence: assumed\./m);
  assert.doesNotMatch(mixed.out, /Evidence: validated|Checked by hand|Fitted/);

  const obs = path.join(dir, 'obs.json'), mark = path.join(dir, 'mark.json');
  fs.copyFileSync(path.join(repo, 'scenarios', 'gateway.json'), mark);
  assert.equal(run(['calibrate', '--obs', path.join(repo, 'examples', 'observed-node.json'), '--apply', mark]).code, 0);
  fs.writeFileSync(obs, JSON.stringify({ metrics: { ttft95: 0.149, okShare: 100 } }));
  const before = fs.readFileSync(mark, 'utf8');
  for (const lang of ['en', 'ru']) {
    const r = run(['backtest', mark, '--obs', obs, '--seeds', '1', '--duration', '120', '--event', '100:kill:LLM-2', '--mark'], { cwd: dir, lang });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, lang === 'en' ? /Validation skipped: the run injected --event failures absent from the file\./ : /Метку не ставлю: в сверку добавлены события --event, а в файле их нет\./);
  }
  assert.equal(fs.readFileSync(mark, 'utf8'), before, 'the file keeps its calibrated evidence');
  assert.deepEqual(proposeMark({ basis: 'calibrated' }, { metrics: { ttft95: {} }, worst: 0 }, [], [{ t: 1 }]), { allowed: false, reason: 'events' });
  const bt = JSON.parse(run(['backtest', validated, '--obs', obs, '--seeds', '1', '--duration', '20', '--event', '10:kill:LLM-2', '--json']).out);
  assert.equal(bt.basis, 'assumed');
});
