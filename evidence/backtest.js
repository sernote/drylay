'use strict';
// Observations against a run of the prepared graph: the error of each aggregate metric, replica windows from the same
// run, the worst error for the thresholds and whether the scenario may be marked validated. replicas.js owns the
// replica windows and their 15 %/30 % rules. The caller reads the files, words the result and writes the mark.
const { kindOf, STEP } = require('../sim.js');
const R = require('../replicas.js');
const { observedWindow } = require('./vllm.js');
const { getMetric, fromDisplay } = require('../metrics/catalog.js');
const { InputError } = require('../experiments/variants.js');
const { parseDuration, runSeeds } = require('../experiments/run.js');

const [LIM_OK, LIM_WARN] = R.LIMITS;
const fail = (code, details = {}) => { throw new InputError(code, details); };

// The evidence a graph stands on: a manual edit of a model field lowers it to assumed.
const basisOf = (g) => (g.lowered ? 'assumed' : g.basis || 'assumed');
// A share can be written in percent (99.5) or as a fraction (0.995): above 1 means percent.
const fromUser = (k, v) => (getMetric(k).displayUnit === '%' && v > 1 ? fromDisplay(k, v) : v);

// Observed metrics against the model's means: { metrics: { key: { fact, model, error, level } }, worst }.
// Keys that are not metrics or values that are not numbers are skipped. A zero fact, a missing model value or a value
// that is not finite (a JSON number that overflowed, for one) has no percentage error and counts as the worst. level is
// ok up to 15 %, caution up to 30 %, mismatch above.
function compareFacts(fact, mean) {
  const metrics = {}; let worst = 0;
  for (const k of Object.keys(fact)) {
    if (!getMetric(k) || typeof fact[k] !== 'number') continue;
    const f = fromUser(k, fact[k]);
    const m = mean[k], q = m == null || f === 0 ? null : (m - f) / Math.abs(f), e = Number.isFinite(q) ? q : null, a = e == null ? Infinity : Math.abs(e);
    if (a > worst) worst = a;
    metrics[k] = { fact: f, model: m, error: e, level: a <= LIM_OK ? 'ok' : a <= LIM_WARN ? 'caution' : 'mismatch' };
  }
  return { metrics, worst };
}

function observedDuration(v) {
  const d = parseDuration(String(v)); if (d === undefined) fail('invalid_duration', { value: String(v) });
  return d;
}

// Replica windows of the observations, or null. The windows set the measurement; a duration in the observations or an
// explicit one must match their total. Errors come before any run.
function replicaWindows(obs, g, duration) {
  if (!('replicas' in obs)) return null;
  const llm = new Set(g.nodes.filter((n) => kindOf(n.type) === 'llm').map((n) => n.id));
  const rep = R.parseReplicas(obs.replicas, llm, STEP);
  const total = rep.intervalSeconds * rep.windows.length;
  for (const [source, d] of [['observations', obs.duration != null ? observedDuration(obs.duration) : null], ['option', duration]])
    if (d != null && Math.abs(d - total) > 4 * Number.EPSILON * Math.max(1, total))
      fail('replica_duration', { source, duration: d, windows: rep.windows.length, interval: rep.intervalSeconds, total });
  return { ...rep, duration: total };
}

// Run and compare: aggregates and windows come from one run per seed. o.duration is only an explicit duration; without
// it, replica windows or the observed duration set the window. worst is the largest error for the thresholds and the
// mark; idle is the first window where the observed replicas were idle while the model was busy.
function backtestGraph(g, obs, o) {
  obs = observedWindow(obs, o.duration);
  const fact = obs.metrics || obs, rep = replicaWindows(obs, g, o.duration);
  const duration = rep ? rep.duration : o.duration != null ? o.duration : obs.duration != null ? observedDuration(obs.duration) : null;
  const run = runSeeds(g, { ...o, duration, replicas: rep });
  const { metrics, worst: metricsWorst } = compareFacts(fact, run.mean);
  if (!Object.keys(metrics).length && !rep) fail('no_known_metrics');
  const windows = rep ? R.compareWindows(rep, R.meanWindows(run.runs.map((x) => x.replicas))) : null;
  const worst = windows ? Math.max(metricsWorst, R.worstScore(windows)) : metricsWorst;
  return { run, metrics, replicas: rep, windows, worst, idle: windows ? windows.find((w) => w.idle) || null : null };
}

// Whether observations compared with a run prove the model, shared by the mark and the case check: { proven: true,
// worst } or { proven: false, reason }. They need at least one comparable aggregate metric or replica window, and every
// supplied measurement within 15 %. result: { metrics, windows, worst, idle } as compareFacts and backtestGraph give.
function judgeObservations(result) {
  if (!Object.keys(result.metrics).length && !(result.windows && result.windows.length)) return { proven: false, reason: 'no_measurements' };
  if (result.idle) return { proven: false, reason: 'idle', window: result.idle };
  if (!(result.worst <= LIM_OK)) return { proven: false, reason: 'error', replicas: !!(result.windows && result.windows.some((w) => !w.ok)) };
  return { proven: true, worst: result.worst };
}

// Whether a backtest may mark the scenario in the file as validated: { allowed: true, worst } or
// { allowed: false, reason }. graph is the scenario as read, overrides the --set and events the --event applied to the run.
function proposeMark(graph, result, overrides, events) {
  if (overrides && overrides.length) return { allowed: false, reason: 'overrides' };
  if (events && events.length) return { allowed: false, reason: 'events' };
  const { proven, ...verdict } = judgeObservations(result);
  if (!proven) return { allowed: false, ...verdict };
  if (basisOf(graph) === 'assumed') return { allowed: false, reason: 'assumed' };
  return { allowed: true, worst: result.worst };
}

module.exports = { basisOf, fromUser, compareFacts, replicaWindows, backtestGraph, judgeObservations, proposeMark };
