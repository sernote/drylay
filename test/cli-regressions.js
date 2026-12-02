'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { computeExpected } = require('./cli-regressions/reference.js');
const expected = require('./cli-regressions/expected.json');

const cli = path.join(__dirname, '..', 'cli.js');
const fixtures = path.join(__dirname, 'cli-regressions', 'fixtures');
const round = (value) => Number(value.toPrecision(6));

function answer(args, exitCode = 0) {
  const run = spawnSync(process.execPath, [cli, ...args, '--format', 'agent-v1'], {
    cwd: fixtures,
    env: { ...process.env, DRYLAY_LANG: 'en' },
    encoding: 'utf8',
  });
  assert.equal(run.status, exitCode, run.stderr || String(run.error || args));
  return JSON.parse(run.stdout);
}

test('independent single-seed runs reproduce the saved numerical fixtures', () => {
  assert.deepEqual(computeExpected({ cli, fixtures }), expected);
});

test('capacity identifies the smallest pool that meets both conditions on every seed', () => {
  const { basis, result } = answer(['capacity', 'capacity/platform.json', '--find', 'nodes',
    '--slo', 'ttft95<=1.5,okShare>=99.5', '--set', 'traffic=2', '--node-range', '1:5',
    '--duration', '600', '--warmup', '0', '--seed', '1', '--seeds', '3']);
  const { sizes, minNodes } = expected.capacity;
  assert.equal(basis, expected.capacity.basis);
  assert.equal(result.search.status, 'minimum');
  assert.equal(result.search.minimum, minNodes);
  assert.deepEqual(result.search.refuted, sizes.filter((s) => !s.passes).map((s) => s.nodes));
  const winning = result.tested.find((row) => row.nodes === minNodes);
  const samples = winning.samples.map((s) => ({ seed: s.seed, ttft95: round(s.values[0]), okShare: round(s.values[1]) }));
  assert.deepEqual(samples, sizes.find((s) => s.nodes === minNodes).seeds.map(({ seed, ttft95, okShare }) => ({ seed, ttft95, okShare })));
});

test('routing comparison reports the paired latency and cost means for both policies', () => {
  const { basis, result } = answer(['compare', 'routing/routing.json', '--set-b', '@router.strategy=rr',
    '--duration', '300', '--warmup', '0', '--seed', '1', '--seeds', '3']);
  assert.equal(basis, expected.routing.basis);
  assert.deepEqual(result.seeds, { first: 1, count: 3 });
  for (const [variant, strategy] of [['a', 'affinity'], ['b', 'rr']]) {
    for (const [metric, value] of Object.entries(expected.routing.policies[strategy].mean)) {
      assert.equal(round(result.metrics[metric][variant].mean), value, strategy + ' ' + metric);
    }
  }
});

test('unavailable inputs produce actionable diagnostics and no simulation result', () => {
  const scenarios = expected.diagnostics.scenarios;
  const missing = answer(['run', 'diagnostics/site-a.json'], 2);
  assert.equal(missing.result, null);
  assert.equal(missing.error.code, 'trace_unreadable');
  assert.ok(missing.error.message.includes(scenarios['site-a.json'].missingTrace));
  const unknown = answer(['run', 'diagnostics/site-c.json'], 2);
  assert.equal(unknown.result, null);
  assert.equal(unknown.error.code, 'unsupported_node_type');
  assert.ok(unknown.error.message.includes(scenarios['site-c.json'].node));
  assert.ok(unknown.error.message.includes(scenarios['site-c.json'].unknownType));
});

test('case claims report the calculated values and distinguish them from validated evidence', () => {
  const { result, error, status } = answer(['case', 'run', 'evidence/cases/ttft-claim'], 1);
  assert.equal(status, 'failed');
  assert.equal(error.code, 'evidence_unconfirmed');
  assert.deepEqual(result.claims.map(({ metric, on, value, ok }) => ({ metric, on, value: round(value), holds: ok })),
    expected.evidence.claims.map(({ metric, on, value, holds }) => ({ metric, on, value, holds })));
});
