'use strict';
// A against B on the same traffic. Each side runs in the window planned for it unless a duration is given, so a faster
// replay of a trace is not padded with idle time; the sides pair up seed by seed.
const { getMetric } = require('../metrics/catalog.js');
const { KEYS, runSeeds, resolveSlo, violations } = require('./run.js');

const num = (x) => x != null && isFinite(x);
// Two-sided 95 % Student t for 1…10 degrees of freedom; beyond that 2.2 is close enough for a noise guard.
const T95 = [12.71, 4.30, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23];
// Whether the per-seed differences hold a shift apart from their own spread (a paired t-test at 95 %).
function heldApart(diffs) {
  const n = diffs.length, m = diffs.reduce((x, y) => x + y, 0) / n;
  const sd = Math.sqrt(diffs.reduce((x, y) => x + (y - m) ** 2, 0) / (n - 1));
  return Math.abs(m) > (T95[n - 2] || 2.2) * sd / Math.sqrt(n);
}
// One metric of two runSeeds results. A missing value (TPOT without suitable answers is null) is not zero. The
// difference compares the means; stability and direction need both sides on every seed. From a zero A the relative
// difference is undefined (delta null), but the change still has a direction.
//   status     'no data', 'partial' (sameSign of pairs comparable seeds), 'unchanged' (no change or under 0.5 %),
//              'unconfirmed' (under 5 % with per-seed differences that a paired t-test does not hold apart from their
//              spread), 'consistent' (every seed moves the same way) or 'mixed'
//   direction  'better', 'worse' or null when unchanged, unconfirmed, partial or the metric has no better direction
function compareMetric(k, a, b, seeds) {
  const A = a.mean[k], B = b.mean[k];
  if (!num(A) || !num(B)) return { a: A, b: B, delta: null, sameSign: null, pairs: 0, seeds, status: 'no data', direction: null };
  const d = A ? (B - A) / Math.abs(A) : null, sg = Math.sign(B - A), diffs = [];
  let same = 0;
  for (let i = 0; i < seeds; i++) {
    const x = a.runs[i].s[k], y = b.runs[i].s[k]; if (!num(x) || !num(y)) continue;
    diffs.push(y - x); if (Math.sign(y - x) === sg) same++;
  }
  const pairs = diffs.length, better = getMetric(k).better;
  if (pairs < seeds) return { a: A, b: B, delta: d, sameSign: same, pairs, seeds, status: 'partial', direction: null };
  const flat = d == null ? B === A : Math.abs(d) < 0.005, noise = !flat && d != null && Math.abs(d) < 0.05 && seeds > 1 && !heldApart(diffs);
  const status = flat ? 'unchanged' : noise ? 'unconfirmed' : same === seeds ? 'consistent' : 'mixed';
  const direction = flat || noise || !better ? null : (sg < 0) === (better === 'low') ? 'better' : 'worse';
  return { a: A, b: B, delta: d, sameSign: same, pairs, seeds, status, direction };
}

// gA and gB are prepared graphs with their overrides applied. Options: { duration, warmup, seed, seeds, events }.
// Conditions are judged on the means of each side. duration and warmup are those of A; b.duration and b.warmup differ
// when B planned on its own needs another window.
function compare(gA, gB, o, conditions) {
  const cA = resolveSlo(conditions, gA), cB = resolveSlo(conditions, gB);
  const a = runSeeds(gA, o), b = runSeeds(gB, o), metrics = {};
  for (const k of KEYS) {
    if (a.mean[k] == null && b.mean[k] == null) continue;
    if ((k === 'bOk' || k === 'bFail') && !a.runs[0].s.bArr && !b.runs[0].s.bArr) continue;   // no batch traffic on either side
    metrics[k] = { ...compareMetric(k, a, b, o.seeds), ...(k === 'need' ? { aAtLeast: a.needAtLeast, bAtLeast: b.needAtLeast } : {}) };
  }
  // Yearly spending of A minus B at this load, per seed: positive means B saves.
  const eff = a.runs.map((r, i) => (r.s.perHour - b.runs[i].s.perHour) * 8760);
  const evalSide = (c, r) => violations(c, { ...r.mean, ...(r.bySource ? { bySource: r.bySource } : {}) });
  return {
    duration: a.duration, warmup: a.warmup, seeds: o.seeds, a, b, metrics,
    annualEffect: { mean: eff.reduce((x, y) => x + y, 0) / eff.length, min: Math.min(...eff), max: Math.max(...eff) },
    volumeDiffers: Math.abs(a.mean.arr - b.mean.arr) > a.mean.arr * 0.02,
    slo: conditions.length ? { a: evalSide(cA, a), b: evalSide(cB, b) } : null,
  };
}

module.exports = { compareMetric, compare };
