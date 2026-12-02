'use strict';
// A against B on the same traffic. Both sides run in the window planned for A and pair up seed by seed.
const { getMetric } = require('../metrics/catalog.js');
const { KEYS, plan, runSeeds, violations } = require('./run.js');

const num = (x) => x != null && isFinite(x);
// One metric of two runSeeds results. A missing value (TPOT without suitable answers is null) is not zero. The
// difference compares the means; stability and direction need both sides on every seed.
//   status     'no data', 'partial' (sameSign of pairs comparable seeds), 'unchanged' (under 0.5 %), 'consistent'
//              (every seed moves the same way) or 'mixed'
//   direction  'better', 'worse' or null when unchanged, partial or the metric has no better direction
function compareMetric(k, a, b, seeds) {
  const A = a.mean[k], B = b.mean[k];
  if (!num(A) || !num(B)) return { a: A, b: B, delta: null, sameSign: null, pairs: 0, seeds, status: 'no data', direction: null };
  const d = A ? (B - A) / Math.abs(A) : null, sg = Math.sign(B - A);
  let same = 0, pairs = 0;
  for (let i = 0; i < seeds; i++) {
    const x = a.runs[i].s[k], y = b.runs[i].s[k]; if (!num(x) || !num(y)) continue;
    pairs++; if (Math.sign(y - x) === sg) same++;
  }
  const flat = d == null || Math.abs(d) < 0.005, better = getMetric(k).better;
  if (pairs < seeds) return { a: A, b: B, delta: d, sameSign: same, pairs, seeds, status: 'partial', direction: null };
  const status = flat ? 'unchanged' : same === seeds ? 'consistent' : 'mixed';
  const direction = flat || !better ? null : (d < 0) === (better === 'low') ? 'better' : 'worse';
  return { a: A, b: B, delta: d, sameSign: same, pairs, seeds, status, direction };
}

// gA and gB are prepared graphs with their overrides applied. Options: { duration, warmup, seed, seeds, events }.
// Conditions are judged on the means of each side.
function compare(gA, gB, o, conditions) {
  const pl = plan(gA, o), oo = { ...o, duration: pl.duration, warmup: pl.warmup };
  const a = runSeeds(gA, oo), b = runSeeds(gB, oo), metrics = {};
  for (const k of KEYS) {
    if (a.mean[k] == null && b.mean[k] == null) continue;
    if ((k === 'bOk' || k === 'bFail') && !a.runs[0].s.bArr && !b.runs[0].s.bArr) continue;   // no batch traffic on either side
    metrics[k] = { ...compareMetric(k, a, b, o.seeds), ...(k === 'need' ? { aAtLeast: a.needAtLeast, bAtLeast: b.needAtLeast } : {}) };
  }
  // Yearly spending of A minus B at this load, per seed: positive means B saves.
  const eff = a.runs.map((r, i) => (r.s.perHour - b.runs[i].s.perHour) * 8760);
  return {
    duration: pl.duration, warmup: pl.warmup, seeds: o.seeds, a, b, metrics,
    annualEffect: { mean: eff.reduce((x, y) => x + y, 0) / eff.length, min: Math.min(...eff), max: Math.max(...eff) },
    volumeDiffers: Math.abs(a.mean.arr - b.mean.arr) > a.mean.arr * 0.02,
    slo: conditions.length ? { a: violations(conditions, a.mean), b: violations(conditions, b.mean) } : null,
  };
}

module.exports = { compareMetric, compare };
