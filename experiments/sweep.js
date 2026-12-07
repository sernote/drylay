'use strict';
// Every combination of the varied values. Each candidate gets its own window after its change, and conditions are
// judged on each of its seeds.
const { getMetric } = require('../metrics/catalog.js');
const { runSeeds, resolveSlo, violations } = require('./run.js');
const { InputError, cloneGraph, applySet } = require('./variants.js');

const MAX_RUNS = 3000;
// Variations [{ lhs, values }] → value lists in order: the first variation changes slowest.
function combinations(variations) {
  let combos = [[]]; for (const v of variations) combos = combos.flatMap((c) => v.values.map((x) => c.concat(x)));
  return combos;
}
// The number of combinations from the sizes alone, or an InputError when combinations × seeds exceed MAX_RUNS.
function checkSweepSize(variations, seeds) {
  const size = variations.reduce((n, v) => n * v.values.length, 1);
  if (size * seeds > MAX_RUNS) throw new InputError('too_many_runs', { combinations: size, seeds, limit: MAX_RUNS });
  return size;
}

// Conditions hold on a row only when they hold on every seed, as capacity checks them; a failing row reports the
// violations of its first failing seed and that seed (violationSeed, null when every seed passes). The best row by bestKey, highest or lowest as better says (by default the
// catalog direction, low when it has none), among rows that meet the conditions and have that metric; the first one
// wins a tie. lowered says that an override of the row dropped the calibration of the base graph.
function sweep(base, variations, o, conditions, bestKey, better = getMetric(bestKey).better) {
  conditions = resolveSlo(conditions, base);
  checkSweepSize(variations, o.seeds);
  const rows = combinations(variations).map((c) => {
    const g = cloneGraph(base); c.forEach((v, i) => applySet(g, variations[i].lhs + '=' + v));
    const r = runSeeds(g, o), all = r.runs.map((x) => violations(conditions, x.s)), i = all.findIndex((v) => v.length), bad = i < 0 ? [] : all[i];
    return { values: c, duration: r.duration, warmup: r.warmup, mean: r.mean, min: r.min, max: r.max, needAtLeast: r.needAtLeast, kvUnfit: r.kvUnfit, slo: conditions.length ? !bad.length : null, violations: bad, violationSeed: i < 0 ? null : o.seed + i, lowered: !!g.lowered };
  });
  const pool = rows.filter((r) => r.slo !== false && r.mean[bestKey] != null), low = better !== 'high';
  const best = pool.length ? pool.reduce((a, b) => ((low ? b.mean[bestKey] < a.mean[bestKey] : b.mean[bestKey] > a.mean[bestKey]) ? b : a)) : null;
  return { rows, best };
}

module.exports = { MAX_RUNS, combinations, checkSweepSize, sweep };
