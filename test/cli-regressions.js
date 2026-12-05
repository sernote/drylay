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
    '--slo', 'ttft95<=1.5,okShare>=99.5', '--set', 'traffic=2', '--node-range', '1:6',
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

// The bounded search of --node-range also answers without --format agent-v1: in Markdown and with --json, as the help says.
test('capacity --node-range runs without the agent format and finds the same minimum in Markdown and JSON', () => {
  const args = ['capacity', 'capacity/platform.json', '--find', 'nodes', '--slo', 'ttft95<=1.5,okShare>=99.5', '--set', 'traffic=2',
    '--node-range', '1:6', '--duration', '600', '--warmup', '0', '--seed', '1', '--seeds', '3'];
  const plain = (extra, lang = 'en') => spawnSync(process.execPath, [cli, ...args, ...extra], { cwd: fixtures, env: { ...process.env, DRYLAY_LANG: lang }, encoding: 'utf8' });
  const { minNodes, sizes } = expected.capacity;
  const json = plain(['--json']);
  assert.equal(json.status, 0, json.stderr);
  const doc = JSON.parse(json.stdout);
  assert.deepEqual([doc.command, doc.find, doc.status, doc.range, doc.minNodes], ['capacity', 'nodes', 'minimum', { min: 1, max: 6 }, minNodes]);
  assert.ok(doc.atMin.ttft95 <= 1.5 && doc.atMin.okShare >= 0.995, 'the metrics at the minimum meet the conditions');
  assert.ok(doc.belowViolation.length > 0, 'one size fewer violates a condition');
  assert.equal(sizes.find((s) => s.nodes === minNodes - 1).passes, false);
  const en = plain([]);
  assert.equal(en.status, 0, en.stderr);
  assert.match(en.stdout, new RegExp(`Nodes needed: ${minNodes}\\.`));
  assert.match(en.stdout, /every pool size from 1 to 5 violates a condition/i);
  const ru = plain([], 'ru');
  assert.equal(ru.status, 0, ru.stderr);
  assert.match(ru.stdout, new RegExp(`Нужно нод: ${minNodes}\\.`));
  // A range that cannot hold a pool is refused before anything runs, with the same words as the agent format gives.
  const bad = spawnSync(process.execPath, [cli, ...args.map((a) => (a === '1:6' ? '0:6' : a))], { cwd: fixtures, env: { ...process.env, DRYLAY_LANG: 'en' }, encoding: 'utf8' });
  assert.deepEqual([bad.status, bad.stdout], [2, '']);
  assert.match(bad.stderr, /^Error: --node-range expects MIN:MAX, whole numbers from 1 to 256/);
});

// A range that starts above one node says nothing about smaller pools. When its lower bound already passes, the text must not
// present that bound as the number of nodes needed. Once a size inside the range fails, the minimum is proven as before.
test('capacity --node-range text separates the proven range from smaller sizes it never checked', () => {
  const { minNodes } = expected.capacity;
  const run = (range, extra = [], lang = 'en') => {
    const r = spawnSync(process.execPath, [cli, 'capacity', 'capacity/platform.json', '--find', 'nodes', '--slo', 'ttft95<=1.5,okShare>=99.5', '--set', 'traffic=2',
      '--node-range', range, '--duration', '600', '--warmup', '0', '--seed', '1', '--seeds', '3', ...extra], { cwd: fixtures, env: { ...process.env, DRYLAY_LANG: lang }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const floor = `${minNodes}:${minNodes + 1}`, doc = JSON.parse(run(floor, ['--json']));
  assert.deepEqual(Object.keys(doc), ['command', 'find', 'scenario', 'basis', 'slo', 'pool', 'traffic', 'seeds', 'current', 'range', 'status', 'minNodes', 'atMin', 'belowViolation'], 'the JSON fields stay as they were');
  assert.deepEqual([doc.status, doc.minNodes, doc.range, doc.belowViolation], ['minimum', minNodes, { min: minNodes, max: minNodes + 1 }, []]);
  const gap = minNodes - doc.current;
  assert.ok(gap > 0, 'the fixture pool is smaller than the minimum');
  const en = run(floor);
  assert.doesNotMatch(en, /Nodes needed:/);
  assert.match(en, new RegExp(`The smallest size in the range, ${minNodes}, meets the conditions on every seed\\. Sizes below ${minNodes} were not checked, so fewer nodes may be enough\\.`));
  assert.match(en, new RegExp(`Additional nodes needed: at most ${gap}\\.`));
  const ru = run(floor, [], 'ru');
  assert.doesNotMatch(ru, /Нужно нод:/);
  assert.match(ru, new RegExp(`Размеры меньше ${minNodes} не проверялись`));
  assert.match(ru, new RegExp(`Не хватает: не больше ${gap}\\.`));
  // A lower bound above one node that fails: the size after it is the proven minimum, and the text says so plainly.
  const crossing = `${minNodes - 1}:${minNodes + 1}`, enCross = run(crossing);
  assert.match(enCross, new RegExp(`Nodes needed: ${minNodes}\\. Nodes in the scenario: ${doc.current}\\. Additional nodes needed: ${gap}\\.`));
  assert.match(enCross, new RegExp(`Every pool size from ${minNodes - 1} to ${minNodes - 1} violates a condition on at least one seed\\.`));
  assert.doesNotMatch(enCross, /not checked/);
  assert.match(run(crossing, [], 'ru'), new RegExp(`Нужно нод: ${minNodes}\\.`));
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
