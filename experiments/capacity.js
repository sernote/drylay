'use strict';
// The traffic limit or the minimum pool that meets the conditions on every seed. Each candidate gets its own window
// after its change, and a candidate fails at its first violating seed without running the rest.
const { STEP, kindOf } = require('../sim.js');
const { plan, runOnce, aggregate, resolveSlo, violations } = require('./run.js');
const { cloneGraph, selectNodes, setPool, applySet } = require('./variants.js');

// The bounds of a bounded search, for --format agent-v1: pool sizes it may build, and per request the size/seed pairs it
// may run and the engine steps of those runs, the warmup included. samples is how many seeds of one checked size an
// answer lists one by one; a full report lists every run. The legacy search keeps its own bounds.
const LIMITS = Object.freeze({ minNodes: 1, maxNodes: 256, pairs: 3000, steps: 12000000, samples: 5 });
// Engine steps of one run in the window p, as runOnce takes them.
const stepsOf = (p) => Math.round(p.warmup / STEP) + Math.round(p.duration / STEP);

// runSeed(i) runs the i-th seed. → { ok, bad, runs, mean, min, max, errs, needAtLeast } over the seeds that ran.
function checkSeeds(seeds, runSeed, conditions) {
  const runs = [];
  for (let i = 0; i < seeds; i++) {
    const r = runSeed(i); runs.push(r);
    const bad = violations(conditions, r.s); if (bad.length) return { ok: false, bad, runs, ...aggregate(runs) };
  }
  return { ok: true, bad: [], runs, ...aggregate(runs) };
}
function passes(g, o, conditions) {
  const p = plan(g, o);
  return checkSeeds(o.seeds, (i) => runOnce(g, { ...p, seed: o.seed + i, events: o.events }), conditions);
}

// query: { find: 'traffic' } or { find: 'nodes', pool, traffic }. The search order, its bounds and the early stop are
// those of the CLI: probes lists every tried multiplier or pool size with its outcome, in order.
function capacity(base, query, o, conditions) {
  conditions = resolveSlo(conditions, base);
  const probes = [], probe = (value, g) => { const r = passes(g, o, conditions); probes.push({ value, ok: r.ok }); return r; };
  if (query.find === 'traffic') {
    const at = (f) => { const g = cloneGraph(base); applySet(g, 'traffic=' + f); return probe(f, g); };
    let lo, hi, rLo, rHi, r = at(1);
    if (r.ok) { lo = 1; rLo = r; hi = 2; while ((rHi = at(hi)).ok && hi < 64) { lo = hi; rLo = rHi; hi *= 2; } if (rHi.ok) { lo = hi; rLo = rHi; hi = null; } }
    else { hi = 1; rHi = r; lo = 0.5; while (!(rLo = at(lo)).ok && lo > 1 / 64) { hi = lo; rHi = rLo; lo /= 2; } if (!rLo.ok) lo = null; }
    if (lo != null && hi != null) for (let i = 0; i < 6; i++) { const mid = (lo + hi) / 2, rm = at(mid); if (rm.ok) { lo = mid; rLo = rm; } else { hi = mid; rHi = rm; } }
    const baseRps = base.nodes.filter((n) => kindOf(n.type) === 'source' && !n.trace).reduce((a, n) => a + n.p.rps, 0);
    return { find: 'traffic', maxFactor: lo, failsAt: hi, baseRps, atLimit: lo != null ? rLo : null, firstViolation: hi != null ? rHi.bad : [], probes };
  }
  const sel = query.pool || '@llm', f = query.traffic != null ? query.traffic : 1, cur = selectNodes(base, sel).length;
  const at = (n) => { const g = cloneGraph(base); applySet(g, 'traffic=' + f); setPool(g, sel, n); return probe(n, g); };
  let lo, hi, rHi, rLo = null, r = at(cur);                     // lo is too few, hi is enough
  if (r.ok) { hi = cur; rHi = r; lo = 0; } else { lo = cur; rLo = r; hi = cur * 2; while (!(rHi = at(hi)).ok && hi < 256) { lo = hi; rLo = rHi; hi *= 2; } if (!rHi.ok) hi = null; }
  if (hi != null) while (hi - lo > 1) { const mid = (lo + hi) >> 1, rm = at(mid); if (rm.ok) { hi = mid; rHi = rm; } else { lo = mid; rLo = rm; } }
  return { find: 'nodes', pool: sel, traffic: f, current: cur, minNodes: hi, atMin: hi != null ? rHi : null, below: rLo ? { nodes: lo, violations: rLo.bad } : null, probes };
}

// What the checked pool sizes show about the range lo..hi, both whole numbers. An observation {nodes, seed, ok} is one
// size on one seed: ok when it met every condition. A size passes when every seed of requiredSeeds met them all, and it is
// refuted when one of those seeds violated a condition; a repeat or another seed stands for no missing seed. Without
// proof that the conditions hold monotonically in the size, only the refutation of each smaller size makes a minimum:
//   minimum     a size passes and every smaller size of the range is refuted
//   feasible    a size passes, but some smaller size is unknown
//   infeasible  every size of the range is refuted
//   incomplete  no size passes and some size is unknown
// unknown lists the sizes [first, last] that are neither passing nor refuted, below the smallest passing size.
function classifyNodeSearch({ lo, hi, requiredSeeds, observations }) {
  const required = new Set(requiredSeeds), passed = new Map(), refuted = new Set();
  for (const x of observations) {
    if (!(x.nodes >= lo && x.nodes <= hi) || !required.has(x.seed)) continue;
    if (!x.ok) refuted.add(x.nodes);
    else { if (!passed.has(x.nodes)) passed.set(x.nodes, new Set()); passed.get(x.nodes).add(x.seed); }
  }
  const passing = [...passed].filter(([n, seeds]) => !refuted.has(n) && seeds.size === required.size).map(([n]) => n).sort((a, b) => a - b);
  const smallestPassing = passing.length ? passing[0] : null, top = smallestPassing != null ? smallestPassing - 1 : hi, unknown = [];
  for (let n = lo; n <= top; n++) {
    if (refuted.has(n)) continue;
    const last = unknown[unknown.length - 1];
    if (last && last[1] === n - 1) last[1] = n; else unknown.push([n, n]);
  }
  const status = smallestPassing != null ? (unknown.length ? 'feasible' : 'minimum') : unknown.length ? 'incomplete' : 'infeasible';
  return { status, range: { min: lo, max: hi }, minimum: status === 'minimum' ? smallestPassing : null, smallestPassing, passing,
    refuted: [...refuted].sort((a, b) => a - b), unknown };
}

// Runs candidates within a budget {pairs, steps}. check(at, g) plans the window of g, then runs its seeds in order until
// the first violation, each run reserved before it starts: → true (every seed passed), false (one violated) or null (the
// budget ran out first; stopped says which limit and the run it would have taken). observations lists every run:
// {...at, seed, ok, violations, window, summary}.
function meter(budget, conditions, o) {
  const used = { pairs: 0, steps: 0 }, observations = [], m = { used, observations, stopped: null };
  m.check = (at, g) => {
    const p = plan(g, o), steps = stepsOf(p), window = { duration: p.duration, warmup: p.warmup };
    for (let i = 0; i < o.seeds; i++) {
      const seed = o.seed + i, code = used.pairs + 1 > budget.pairs ? 'pairs' : used.steps + steps > budget.steps ? 'steps' : null;
      if (code) { m.stopped = { code, limit: budget[code], used: used[code], next: { ...at, seed, steps } }; return null; }
      used.pairs++; used.steps += steps;
      const r = runOnce(g, { ...p, seed, events: o.events }), bad = violations(conditions, r.s);
      observations.push({ ...at, seed, ok: !bad.length, violations: bad, window, summary: r.s });
      if (bad.length) return false;
    }
    return true;
  };
  return m;
}
const report = (m, budget) => ({ observations: m.observations, stopped: m.stopped, used: m.used, budget: { pairs: budget.pairs, steps: budget.steps } });

// The smallest pool of query.pool at query.traffic that meets the conditions on every seed of o, within budget.
// query.range {min, max} checks every size upward from min to the first passing one: a complete pass proves the minimum
// or that no size of the range passes. Without a range the legacy doubling and bisection search from the current pool,
// capped at LIMITS.maxNodes, shows what it can of 1..maxNodes. → classifyNodeSearch over that range, with the method,
// every observation, the stop and the budget used.
function searchNodes(base, query, o, conditions, budget = LIMITS) {
  conditions = resolveSlo(conditions, base);
  const sel = query.pool, f = query.traffic, m = meter(budget, conditions, o), seen = new Map();
  const at = (n) => {
    if (!seen.has(n)) { const g = cloneGraph(base); applySet(g, 'traffic=' + f); setPool(g, sel, n); seen.set(n, m.check({ nodes: n }, g)); }
    return seen.get(n);
  };
  const range = query.range || { min: LIMITS.minNodes, max: LIMITS.maxNodes };
  if (query.range) { for (let n = range.min; n <= range.max; n++) if (at(n) !== false) break; }
  else {
    const top = range.max, cur = selectNodes(base, sel).length;
    let lo = 0, hi = cur, r = at(cur);                          // lo fails or is none, hi passes
    if (r === false) { lo = cur; hi = Math.min(cur * 2, top); while ((r = at(hi)) === false && hi < top) { lo = hi; hi = Math.min(hi * 2, top); } }
    if (r === true) while (hi - lo > 1) { const mid = (lo + hi) >> 1, rm = at(mid); if (rm === null) break; if (rm) hi = mid; else lo = mid; }
  }
  const requiredSeeds = Array.from({ length: o.seeds }, (_, i) => o.seed + i);
  return { method: query.range ? 'ascending' : 'bisection', ...classifyNodeSearch({ lo: range.min, hi: range.max, requiredSeeds, observations: m.observations }), ...report(m, budget) };
}

// The traffic multipliers of the legacy search, within budget: doubling from 1 up to 64 or halving down to 1/64, then
// six bisections. → the tested multiplier closest below the lowest failing one that passed every seed, that lowest
// failing one, the width between them when both exist, and a status: bracketed, no_failure_observed (every tested
// multiplier passed), no_pass_observed (every tested multiplier failed) or incomplete (the budget stopped the search).
// The bounds are tested points: between and beyond them nothing was measured.
function searchTraffic(base, o, conditions, budget = LIMITS) {
  conditions = resolveSlo(conditions, base);
  const m = meter(budget, conditions, o), seen = new Map();
  const at = (f) => { if (!seen.has(f)) { const g = cloneGraph(base); applySet(g, 'traffic=' + f); seen.set(f, m.check({ factor: f }, g)); } return seen.get(f); };
  let lo = null, hi = null, r = at(1), f;
  if (r === true) { lo = 1; for (f = 2; (r = at(f)) === true && f < 64; f *= 2) lo = f; if (r === true) lo = f; else if (r === false) hi = f; }
  else if (r === false) { hi = 1; for (f = 0.5; (r = at(f)) === false && f > 1 / 64; f /= 2) hi = f; if (r === false) hi = f; else if (r === true) lo = f; }
  if (lo != null && hi != null && !m.stopped) for (let i = 0; i < 6; i++) { const mid = (lo + hi) / 2, rm = at(mid); if (rm === null) break; if (rm) lo = mid; else hi = mid; }
  const passed = new Map(), failed = new Set();
  for (const x of m.observations) { if (!x.ok) failed.add(x.factor); else passed.set(x.factor, (passed.get(x.factor) || 0) + 1); }
  const lowestFailing = failed.size ? Math.min(...failed) : null;
  const passing = [...passed].filter(([x, n]) => n === o.seeds && !failed.has(x) && (lowestFailing == null || x < lowestFailing)).map(([x]) => x);
  const highestPassing = passing.length ? Math.max(...passing) : null;
  const status = m.stopped ? 'incomplete' : highestPassing != null && lowestFailing != null ? 'bracketed' : highestPassing != null ? 'no_failure_observed' : 'no_pass_observed';
  // Every node of the source family counts, a type an edition registers as a client too
  const baseRps = base.nodes.filter((n) => kindOf(n.type) === 'source' && !n.trace).reduce((a, n) => a + n.p.rps, 0);
  return { method: 'bisection', range: { min: 1 / 64, max: 64 }, status, highestPassing, lowestFailing,
    width: highestPassing != null && lowestFailing != null ? lowestFailing - highestPassing : null, baseRps, ...report(m, budget) };
}

module.exports = { LIMITS, checkSeeds, passes, capacity, classifyNodeSearch, searchNodes, searchTraffic };
