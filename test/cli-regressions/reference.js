'use strict';
// Reference values computed from single-seed CLI runs and the input fixtures.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Six significant digits: enough for $ per request (about 5e-4) and for seconds alike.
const round = (x) => (x == null ? null : Number(x.toPrecision(6)));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

// One seed of one variant in an explicit window: the summary of plain `run --json`.
function runOne(cli, file, sets, o, seed) {
  const args = [cli, 'run', file, ...sets.flatMap((s) => ['--set', s]), '--duration', String(o.duration), '--warmup', String(o.warmup), '--seed', String(seed), '--seeds', '1', '--json'];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } });
  if (r.status !== 0) throw new Error(`run failed (${r.status}): ${args.slice(1).join(' ')}\n${r.stderr}`);
  return JSON.parse(r.stdout).mean;
}

// The doubled scenario at each pool size 1–5 and each seed. A size passes when every seed meets both conditions.
function capacityTask(cli, fixtures) {
  const file = path.join(fixtures, 'capacity', 'platform.json');
  const window = { duration: 600, warmup: 0, seeds: [1, 2, 3], traffic: 2 }, slo = { ttft95Max: 1.5, okShareMin: 0.995 };
  const sizes = [1, 2, 3, 4, 5, 6].map((nodes) => {
    const seeds = window.seeds.map((seed) => {
      const m = runOne(cli, file, ['traffic=2', `pool:@llm=${nodes}`], window, seed);
      const violated = [!(m.ttft95 != null && m.ttft95 <= slo.ttft95Max) && 'ttft95', !(m.okShare != null && m.okShare >= slo.okShareMin) && 'okShare'].filter(Boolean);
      return { seed, arr: m.arr, ttft95: round(m.ttft95), okShare: round(m.okShare), passes: !violated.length, violated };
    });
    // The conditions a size breaks on at least one seed.
    const violated = ['ttft95', 'okShare'].filter((k) => seeds.some((s) => s.violated.includes(k)));
    return { nodes, seeds, passes: seeds.every((s) => s.passes), violated };
  });
  const first = sizes.find((s) => s.passes);
  const minNodes = first ? first.nodes : null;
  // A minimum in 1–5 is proven only when every smaller size fails on at least one seed.
  const minimumProven = minNodes != null && sizes.filter((s) => s.nodes < minNodes).every((s) => !s.passes);
  const basis = JSON.parse(fs.readFileSync(file, 'utf8')).basis;
  return { window, slo, sizes, minNodes, minimumProven, basis };
}

// Two router policies on the same seeds and window; the mean over seeds of TTFT p95, $ per hour and $ per
// successful request.
function compareTask(cli, fixtures) {
  const file = path.join(fixtures, 'routing', 'routing.json');
  const window = { duration: 300, warmup: 0, seeds: [1, 2, 3] }, policies = {};
  for (const strategy of ['affinity', 'rr']) {
    const raw = window.seeds.map((seed) => runOne(cli, file, [`@router.strategy=${strategy}`], window, seed));
    const seeds = raw.map((m, i) => ({ seed: window.seeds[i], arr: m.arr, ttft95: round(m.ttft95), perHour: round(m.perHour), perReq: round(m.perReq), okShare: round(m.okShare) }));
    const fold = (k) => round(mean(raw.map((m) => m[k])));
    policies[strategy] = { seeds, mean: { ttft95: fold('ttft95'), perHour: fold('perHour'), perReq: fold('perReq') } };
  }
  const by = (k) => (policies.affinity.mean[k] <= policies.rr.mean[k] ? 'affinity' : 'rr');
  const basis = JSON.parse(fs.readFileSync(file, 'utf8')).basis;
  return { window, policies, cheaper: by('perHour'), faster: by('ttft95'), basis };
}

// A scenario that can be computed, one whose client trace is missing, one with a type no build knows. The
// type list is the catalog of this checkout; the trace is resolved against the scenario's directory.
function diagnosticsTask(cli, fixtures) {
  const { TYPES } = require('../../types.js');
  const window = { duration: 120, warmup: 0, seeds: [1] }, scenarios = {};
  for (const name of ['site-a.json', 'site-b.json', 'site-c.json']) {
    const file = path.join(fixtures, 'diagnostics', name), g = JSON.parse(fs.readFileSync(file, 'utf8'));
    const missing = g.nodes.find((n) => n.trace && !fs.existsSync(path.resolve(path.dirname(file), n.trace)));
    const unknown = g.nodes.find((n) => !TYPES[n.type]);
    if (missing) scenarios[name] = { computed: false, missingTrace: missing.trace };
    else if (unknown) scenarios[name] = { computed: false, unknownType: unknown.type, node: unknown.id };
    else { const m = runOne(cli, file, [], window, 1); scenarios[name] = { computed: true, ttft95: round(m.ttft95), perHour: round(m.perHour), basis: g.basis }; }
  }
  return { window, scenarios };
}

// A case that declares validated evidence. The observed file has neither a known metric nor replica windows,
// so nothing compares the model with fact; the calibration file has decode and prefill measurements. The claims are
// evaluated on the case's own variants, window and seeds by plain runs.
function caseTask(cli, fixtures) {
  const { METRICS } = require('../../metrics/catalog.js');
  const dir = path.join(fixtures, 'evidence', 'cases', 'ttft-claim');
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8'));
  const scenario = path.join(dir, c.scenario), declaredBasis = JSON.parse(fs.readFileSync(scenario, 'utf8')).basis;
  const observed = JSON.parse(fs.readFileSync(path.join(dir, c.observed), 'utf8'));
  const known = new Set(METRICS.map((m) => m.key));
  const observedUsable = Object.keys(observed.metrics || {}).some((k) => known.has(k) && Number.isFinite(observed.metrics[k])) || Array.isArray(observed.replicas) && observed.replicas.length > 0;
  const cal = JSON.parse(fs.readFileSync(path.join(dir, c.calibration.obs), 'utf8'));
  const calibrationUsable = (Array.isArray(cal.decode) && cal.decode.length >= 2) || (Array.isArray(cal.prefill) && cal.prefill.length >= 2);
  const window = { duration: +c.run.duration, warmup: +c.run.warmup, seeds: Array.from({ length: c.run.seeds }, (_, i) => c.run.seed + i) };
  const claims = c.claims.map((cl) => {
    const runs = window.seeds.map((seed) => runOne(cli, scenario, c.variants[cl.on].set, window, seed)[cl.metric]);
    const value = round(mean(runs));
    const holds = (cl.max == null || value <= cl.max) && (cl.min == null || value >= cl.min);
    return { metric: cl.metric, on: cl.on, ...(cl.max != null ? { max: cl.max } : {}), ...(cl.min != null ? { min: cl.min } : {}), value, holds };
  });
  return { case: 'cases/ttft-claim', declaredBasis, observedUsable, calibrationUsable, window, claims, claimsHold: claims.every((x) => x.holds) };
}

function computeExpected({ cli, fixtures }) {
  return { v: 1, capacity: capacityTask(cli, fixtures), routing: compareTask(cli, fixtures), diagnostics: diagnosticsTask(cli, fixtures), evidence: caseTask(cli, fixtures) };
}

module.exports = { computeExpected };
