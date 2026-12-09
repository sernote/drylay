'use strict';
// A case: a prepared scenario, variants A and B, claims about their numbers, a recorded baseline and, for calibrated
// or validated evidence, the measurements that prove it. The caller loads the files and words the result.
const R = require('../replicas.js');
const { getMetric } = require('../metrics/catalog.js');
const { InputError, withSets } = require('./variants.js');
const { plan, runSeeds } = require('./run.js');
const { fitNode, calibrationProof } = require('../evidence/calibration.js');
const { observedWindow } = require('../evidence/vllm.js');
const { basisOf, compareFacts, backtestGraph, judgeObservations } = require('../evidence/backtest.js');

// Metrics a baseline records and compares.
const GOLD = ['arr', 'okShare', 'ttft50', 'ttft95', 'e2e95', 'tpot50', 'tpot95', 'perHour', 'perReq', 'util', 'peak', 'need', 'hit', 'tokPerSec'];
const num = (x) => x != null && isFinite(x);
const isPlainObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

// Observations with replica windows need a run of their own, as in backtest: the windows set its length, the case its
// warmup, seeds and the events of A. Unreadable observations are a failed proof, not an input error.
function replicaProof(inputs, gA, observations, proof) {
  const o = inputs.run;
  const res = backtestGraph(gA, observations, { duration: null, warmup: o.warmup, seed: o.seed, seeds: o.seeds, events: inputs.a.events });
  if (!judgeObservations(res).proven) {
    for (const w of res.windows.filter((x) => !x.ok)) proof.push({ code: 'replica_window', start: w.start, end: w.end, idle: w.idle, error: w.error });
    if (Object.values(res.metrics).some((x) => x.level !== 'ok')) proof.push({ code: 'replica_metrics' });
  }
  return { metrics: res.metrics, worst: res.worst, replicas: true };
}

// inputs: { case, graph, run: { duration, warmup, seed, seeds }, a: { set, events }, b: { set, events } | null,
//   calibration: { node, observations } | null, observed: { observations } | null }.
// A missing calibration or observed file is null. A and B share the window planned for A; each side has its own events.
// Returns { a, b, gA, gB, claims, gold, goldOk, proof, basis, proven, fact, ok, duration, warmup }: fact holds the compared
// aggregate metrics { metrics, worst }, with replicas: true when replica windows were compared too; claims carry the value
// and ok, gold the baseline differences { side, metric, want, got }, proof the reasons the evidence is unproven. basis
// stays the evidence the scenario declares; proven says whether the case files confirm it (nothing to prove for assumed).
// Calibration needs a decode or prefill fit that matches every selected node; validated evidence also needs at least one
// comparable observed metric or replica window, all within 15 %.
// How a claim reduces the seeds: one mean per variant, then the side, ratio or difference of those means. Shown with
// every claim of case run --format agent-v1 and declared in its schema topic.
const CLAIM_AGGREGATION = 'mean_per_variant';
function evaluateCase(inputs) {
  const c = inputs.case, g = inputs.graph;
  for (const q of c.claims || []) if (!getMetric(q.metric)) throw new InputError('unknown_claim_metric', { metric: q.metric });
  const gA = withSets(g, inputs.a.set), gB = inputs.b ? withSets(g, inputs.b.set) : null;
  const pl = plan(gA, inputs.run), o = { ...inputs.run, duration: pl.duration, warmup: pl.warmup };
  const a = runSeeds(gA, { ...o, events: inputs.a.events }), b = gB ? runSeeds(gB, { ...o, events: inputs.b.events }) : null;
  const val = (on, m) => {                     // a missing metric (null) on a needed side has no value, and the claim fails
    const A = a.mean[m], B = b ? b.mean[m] : null;
    return on === 'b' ? B : on === 'ratio' ? (num(A) && num(B) && A ? B / A : null) : on === 'diff' ? (num(A) && num(B) ? B - A : null) : A;
  };
  const claims = (c.claims || []).map((q) => {
    const on = q.on || 'a', x = val(on, q.metric), ok = x != null && isFinite(x) && (q.min == null || x >= q.min) && (q.max == null || x <= q.max);
    return { ...q, on, value: x, ok };
  });
  const gold = [], G0 = c.golden; let goldOk = null;
  if (G0) {
    const tol = G0.tolerance != null ? +G0.tolerance : 0.1; goldOk = true;
    for (const [side, r] of [['a', a], ['b', b]]) for (const m of GOLD) {
      const want = G0[side] && G0[side][m]; if (typeof want !== 'number' || !r) continue;
      const got = r.mean[m], ok = got != null && Math.abs(got - want) <= tol * Math.abs(want) + 1e-9;
      if (!ok) { goldOk = false; gold.push({ side, metric: m, want, got }); }
    }
  }
  // The evidence the scenario claims must be proven by the files of the case.
  const basis = basisOf(gA) === 'assumed' || (gB && basisOf(gB) === 'assumed') ? 'assumed' : g.basis, proof = [];
  if (g.basis !== 'assumed') {
    const cal = inputs.calibration;
    if (!cal) proof.push({ code: 'no_calibration', basis: g.basis });
    else proof.push(...calibrationProof(g, cal.node, isPlainObj(cal.observations) ? fitNode(cal.observations).sets : []));
  }
  let fact = null;
  if (g.basis === 'validated') {
    if (!inputs.observed) proof.push({ code: 'no_observed' });
    else {
      try {
        const ob = observedWindow(isPlainObj(inputs.observed.observations) ? inputs.observed.observations : {}, a.duration);
        if ('replicas' in ob) fact = replicaProof(inputs, gA, ob, proof);
        else {
          const cmp = compareFacts(ob.metrics || ob, a.mean), verdict = judgeObservations({ ...cmp, windows: null, idle: null });
          if (verdict.reason === 'no_measurements') proof.push({ code: 'no_observed_metrics' });
          else { fact = cmp; if (!verdict.proven) proof.push({ code: 'metrics_error', worst: cmp.worst }); }
        }
      } catch (e) {
        if (!(e instanceof InputError || e instanceof R.ReplicaInputError)) throw e;
        proof.push({ code: 'observations_unreadable', error: e });
      }
    }
  }
  const proven = !proof.length, ok = claims.every((q) => q.ok) && goldOk !== false && proven;
  return { a, b, gA, gB, claims, gold, goldOk, proof, basis, proven, fact, ok, duration: pl.duration, warmup: pl.warmup };
}

module.exports = { GOLD, CLAIM_AGGREGATION, evaluateCase };
