'use strict';
// One experiment for the editor, CLI and CI. Nothing here reads a path, clock, DOM or locale.
// A and B start cold for each seed. All samples are kept, including failures after the first miss.
const { getMetric } = require('../metrics/catalog.js');
const { runInChunks, aggregate, metricValue, violations } = require('./run.js');
const { diff, assumptions } = require('./review-diff.js');
const { prepare, scaled, basis } = require('./review-plan.js');

const METRICS = ['ttft95', 'tpot95', 'e2e95', 'okShare', 'perHour', 'perReq', 'peak', 'hit', 'arr'];
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, Number.isFinite(obj[k]) ? obj[k] : null]));
const outcome = (list) => (list.includes('fail') ? 'fail' : list.includes('missing') ? 'missing' : 'pass');

// The margin is in stored units, positive on the safe side. Strict inequalities can fail at margin zero.
function observation(s, goal) {
  const sample = goal.src == null ? s : Object.hasOwn(s.bySource, goal.src) ? s.bySource[goal.src] : null;
  const v = metricValue(s, goal);
  if (!sample?.arr || !(sample.ok + sample.fail) || !Number.isFinite(v)) return { status: 'missing', value: null, margin: null };
  const smaller = goal.op.startsWith('<');
  const met = !violations([goal], s).length;
  // A bound can prove some inequalities but cannot establish a concrete pool size.
  if (goal.k === 'need' && s.needAtLeast && (smaller ? met : !met))
    return { status: 'missing', value: v, margin: null, atLeast: true };
  return {
    status: met ? 'pass' : 'fail',
    value: v,
    margin: smaller ? goal.v - v : v - goal.v,
    ...(goal.k === 'need' && s.needAtLeast ? { atLeast: true } : {}),
  };
}
function summarizeCheck(runs, index) {
  let worst = null,
    missing = 0,
    misses = 0;
  for (const { seed, checks } of runs) {
    const sample = checks[index];
    if (sample.status === 'missing') missing++;
    if (sample.status === 'fail') misses++;
    if (
      !worst ||
      (sample.status === 'fail' && worst.status !== 'fail') ||
      (sample.status === 'missing' && worst.status === 'pass') ||
      (sample.status === worst.status && sample.margin < worst.margin)
    )
      worst = { ...sample, seed };
  }
  const { value, ...rest } = worst;
  const measured = runs.map((r) => r.checks[index]).filter((c) => c.status !== 'missing' && !c.atLeast);
  const mean = measured.length ? measured.reduce((sum, c) => sum + c.value, 0) / measured.length : null;
  return { ...rest, worst: value, misses, missing, mean };
}
function summarize(graph, window, raw, seed, goals, keys) {
  const stats = aggregate(raw);
  const runs = raw.map(({ s }, i) => {
    const checks = goals.map((c) => observation(s, c));
    const violations = checks.flatMap((c, j) => (c.status === 'pass' ? [] : [j]));
    return {
      seed: seed + i,
      status: outcome(checks.map((c) => c.status)),
      checks,
      violations,
      metrics: pick(s, keys),
      completed: s.ok + s.fail,
      ...(goals.some((g) => g.src != null)
        ? { sourceSuccess: goals.map((g) => (g.src == null ? null : (metricValue(s, { src: g.src, k: 'okShare' }) ?? null))) }
        : {}),
      errors: s.errs,
      needAtLeast: s.needAtLeast,
      kvUnfit: !!s.kvUnfit,
      saturated: !!(s.kvUnfit ? s.saturated : s.needAtLeast),
    };
  });
  const checks = goals.map((_, i) => summarizeCheck(runs, i));
  const status = outcome(checks.map((c) => c.status)),
    passed = runs.filter((r) => r.status === 'pass').length;
  return {
    status,
    passed,
    checks,
    basis: basis(graph),
    ...window,
    mean: pick(stats.mean, keys),
    min: pick(stats.min, keys),
    max: pick(stats.max, keys),
    saturated: stats.saturated,
    kvUnfit: stats.kvUnfit,
    needAtLeast: stats.needAtLeast,
    runs,
  };
}

function transition(a, b, matched) {
  if (!matched) return 'different_workloads';
  if (a === 'missing' || b === 'missing') return 'missing';
  if (a === b) return a === 'pass' ? 'both_pass' : 'both_fail';
  return a === 'pass' ? 'regression' : 'fixed';
}
// Latency excludes failures. Compare the same client ID on the same seed, even for clients
// that have no explicit targets. Keep only the largest drop; it never adds a condition.
function successLoss(a, b, clients) {
  let drop = null;
  for (const [i, left] of a.runs.entries()) {
    const right = b.runs[i];
    const consider = (x, y, client) => {
      if (x == null || y == null || y >= x || (drop && x - y <= drop.a - drop.b)) return;
      drop = { seed: right.seed, a: x, b: y, ...(client == null ? {} : { client }) };
    };
    consider(left.metrics.okShare, right.metrics.okShare);
    const target = clients.b[i];
    for (const [id, source] of Object.entries(clients.a[i])) {
      if (Object.hasOwn(target, id)) consider(source.okShare, target[id].okShare, id);
    }
  }
  return drop;
}
function pointOf(slot, a, b, structural, clients) {
  const reasons = new Set(structural);
  if (a.duration !== b.duration || a.warmup !== b.warmup) reasons.add('window');
  if (a.runs.some((r, i) => r.metrics.arr !== b.runs[i].metrics.arr)) reasons.add('arrivals');
  const trafficMatched = !reasons.size;
  const successDrop = successLoss(a, b, clients);
  return {
    load: slot.load,
    required: slot.required,
    a,
    b,
    trafficMatched,
    trafficReasons: [...reasons],
    bothSaturated: a.runs.some((sample, i) => sample.saturated && b.runs[i].saturated),
    ...(successDrop ? { successDrop } : {}),
    transition: successDrop && trafficMatched && b.status === 'pass' ? 'success_drop' : transition(a.status, b.status, trafficMatched),
    checks: b.checks.map((c, i) => transition(a.checks[i].status, c.status, trafficMatched)),
  };
}

// Yield between chunks for cooperative scheduling on the board. At each seed publish progress
// and at each completed pair of series publish the point. Only the final return carries a verdict.
function* reviewSteps(a, b, options, chunk = 64) {
  const { run, goals, sides, slots, budget } = prepare(a, b, options);
  const { changes, trafficReasons } = diff(a, b);
  // A selector by name may silently move to another client when two clients are renamed.
  if (sides.a.some((c, i) => c.src !== sides.b[i].src)) trafficReasons.push('sourceTarget');
  const keys = [...new Set([...METRICS, ...goals.filter((c) => !c.source).map((c) => c.k)])];
  const points = [];
  let done = 0;
  for (const slot of slots) {
    const result = {},
      clients = { a: [], b: [] };
    for (const [id, base] of Object.entries({ a, b })) {
      const g = scaled(base, slot.load),
        window = slot.windows[id],
        runs = [];
      for (let i = 0; i < run.seeds; i++) {
        const seed = run.seed + i;
        const { s } = yield* runInChunks(g, { ...window, seed }, chunk);
        runs.push({ s });
        clients[id].push(s.bySource);
        yield { done: ++done, total: budget.runs, load: slot.load, side: id, seed };
      }
      result[id] = summarize(g, window, runs, run.seed, sides[id], keys);
    }
    const point = pointOf(slot, result.a, result.b, trafficReasons, clients);
    const client = point.successDrop?.client;
    if (client != null) {
      const name = b.nodes.find((n) => n.id === client)?.name;
      if (name && name !== client && a.nodes.some((n) => n.id === client && n.name === name)) point.successDrop.name = name;
    }
    points.push(point);
    yield { done, total: budget.runs, point };
  }
  points.sort((x, y) => x.load - y.load);
  const required = points.filter((p) => p.required);
  const verdict = outcome(required.map((p) => p.b.status));
  const conditions = goals.map((c, i) => ({
    metric: c.k,
    op: c.op,
    threshold: c.v,
    unit: getMetric(c.k).unit,
    ...(c.source ? { source: c.source, sourceIds: { a: sides.a[i].src, b: sides.b[i].src } } : {}),
  }));
  const evidence = (id) => (points.some((p) => p[id].basis === 'assumed') ? 'assumed' : points[0][id].basis);
  return {
    verdict,
    run,
    budget,
    basis: { a: evidence('a'), b: evidence('b') },
    trafficMatched: points.every((p) => p.trafficMatched),
    conditions,
    units: Object.fromEntries(keys.map((k) => [k, getMetric(k).unit])),
    changes,
    assumptions: { a: assumptions(a), b: assumptions(b) },
    points,
  };
}
function review(a, b, options, notify) {
  const job = reviewSteps(a, b, options, Infinity);
  for (;;) {
    const next = job.next();
    if (next.done) return next.value;
    if (notify) notify(next.value);
  }
}
module.exports = { review, reviewSteps, transition };
