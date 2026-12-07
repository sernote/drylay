'use strict';
// Gateway per-attempt timeout, rolling retry budget, and configurable retry backoff.
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { Sim, STEP } = require('../sim.js');
const T = require('../types.js');
const { sanitize } = T;

const N = (id, type, p = {}, y = 0) => ({ id, type, name: id, x: 0, y, p: { ...T.defaults(type), ...p } });
const graph = (nodes, edges) => ({ dir: 'h', cfg: { thr: 75 }, nodes, edges: edges.map(([from, to], i) => ({ id: 'e' + i, from, to })) });
const steps = (sim, n) => { for (let i = 0; i < n; i++) sim.step(STEP); return sim; };
const ingressReq = (id, over = {}) => ({ id, src: 'c', prefix: 0, session: null, prompt: 1000, shared: 600, out: 20, tpot: null, tft: null, dead: false, closed: false, ...over });

test('gateway exposes attemptTimeout, retryBudget and retryBackoffMs as advanced fields with backward-compatible defaults and bounds', () => {
  const fields = Object.fromEntries(T.TYPES.gateway.fields.map((f) => [f.k, f]));
  for (const k of ['attemptTimeout', 'retryBudget', 'retryBackoffMs']) {
    assert.ok(fields[k], `${k} field exists`);
    assert.equal(fields[k].advanced, true, `${k} is marked advanced`);
  }
  assert.deepEqual(T.defaults('gateway'), {
    ms: 5,
    limit: 0,
    retries: 1,
    attemptTimeout: 0,
    retryBudget: 0,
    retryBackoffMs: 50,
  });

  const clean = sanitize({
    nodes: [N('g', 'gateway', { attemptTimeout: -2, retryBudget: 150, retryBackoffMs: -10 })],
    edges: [],
  }).nodes[0].p;
  assert.deepEqual([clean.attemptTimeout, clean.retryBudget, clean.retryBackoffMs], [0, 100, 0]);

  const low = sanitize({
    nodes: [N('g', 'gateway', { attemptTimeout: 1.5, retryBudget: -5, retryBackoffMs: 120 })],
    edges: [],
  }).nodes[0].p;
  assert.deepEqual([low.attemptTimeout, low.retryBudget, low.retryBackoffMs], [1.5, 0, 120]);
});

test('gateway defaults and raw legacy params without retryBackoffMs preserve exact legacy behavior and RNG stream', () => {
  const run = (gwNode) => {
    const g = graph([
      N('c', 'source', { rps: 15, prompt: 800, sharedPct: 50, out: 30, timeout: 5 }),
      gwNode,
      N('a', 'api', { ttftMs: 80, tps: 100, limit: 8 }, 20),
    ], [['c', 'g'], ['g', 'a']]);
    const sim = new Sim(g, 7);
    steps(sim, 1000);
    return { summary: sim.summary(75, true), next: sim.rand(), aIn: sim.R('a').nIn };
  };
  const explicit = run(N('g', 'gateway', { ms: 5, limit: 0, retries: 2, attemptTimeout: 0, retryBudget: 0, retryBackoffMs: 50 }, 10));
  const rawLegacy = run({ id: 'g', type: 'gateway', name: 'g', x: 0, y: 10, p: { ms: 5, limit: 0, retries: 2 } });
  assert.deepEqual(rawLegacy, explicit);
});

test('retryBackoffMs controls exponential retry backoff timing', () => {
  // Upstream is killed at t=0 and restored at t=0.20s. Gateway backoff sums:
  // - retryBackoffMs=50: retry 1 at 50ms (fails), retry 2 at 50+100=150ms (fails before 0.20s restore).
  // - retryBackoffMs=100: retry 1 at 100ms (fails), retry 2 at 100+200=300ms (succeeds after 0.20s restore).
  // - retryBackoffMs=0, retries=1: retry occurs immediately after failure.
  const runWith = (retryBackoffMs, retries = 2) => {
    const g = graph([
      N('g', 'gateway', { ms: 0, retries, retryBackoffMs }),
      N('a', 'api', { ttftMs: 20, tps: 200 }, 10),
    ], [['g', 'a']]);
    const sim = new Sim(g, 1);
    const log = [];
    sim.kill('a');
    sim.call('g', ingressReq(0), (ok, err) => log.push([sim.t, ok, err ?? null]));
    steps(sim, 20); // t = 0.20s
    sim.restore('a');
    steps(sim, 100);
    return { log, aIn: sim.R('a').nIn };
  };

  const b50 = runWith(50);
  assert.equal(b50.log[0][1], false);
  assert.equal(b50.log[0][2], 'down');
  assert.ok(b50.log[0][0] < 0.20, '50+100ms finishes before 0.20s restore');

  const b100 = runWith(100);
  assert.equal(b100.log[0][1], true, '100+200ms reaches restored API after 0.20s');
  assert.ok(b100.log[0][0] >= 0.30, 'exponential delay 100+200ms applied');

  const b0 = runWith(0, 1);
  assert.equal(b0.aIn, 2);
  assert.ok(b0.log[0][0] < 0.02, 'zero backoff retries immediately');
});

test('attemptTimeout cancels a stalled API/queued-service attempt, frees capacity, and succeeds on retry while client is alive', () => {
  // 1. Active API slot freed on next step() after attemptTimeout fires, then retry succeeds
  const gApi = graph([
    N('g', 'gateway', { ms: 0, retries: 2, attemptTimeout: 0.5, retryBackoffMs: 50 }),
    N('a', 'api', { ttftMs: 200, tps: 100 }, 10),
  ], [['g', 'a']]);
  const sim = new Sim(gApi, 1);
  sim.setSlow('a', true); // ~1.2s > 0.5s attemptTimeout
  const req = ingressReq(0);
  const log = [];
  sim.call('g', req, (ok, err) => log.push([sim.t, ok, err ?? null]));
  steps(sim, 52); // t = 0.52s: attempt 0 timed out at ~0.501s; retry waits 50ms backoff
  assert.equal(req.dead, false, 'client request stays alive during gateway retry');
  assert.equal(log.length, 0, 'gateway has not returned failure while retrying');
  assert.equal(sim.R('a').busy, 0, 'cancelled upstream API busy slot is freed');

  sim.setSlow('a', false); // ~0.4s < 0.5s attemptTimeout
  steps(sim, 150);
  assert.deepEqual(log.map(([, ok, err]) => [ok, err]), [[true, null]], 'API retry succeeds after recovery');
  const gSvc = graph([
    N('g', 'gateway', { ms: 0, retries: 2, attemptTimeout: 0.6, retryBackoffMs: 50 }),
    N('s', 'service', { conc: 2, ms: 300, queueMax: 10 }, 10),
  ], [['g', 's']]);
  const simS = new Sim(gSvc, 1);
  simS.setSlow('s', true); // 300ms * 3 = 900ms > 600ms attemptTimeout
  const reqS = ingressReq(1);
  const logS = [];
  simS.call('g', reqS, (ok, err) => logS.push([simS.t, ok, err ?? null]));
  steps(simS, 62);
  assert.equal(reqS.dead, false);
  assert.equal(logS.length, 0);
  simS.setSlow('s', false); // 300ms < 600ms
  steps(simS, 150);
  assert.equal(logS.length, 1);
  assert.equal(logS[0][1], true, 'retry succeeds after upstream recovers');
  assert.equal(logS[0][2], null);
  assert.equal(simS.R('s').nIn, 2, 'initial stalled attempt + 1 successful retry');
});

test('attemptTimeout frees an active LLM generation slot when upstream decode exceeds attemptTimeout', () => {
  const g = graph([
    N('g', 'gateway', { ms: 0, retries: 0, attemptTimeout: 0.3 }),
    N('l', 'llm', { gpus: 1, maxSeqs: 1, prefillTps: 10000, decodeTps: 10, queueMax: 10, loadS: 0 }, 10),
  ], [['g', 'l']]);
  const sim = new Sim(g, 1);
  const req = ingressReq(0, { out: 40 }); // 4s decode >> 0.3s attemptTimeout
  const log = [];
  sim.call('g', req, (ok, err) => log.push([sim.t, ok, err ?? null]));
  steps(sim, 35); // t = 0.35s
  assert.equal(log.length, 1);
  assert.deepEqual([log[0][1], log[0][2]], [false, 'timeout']);
  assert.ok(log[0][0] < 0.35, 'returned on attemptTimeout rather than waiting 4s');
  assert.equal(sim.R('l').active.length, 0, 'timed-out LLM generation slot is released');
});

test('attemptTimeout stops retrying as soon as the client request dies (req.dead)', () => {
  // Case A: client times out mid-attempt 1
  const gA = graph([
    N('c', 'source', { rps: 0, timeout: 0.7 }),
    N('g', 'gateway', { ms: 0, retries: 5, attemptTimeout: 0.5, retryBackoffMs: 50 }, 10),
    N('s', 'service', { conc: 10, ms: 2000 }, 20),
  ], [['c', 'g'], ['g', 's']]);
  const simA = new Sim(gA, 1);
  const req = ingressReq(0);
  const fin = simA.ctx.arrive(simA.node('c'), req);
  simA.ctx.after(0.7, () => { if (!req.closed) { req.dead = true; req.deadAt = simA.ctx.now(); fin(false, 'timeout'); } });
  simA.call('g', req, fin);
  steps(simA, 250);
  assert.equal(simA.R('s').nIn, 2, 'only attempt 0 (t=0) and attempt 1 (t=0.55) called upstream before 0.7s client timeout');
  assert.equal(simA.summary().errs.timeout, 1);

  // Case B: client times out during retry backoff delay (no redundant retry after backoff)
  const gB = graph([
    N('c', 'source', { rps: 0, timeout: 0.5 }),
    N('g', 'gateway', { ms: 0, retries: 3, attemptTimeout: 0.3, retryBackoffMs: 400 }, 10),
    N('s', 'service', { conc: 10, ms: 2000 }, 20),
  ], [['c', 'g'], ['g', 's']]);
  const simB = new Sim(gB, 1);
  const reqB = ingressReq(1);
  const finB = simB.ctx.arrive(simB.node('c'), reqB);
  simB.ctx.after(0.5, () => { if (!reqB.closed) { reqB.dead = true; reqB.deadAt = simB.ctx.now(); finB(false, 'timeout'); } });
  simB.call('g', reqB, finB);
  steps(simB, 150);
  assert.equal(simB.R('s').nIn, 1, 'backoff retry does not fire after client died at t=0.5s');
});

test('attemptTimeout preserves once-per-request classifier prefix cut and isolates aborted agent mutations and metrics', () => {
  // 1. Gateway -> Classifier (trim 50%) -> Slow Service: attempt 0 trims shared prefix then times out in service; attempt 1 keeps trimmed state
  const g1 = graph([
    N('g', 'gateway', { ms: 0, retries: 1, attemptTimeout: 0.4, retryBackoffMs: 50 }),
    N('k', 'classifier', { ms: 0, resolvePct: 0, trimPct: 50 }, 10),
    N('s', 'service', { conc: 1, ms: 200 }, 20),
  ], [['g', 'k'], ['k', 's']]);
  const sim1 = new Sim(g1, 1);
  sim1.setSlow('s', true); // 600ms > 400ms
  const r1 = ingressReq(0);
  const log1 = [];
  sim1.call('g', r1, (ok, err) => log1.push([ok, err ?? null]));
  steps(sim1, 42);
  sim1.setSlow('s', false);
  steps(sim1, 100);
  assert.deepEqual(log1, [[true, null]]);
  assert.deepEqual([r1.prompt, r1.shared, r1.trimmed], [700, 300, true]);

  // 2. Gateway -> Agent -> API (slow initially, recovers): aborted attempt's agent prompt growth and first-token time must not leak into final request
  const g2 = graph([
    N('g', 'gateway', { ms: 0, retries: 1, attemptTimeout: 0.4, retryBackoffMs: 50 }),
    N('ag', 'agent', { steps: 3, stepOut: 50, toolTokens: 500, ms: 10 }, 10),
    N('a', 'api', { ttftMs: 40, tps: 500 }, 20),
  ], [['g', 'ag'], ['ag', 'a']]);
  const sim2 = new Sim(g2, 1);
  sim2.setSlow('a', true); // each API call takes ~300ms + decode -> total > 400ms across 3 agent steps
  const r2 = ingressReq(1, { prompt: 200, shared: 0, out: 10 });
  const log2 = [];
  sim2.call('g', r2, (ok, err) => log2.push([sim2.t, ok, err ?? null]));
  steps(sim2, 42);
  sim2.setSlow('a', false);
  steps(sim2, 300);
  assert.equal(log2.length, 1);
  assert.equal(log2[0][1], true);
  assert.ok(r2.tft >= 0.45, `final ttft (${r2.tft}) belongs to retry attempt (>=0.45s), not aborted attempt 0`);
  assert.equal(r2.prompt, 200 + 2 * (50 + 500), 'agent context on retry starts clean from 200, not polluted by timed-out attempt 0');
});

test('non-retryable downstream errors (429, blocked, kv_oom) are never retried even when attemptTimeout is enabled', () => {
  for (const [nodeType, nodeParams, errCode] of [
    ['gateway', { ms: 0, limit: 1, retries: 0 }, '429'],
    ['guardrails', { conc: 10, ms: 10, blockPct: 100 }, 'blocked'],
    ['llm', { cacheK: 1, loadS: 0 }, 'kv_oom'],
  ]) {
    const g = graph([
      N('g', 'gateway', { ms: 0, retries: 3, attemptTimeout: 5 }),
      N('u', nodeType, nodeParams, 10),
    ], [['g', 'u']]);
    const sim = new Sim(g, 1);
    const results = [];
    const req0 = ingressReq(0, { prompt: nodeType === 'llm' ? 2000 : 100, out: 20 });
    const req1 = ingressReq(1, { prompt: nodeType === 'llm' ? 2000 : 100, out: 20 });
    sim.call('g', req0, (ok, err) => results.push([ok, err]));
    if (nodeType === 'gateway') sim.call('g', req1, (ok, err) => results.push([ok, err]));
    steps(sim, 100);
    assert.ok(results.some(([ok, err]) => !ok && err === errCode), `${errCode} returned`);
    assert.equal(sim.R('g').cRetry, 0, `${errCode} must trigger 0 retries`);
  }
});

test('retryBudget caps retries as a percentage of incoming requests within the rolling window and recovers afterward', () => {
  const g = graph([
    N('g', 'gateway', { ms: 0, retries: 3, retryBudget: 20, retryBackoffMs: 10 }),
    N('a', 'api', { ttftMs: 10, tps: 200 }, 10),
  ], [['g', 'a']]);
  const sim = new Sim(g, 1);
  sim.kill('a');
  const firstBatch = [];
  for (let i = 0; i < 10; i++) sim.call('g', ingressReq(i), (ok, err) => firstBatch.push([ok, err]));
  steps(sim, 50); // t = 0.50s
  assert.equal(firstBatch.length, 10);
  assert.ok(firstBatch.every(([ok, err]) => !ok && err === 'down'));
  assert.equal(sim.R('a').nIn, 12, '10 initial attempts + at most 2 retries (20% of 10)');
  assert.equal(sim.R('g').cRetry, 2);

  // Advance past the 10s rolling window and send 10 new requests: budget refills for the new window
  steps(sim, 1050); // t = 11.00s
  const nInBefore = sim.R('a').nIn;
  for (let i = 10; i < 20; i++) sim.call('g', ingressReq(i), () => {});
  steps(sim, 50);
  assert.equal(sim.R('a').nIn - nInBefore, 12, 'rolling window resets cleanly after >10s, allowing 2 retries for the next 10 arrivals');
});

test('gateway 429 rate-limited rejections do not expand retryBudget for admitted upstream requests', () => {
  const g = graph([
    N('g', 'gateway', { ms: 0, limit: 5, retries: 3, retryBudget: 20, retryBackoffMs: 10 }),
    N('a', 'api', { ttftMs: 10, tps: 200 }, 10),
  ], [['g', 'a']]);
  const sim = new Sim(g, 1);
  sim.kill('a');
  let n429 = 0;
  for (let i = 0; i < 20; i++) sim.call('g', ingressReq(i), (_ok, err) => { if (err === '429') n429++; });
  steps(sim, 50);
  assert.equal(n429, 15, '15 out of 20 requests rejected at gateway 429');
  assert.equal(sim.R('g').cRetry, 1, 'only 5 admitted requests fund budget: 20% of 5 = 1 retry');
  assert.equal(sim.R('a').nIn, 6, '5 initial admitted + 1 retry');
});

test('retryBudget caps attemptTimeout-triggered retry amplification under temporary overload', () => {
  const runScenario = (retryBudget) => {
    const g = graph([
      N('c', 'source', { rps: 10, prompt: 400, sharedPct: 0, out: 30, timeout: 10 }),
      N('g', 'gateway', { ms: 5, retries: 3, attemptTimeout: 0.8, retryBudget, retryBackoffMs: 50 }, 10),
      N('l', 'llm', { gpus: 1, maxSeqs: 4, prefillTps: 4000, decodeTps: 60, queueMax: 16, loadS: 0 }, 20),
    ], [['c', 'g'], ['g', 'l']]);
    const sim = new Sim(g, 7);
    steps(sim, 1000); // 10s healthy traffic fills rolling window
    sim.setSlow('l', true); // 12s slowdown pushes attempts past 0.8s attemptTimeout
    steps(sim, 1200);
    sim.setSlow('l', false);
    steps(sim, 1500);
    return { s: sim.summary(75, true), llmIn: sim.R('l').nIn };
  };

  const uncapped = runScenario(0);
  const capped = runScenario(20);
  assert.ok(capped.llmIn < uncapped.llmIn * 0.65, `expected capped LLM calls (${capped.llmIn}) << uncapped (${uncapped.llmIn})`);
  assert.ok(capped.s.okShare > uncapped.s.okShare, `expected capped okShare (${capped.s.okShare}) > uncapped (${uncapped.s.okShare})`);
});

test('1-slot service and 1-slot LLM release cancelled attempts before retry admission (no self-inflicted queue_full)', () => {
  // 1. One-slot service with queueMax=0: attempt 0 times out at 50ms, retry at 60ms is admitted (not queue_full)
  const gSvc = graph([
    N('g', 'gateway', { ms: 0, retries: 1, attemptTimeout: 0.05, retryBackoffMs: 10 }),
    N('s', 'service', { conc: 1, ms: 500, queueMax: 0 }, 10),
  ], [['g', 's']]);
  const simS = new Sim(gSvc, 1);
  const logS = [];
  simS.call('g', ingressReq(0), (ok, err) => logS.push([simS.t, ok, err ?? null]));
  steps(simS, 100);
  assert.equal(simS.R('s').nIn, 2, 'retry reached service');
  assert.equal(logS.length, 1);
  assert.equal(logS[0][2], 'timeout', 'failed due to second attemptTimeout, not queue_full');
  assert.equal(simS.R('s').busy, 0, 'cancelled service slot released and late timer callback is harmless');

  // 2. One-slot LLM with queueMax=0 and retryBackoffMs=0: retry arrives before next step() and is admitted
  const gLlm = graph([
    N('g', 'gateway', { ms: 0, retries: 1, attemptTimeout: 0.024, retryBackoffMs: 0 }),
    N('l', 'llm', { maxSeqs: 1, queueMax: 0, prefillTps: 10000, decodeTps: 10, loadS: 0 }, 10),
  ], [['g', 'l']]);
  const simL = new Sim(gLlm, 1);
  const logL = [];
  simL.call('g', ingressReq(1, { out: 40 }), (ok, err) => logL.push([simL.t, ok, err ?? null]));
  steps(simL, 20);
  assert.equal(simL.R('l').nIn, 2);
  assert.equal(logL.length, 1);
  assert.equal(logL[0][2], 'timeout', 'retry was admitted on freed slot instead of failing with queue_full');
  assert.equal(simL.R('l').active.length, 0);
});

test('retryBudget is enforced at dispatch time across window boundaries and never charged for dead clients', () => {
  // 1. Backoff crosses the 10s rolling window: 0 arrivals in preceding 10s => 0 retries dispatched
  const gWin = graph([
    N('g', 'gateway', { ms: 0, retries: 1, retryBudget: 20, retryBackoffMs: 11000 }),
    N('a', 'api', { ttftMs: 10, tps: 200 }, 10),
  ], [['g', 'a']]);
  const simW = new Sim(gWin, 1);
  simW.kill('a');
  for (let i = 0; i < 10; i++) simW.call('g', ingressReq(i), () => {});
  steps(simW, 1200); // 12 s
  assert.equal(simW.R('a').nIn, 10, 'no retries dispatched after 11s backoff when 10s window has 0 arrivals');

  // 2. Client dying during backoff consumes neither cRetry nor retryBudget
  const gDead = graph([
    N('g', 'gateway', { ms: 0, retries: 1, retryBudget: 20, retryBackoffMs: 200 }),
    N('a', 'api', { ttftMs: 10, tps: 200 }, 10),
  ], [['g', 'a']]);
  const simD = new Sim(gDead, 1);
  simD.kill('a');
  const reqs = [];
  for (let i = 0; i < 5; i++) {
    const req = ingressReq(i);
    reqs.push(req);
    simD.call('g', req, () => {});
  }
  steps(simD, 5); // t = 0.05s: all 5 failed attempt 0 and are waiting 200ms backoff
  reqs[0].dead = true; reqs[0].deadAt = simD.t;
  steps(simD, 30); // t = 0.35s: dispatch runs at ~0.202s
  assert.equal(simD.R('g').cRetry, 1, 'live request gets the 1 budget slot; dead request does not consume it');
  assert.equal(simD.R('a').nIn, 6);
});

test('a later client timeout does not move an earlier attemptTimeout deadAt forward on API token billing', () => {
  const g = graph([
    N('g', 'gateway', { ms: 0, retries: 0, attemptTimeout: 0.017 }),
    N('a', 'api', { ttftMs: 0, tps: 100 }, 10),
  ], [['g', 'a']]);
  const sim = new Sim(g, 1);
  const req = ingressReq(0, { out: 50 });
  sim.call('g', req, () => {});
  sim.ctx.after(0.019, () => { req.dead = true; req.deadAt = 0.019; });
  steps(sim, 5);
  // API starts generation at t = 0.002 (2 hops of 1ms: g + a), attempt cancels at 0.018 (0.001 + 0.017), client dies at 0.019
  assert.ok(sim.R('a').tOut <= 1.65, `expected billed output tokens <= 1.65 (at attempt cancellation), got ${sim.R('a').tOut}`);
});

test('cancelled classifier and cache attempts record zero hits and forward nothing', () => {
  for (const [type, p] of [['classifier', { ms: 150, resolvePct: 100 }], ['cache', { ms: 150, hitPct: 100 }]]) {
    const g = graph([
      N('g', 'gateway', { ms: 0, retries: 0, attemptTimeout: 0.025 }),
      N('u', type, p, 10),
    ], [['g', 'u']]);
    const sim = new Sim(g, 1);
    const log = [];
    sim.call('g', ingressReq(0), (ok, err) => log.push([ok, err]));
    steps(sim, 30);
    assert.deepEqual(log, [[false, 'timeout']]);
    assert.equal(sim.R('u').cHit, 0, `${type} must not record a hit after attempt cancellation`);
  }
});

test('enabling retryBudget live mid-run uses arrivals already recorded in the rolling window', () => {
  const g = graph([
    N('g', 'gateway', { ms: 0, retries: 1, retryBudget: 0, retryBackoffMs: 50 }),
    N('a', 'api', { ttftMs: 100, tps: 200 }, 10),
  ], [['g', 'a']]);
  const sim = new Sim(g, 1);
  for (let i = 0; i < 10; i++) sim.call('g', ingressReq(i), () => {});
  steps(sim, 1); // 10 arrivals admitted while retryBudget was 0
  sim.node('g').p.retryBudget = 20;
  sim.kill('a');
  steps(sim, 30);
  assert.equal(sim.R('g').cRetry, 2, '20% of the 10 prior arrivals are available immediately after live enable');
});
