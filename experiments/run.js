'use strict';
// A measured run of a prepared graph: the window, the warmup, seeds and events in, the summary of each seed and the
// fold across seeds out. The simulator computes every metric; the catalog says how a metric folds across seeds.
const { Sim, STEP, DAY, kindOf } = require('../sim.js');
const T = require('../types.js');
const { windowMeter } = require('./window-meter.js');
const { METRICS, summarizeMetric } = require('../metrics/catalog.js');
const { InputError } = require('./variants.js');

const KEYS = METRICS.map((m) => m.key);
const SOURCE_KEYS = ['arr', 'okShare', 'ttft50', 'ttft95', 'e2e50', 'e2e95', 'tpot50', 'tpot95', 'perReq'];
const SOURCE_EXTRA = ['ok', 'fail', 'cost'];

// A duration as written in a command or a file: seconds, or a number with s, m, h or d (one compressed day).
// Returns null for no value and undefined for text that is not a duration.
function parseDuration(s) {
  if (s == null) return null;
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(String(s)); if (!m) return undefined;
  const v = +m[1]; return m[2] === 'm' ? v * 60 : m[2] === 'h' ? v * 3600 : m[2] === 'd' ? v * DAY : v;
}

// The window of a graph. A recorded trace plays to its last request plus 30 s at its traffic multiplier, a daily
// profile runs one compressed day, anything else 600 s. Only synthetic traffic without a daily profile warms up 60 s.
function plan(g, o) {
  const clients = g.nodes.filter((n) => kindOf(n.type) === 'source');
  const hasTrace = clients.some((n) => n.trace), day = clients.some((n) => n.p.profile === 'day' && !n.trace);
  let duration = o.duration;
  if (duration == null) {
    if (hasTrace) { let end = 0; for (const n of g.nodes) if (n.trace && n.trace.length) end = Math.max(end, n.trace[n.trace.length - 1].t / (n.traceRate || 1)); duration = Math.ceil(end) + 30; }
    else duration = day ? DAY : 600;
  }
  const warmup = o.warmup != null ? o.warmup : hasTrace || day ? 0 : 60;
  return { duration, warmup };
}

// Each primary / standby router of the graph with its destinations and the requests each destination node received
// in the window from all its callers, as [{router, name, exits: [{node, name, role, received}]}], role primary,
// standby or unused. null without such a router, so an old report keeps its shape.
function standbyCounts(sim, g) {
  const out = [];
  for (const n of g.nodes) {
    const roles = sim.standbyRoles(n.id); if (!roles) continue;
    const exits = sim.kids(n.id).map((e) => ({ node: e.to, name: sim.node(e.to).name, role: e === roles.primary ? 'primary' : e === roles.standby ? 'standby' : 'unused', received: sim.R(e.to).nIn }));
    out.push({ router: n.id, name: n.name, exits });
  }
  return out.length ? out : null;
}

// One seed in an explicit window. Events count from the start of measurement. The warmup steps the same simulator and
// then resets only its meters; queues, caches, timers and random numbers carry on.
function runOnce(g, o) {
  // An infinite chunk never yields. Browser reviews can pause the identical run between chunks.
  return runInChunks(g, o, Infinity).next().value;
}

function* runInChunks(g, o, chunk = 64) {
  if (!(chunk >= 1)) throw new RangeError('Expected a positive step count');
  const sim = new Sim(g, o.seed);
  sim.plan = T.planOf(g, o.events).map((a) => ({ ...a, t: a.t + o.warmup }));
  const warm = Math.round(o.warmup / STEP), steps = Math.round(o.duration / STEP);
  function* advance(count) {
    for (let i = 0; i < count;) {
      const end = Math.min(count, i + chunk);
      while (i < end) { sim.step(STEP); i++; }
      if (i < count) yield;
    }
  }
  yield* advance(warm);
  if (warm) sim.resetStats();
  if (!o.replicas) {
    yield* advance(steps);
    const standby = standbyCounts(sim, g);
    return { s: sim.summary(g.cfg.thr, true), nodes: sim.nodeReport(), ...(standby ? { standby } : {}) };
  }
  // Replica windows follow one another in the same run: nothing resets between them, the meter takes a snapshot after each.
  const rep = o.replicas, meter = windowMeter(rep.ids, rep.intervalSeconds, (id) => sim.busySlotSeconds(id));
  for (let w = 0; w < rep.windows.length; w++) { for (let i = 0; i < rep.intervalSteps; i++) sim.step(STEP); meter.snap(); }
  return { s: sim.summary(g.cfg.thr, true), nodes: sim.nodeReport(), replicas: meter.windows };
}

function summarizeRaw(values) {
  const v = values.filter(Number.isFinite);
  return v.length ? { mean: v.reduce((a, b) => a + b, 0) / v.length, min: Math.min(...v), max: Math.max(...v) } : { mean: null, min: null, max: null };
}

function aggregateBySource(runs) {
  const ids = [], seen = new Set();
  for (const r of runs) {
    if (!r.s || !r.s.bySource) continue;
    for (const id of Object.keys(r.s.bySource)) if (!seen.has(id)) { seen.add(id); ids.push(id); }
  }
  if (!ids.length) return null;
  const out = {};
  for (const id of ids) {
    const mean = {}, min = {}, max = {}, errs = {};
    for (const k of SOURCE_KEYS) ({ mean: mean[k], min: min[k], max: max[k] } = summarizeMetric(k, runs.map((r) => r.s && r.s.bySource && r.s.bySource[id] ? r.s.bySource[id][k] : null)));
    for (const k of SOURCE_EXTRA) ({ mean: mean[k], min: min[k], max: max[k] } = summarizeRaw(runs.map((r) => r.s && r.s.bySource && r.s.bySource[id] ? r.s.bySource[id][k] : null)));
    for (const r of runs) {
      const se = r.s && r.s.bySource && r.s.bySource[id] && r.s.bySource[id].errs;
      if (se) for (const [k, n] of Object.entries(se)) errs[k] = (errs[k] || 0) + n;
    }
    out[id] = { mean, min, max, errs };
  }
  return out;
}

// Mean, min and max of each metric over the seeds that have it, errors summed, whether any seed's node count is only a
// lower bound, whether any saturated its pool and whether any had requests larger than one node's KV pool.
function aggregate(runs) {
  const mean = {}, min = {}, max = {};
  for (const k of KEYS) ({ mean: mean[k], min: min[k], max: max[k] } = summarizeMetric(k, runs.map((r) => r.s[k])));
  const errs = {}; for (const r of runs) for (const [k, n] of Object.entries(r.s.errs || {})) errs[k] = (errs[k] || 0) + n;
  const bySource = aggregateBySource(runs);
  return { mean, min, max, errs, ...(bySource ? { bySource } : {}), needAtLeast: runs.some((r) => r.s.needAtLeast), saturated: runs.some((r) => (r.s.kvUnfit ? r.s.saturated : r.s.needAtLeast)), kvUnfit: runs.some((r) => r.s.kvUnfit) };
}

// Seeds seed, seed + 1, … in the window planned for this graph.
function runSeeds(g, o) {
  const p = plan(g, o), runs = [];
  for (let i = 0; i < o.seeds; i++) runs.push(runOnce(g, { ...p, seed: o.seed + i, events: o.events, replicas: o.replicas }));
  return { ...p, runs, ...aggregate(runs) };
}

function resolveSlo(conditions, g) {
  if (!conditions || !conditions.length || !g) return conditions;
  const sources = g.nodes.filter((n) => kindOf(n.type) === 'source');
  return conditions.map((c) => {
    if (!c.source) return c;
    const byId = sources.filter((n) => n.id === c.source);
    if (byId.length === 1) return { ...c, src: byId[0].id, sourceName: byId[0].name };
    const byName = sources.filter((n) => n.name === c.source);
    if (!byName.length) throw new InputError('unknown_source', { source: c.source, available: sources.map((n) => n.name) });
    if (byName.length > 1) throw new InputError('ambiguous_source', { source: c.source, ids: byName.map((n) => n.id) });
    return { ...c, src: byName[0].id, sourceName: byName[0].name };
  });
}

// Conditions { k, op, v } that a summary breaks. A missing value breaks every condition, and so does a NaN bound.
const holds = (c, x) => x != null && (c.op === '<=' ? x <= c.v : c.op === '>=' ? x >= c.v : c.op === '<' ? x < c.v : x > c.v);
const metricValue = (target, c) => {
  if (c.src == null) return target ? target[c.k] : undefined;
  const src = target && target.bySource && Object.prototype.hasOwnProperty.call(target.bySource, c.src) ? target.bySource[c.src] : null;
  if (!src) return undefined;
  return src.mean ? src.mean[c.k] : src[c.k];
};
const violations = (conditions, target) => conditions.filter((c) => !holds(c, metricValue(target, c))).map((c) => ({
  ...(c.src != null ? { src: c.src } : {}), ...(c.source || c.sourceName ? { source: c.sourceName || c.source } : {}),
  k: c.k, op: c.op, v: c.v, value: metricValue(target, c),
}));

module.exports = { KEYS, SOURCE_KEYS, parseDuration, plan, runOnce, runInChunks, standbyCounts, aggregate, runSeeds, resolveSlo, metricValue, violations };
