'use strict';
// --format agent-v1: one versioned JSON answer on standard output for check, run, compare and case run, with a recipe
// that names the build, the parameters in their original order and a SHA-256 of every input byte the call read. Every
// probe runs the real command line in its own process, from a working directory away from the checkout.
// Run: node test/agent-format.js
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const CLI = path.join(repo, 'cli.js');
const GATEWAY = path.join(repo, 'scenarios', 'gateway.json');
const temps = [];
const temp = (prefix = 'drylay-agent-format-') => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(dir); return dir; };
after(() => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true }); });

// The CLI in its own process: {status, stdout, stderr}. cwd defaults to a new empty directory; env adds variables.
function cli(args, { cwd = temp(), lang = 'en', node = [], env = {} } = {}) {
  const r = spawnSync(process.execPath, [...node, CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, cwd };
}
// The one JSON document on standard output; anything else there fails the probe.
const answer = (r) => { assert.doesNotThrow(() => JSON.parse(r.stdout), `stdout is one JSON document: ${r.stdout}\n${r.stderr}`); return JSON.parse(r.stdout); };
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const AGENT = ['--format', 'agent-v1'];
const SHORT = ['--duration', '120', '--warmup', '0', '--seed', '1', '--seeds', '1'];
const copyGateway = (dir, name = 'gateway.json') => { fs.copyFileSync(GATEWAY, path.join(dir, name)); return name; };

test('run answers with one versioned JSON: assumed evidence, the 891 requests of seed 1 and a recipe', () => {
  const dir = temp(), file = copyGateway(dir), r = cli(['run', file, ...SHORT, ...AGENT], { cwd: dir }), out = answer(r);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(out.v, 1);
  assert.equal(out.operation, 'run');
  assert.equal(out.status, 'ok');
  assert.equal(out.basis, 'assumed');
  assert.equal(out.result.metrics.arr.mean, 891);
  assert.deepEqual(Object.keys(out).slice(0, 7), ['v', 'operation', 'status', 'basis', 'result', 'warnings', 'recipe']);
  assert.ok(out.recipe && typeof out.recipe === 'object', 'a recipe');
  assert.deepEqual(fs.readdirSync(dir), [file], 'the call writes nothing');
});

test('run reports break-even against the external API as the mean over seeds, and null without one', () => {
  const day = path.join(repo, 'scenarios', 'day.json'), args = ['run', day, '--duration', '60', '--seed', '1', '--seeds', '2'];
  const per = JSON.parse(cli([...args, '--json']).stdout).runs.map((x) => x.even);
  const even = answer(cli([...args, ...AGENT])).result.even, mean = (k) => (per[0][k] + per[1][k]) / 2;
  assert.deepEqual(Object.keys(even), ['u', 'apiCall', 'ownCall', 'apiName', 'nApi']);
  assert.deepEqual([even.u, even.apiCall, even.ownCall, even.apiName, even.nApi], [mean('u'), mean('apiCall'), mean('ownCall'), 'External API', 1]);
  const line = cli(args).stdout.split('\n').filter((l) => /^Break-even/.test(l));
  assert.equal(line.length, 1);
  assert.match(line[0], /^Break-even, mean over seeds: the LLM pool costs less than "External API" above 25\.8 % utilization\. A call costs \$0\.00171 on the pool and \$0\.00135 through the API\.$/, line[0]);
  assert.match(cli(args, { lang: 'ru' }).stdout, /\nБезубыточность, среднее по seed: свои LLM-ноды дешевле «External API», когда пул загружен больше чем на 25\.8 %\./);
  const none = answer(cli(['run', GATEWAY, ...SHORT, ...AGENT]));
  assert.equal(none.result.even, null);
  assert.doesNotMatch(cli(['run', GATEWAY, ...SHORT]).stdout, /Break-even/);
});

test('an unknown parameter and an unknown command are different machine errors with exit code 2', () => {
  const field = cli(['run', GATEWAY, ...SHORT, '--set', '@llm.noSuchField=1', ...AGENT]), f = answer(field);
  assert.equal(field.status, 2);
  assert.equal(f.v, 1);
  assert.equal(f.status, 'error');
  assert.equal(f.error.code, 'unknown_parameter');
  assert.equal(f.error.field, '--set');
  for (const k of ['message', 'hint']) assert.equal(typeof f.error[k], 'string', k);
  const command = cli(['noSuchCommand', ...AGENT]), c = answer(command);
  assert.equal(command.status, 2);
  assert.equal(c.status, 'error');
  assert.equal(c.operation, 'noSuchCommand', 'the unknown name is kept as given');
  assert.equal(c.error.code, 'unknown_command');
  assert.notEqual(c.error.code, f.error.code);
});

// A copy of a bundled case whose scenario claims validated evidence without any calibration or observed file.
function unprovenCase() {
  const dir = path.join(temp(), 'unproven');
  fs.cpSync(path.join(repo, 'cases', 'timestamp-in-prompt'), dir, { recursive: true });
  const g = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8')); g.basis = 'validated';
  fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(g, null, 1) + '\n');
  return dir;
}

test('case run with unproven validated evidence keeps exit code 1 and names the reason', () => {
  const dir = unprovenCase(), r = cli(['case', 'run', dir, ...AGENT]), out = answer(r);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(out.operation, 'case.run');
  assert.equal(out.status, 'failed');
  assert.equal(out.result.ok, false);
  assert.equal(out.error.code, 'evidence_unconfirmed');
  assert.deepEqual(out.result.evidence.reasons.map((x) => x.code), ['no_calibration', 'no_observed']);
});

// ---------- refusals before any work ----------

// A directory holding the gateway, one bundled case and a hard link and a symbolic link to the gateway; snapshot()
// records every name with its bytes and inode, so a probe can prove that nothing was created, changed or replaced.
function sandbox() {
  const dir = temp(), file = copyGateway(dir);
  fs.cpSync(path.join(repo, 'cases', 'timestamp-in-prompt'), path.join(dir, 'case'), { recursive: true });
  fs.linkSync(path.join(dir, file), path.join(dir, 'hard.json'));
  fs.symlinkSync(file, path.join(dir, 'soft.json'));
  return dir;
}
function snapshot(dir) {
  const out = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name), rel = path.relative(dir, p), st = fs.lstatSync(p);
      if (e.isDirectory()) { out[rel + '/'] = st.ino; walk(p); } else out[rel] = [st.ino, e.isSymbolicLink() ? 'link:' + fs.readlinkSync(p) : sha256(fs.readFileSync(p))];
    }
  })(dir);
  return out;
}
const refused = (r, code, field) => {
  const out = answer(r);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual([out.v, out.status, out.result, out.recipe], [1, 'error', null, null]);
  assert.equal(out.error.code, code, JSON.stringify(out.error));
  if (field !== undefined) assert.equal(out.error.field, field);
  assert.ok(out.error.message && out.error.hint, 'words for a person and a way to fix it');
  assert.ok(r.stderr.length > 0, 'the process diagnostic stays on standard error');
  return out;
};

test('commands and modifiers that write, other formats and -o are refused before anything is read or written', () => {
  const dir = sandbox(), before = snapshot(dir), run = ['run', 'gateway.json', ...SHORT, ...AGENT];
  const cases = [
    [['case', 'new', 'fresh', ...AGENT], 'write_refused', 'command', 'case.new'],
    [['case', 'record', 'case', ...AGENT], 'write_refused', 'command', 'case.record'],
    [['calibrate', '--obs', path.join(repo, 'examples', 'observed-node.json'), '--apply', 'gateway.json', ...AGENT], 'write_refused', '--apply', 'calibrate'],
    [['backtest', 'gateway.json', '--obs', path.join(repo, 'examples', 'observed-window.json'), '--mark', ...AGENT], 'write_refused', '--mark', 'backtest'],
    [[...run, '-o', 'out.json'], 'output_conflict', '-o', 'run'],
    [[...run, '--out', 'out.json'], 'output_conflict', '-o', 'run'],
    [[...run, '--json'], 'format_conflict', '--json', 'run'],
    [[...run, '--csv'], 'format_conflict', '--csv', 'run'],
    [[...run, '--format', 'csv'], 'format_conflict', '--format', 'run'],
    [['sweep', 'gateway.json', '--vary', 'traffic=1,2', ...AGENT], 'unsupported_format', '--format', 'sweep'],
    [['schema', ...AGENT], 'unsupported_format', '--format', 'schema'],
    [['help', ...AGENT], 'unsupported_format', '--format', 'help'],
    [['case', 'check', ...AGENT], 'unsupported_format', '--format', 'case.check'],
    [[...run, '--help'], 'unsupported_format', '--help', 'run'],
    [['run', 'gateway.json', '--slo', 'ttft95<=1', ...AGENT], 'flag_not_applicable', '--slo', 'run'],
    [['run', 'gateway.json', '--bogus', ...AGENT], 'unknown_flag', '--bogus', 'run'],
    [['run', 'gateway.json', '--seed', ...AGENT], 'missing_value', '--seed', 'run'],
    [['check', ...AGENT], 'missing_argument', 'scenario', 'check'],
    [[...AGENT], 'missing_command', 'command', null],
    [['case', 'frob', 'x', ...AGENT], 'unknown_command', 'command', 'case frob'],
  ];
  for (const [args, code, field, operation] of cases) {
    const out = refused(cli(args, { cwd: dir }), code, field);
    assert.equal(out.operation, operation, args.join(' '));
    assert.deepEqual(snapshot(dir), before, args.join(' '));
  }
});

test('the catalog lists capacity among the commands that answer in agent-v1, with its limits and outcomes', () => {
  const top = answer(cli(['schema', '--json'])), ops = Object.fromEntries(top.operations.map((o) => [o.id, o]));
  for (const id of ['run', 'compare', 'check', 'case.run', 'capacity']) assert.ok(ops[id].formats.includes('agent-v1'), id);
  for (const id of ['sweep', 'calibrate', 'backtest', 'case.record', 'case.new']) assert.equal(ops[id].formats.includes('agent-v1'), false, id);
  assert.equal(top.operations.some((o) => 'unavailableFormats' in o), false, 'no command announces a format it does not give');
  assert.deepEqual(top.agent.statuses, ['ok', 'failed', 'error']);
  const capacity = answer(cli(['schema', '--json', '--topic', 'command.capacity']));
  assert.equal(capacity.agent.format, 'agent-v1');
  assert.equal('available' in capacity.agent, false);
  assert.deepEqual(capacity.agent.flags.map((f) => f.flag), ['--format', '--report-file']);
  assert.ok(capacity.flags.some((f) => f.flag === '--node-range'), '--node-range is a flag of capacity in every format');
  assert.deepEqual(capacity.agent.limits, { nodes: { min: 1, max: 256 }, pairs: 3000, steps: 12000000, stepSeconds: 0.01, samples: 5 });
  assert.deepEqual(capacity.agent.outcomes, { nodes: ['minimum', 'feasible', 'incomplete', 'infeasible'], traffic: ['bracketed', 'no_failure_observed', 'no_pass_observed', 'incomplete'] });
  assert.deepEqual(capacity.agent.result, ['find', 'pool', 'traffic', 'current', 'baseRps', 'seeds', 'conditions', 'search', 'budget', 'tested']);
  const run = answer(cli(['schema', '--json', '--topic', 'command.run']));
  assert.deepEqual(run.agent.flags.map((f) => f.flag), ['--format', '--report-file'], '--node-range belongs to capacity alone');
  assert.deepEqual(run.agent.result, ['window', 'seeds', 'metrics', 'needAtLeast', 'errors', 'nodes', 'even']);
  assert.ok(run.writes.some((w) => w.flag === '--report-file'), 'the report is a discoverable write');
  for (const id of ['compare', 'check', 'case.run']) assert.ok(answer(cli(['schema', '--json', '--topic', 'command.' + id])).agent.result.length > 0, id);
});

// ---------- capacity ----------

// The price counterexample: twice the traffic of the bundled gateway in a 60 s window from seed 1, three seeds, with a
// cost limit that only five nodes meet. Independent runs of each size 1–6 found that only five passes all three conditions.
const PRICE = ['--find', 'nodes', '--traffic', '2', '--slo', 'ttft95<=1.5,okShare>=99.5,perHour<=30.01', '--duration', '60', '--warmup', '0', '--seed', '1', '--seeds', '3'];
const PRICE_MISS = ['--find', 'nodes', '--traffic', '2', '--slo', 'ttft95<=1.5,okShare>=99.5,perHour<=25.01', '--duration', '60', '--warmup', '0', '--seed', '1', '--seeds', '3'];
const capacity = (args, o) => cli(['capacity', GATEWAY, ...args], o);
// A row of result.tested refers to result.conditions by index: the values of one metric in its samples, its summary, and
// the values its violation names.
const at = (res, metric) => res.conditions.findIndex((c) => c.metric === metric);
const sampled = (res, row, metric) => row.samples.map((x) => x.values[at(res, metric)]);
const summary = (res, row, metric) => row.conditions[at(res, metric)];
const broken = (res, row) => row.violation.conditions.map((c) => [res.conditions[c.condition].metric, c.value]);

test('capacity in a node range proves the minimum the legacy bisection misses, with the evidence of every size', () => {
  const legacy = JSON.parse(capacity([...PRICE_MISS, '--json']).stdout);
  assert.equal(legacy.minNodes, null, 'the legacy search skips the passing size');
  assert.deepEqual(Object.keys(legacy), ['command', 'find', 'scenario', 'basis', 'slo', 'pool', 'traffic', 'seeds', 'current', 'minNodes', 'atMin', 'belowViolation'], 'the legacy JSON gains no field');
  const r = capacity([...PRICE, ...AGENT, '--node-range', '1:6']), out = answer(r), res = out.result;
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([out.operation, out.status, out.basis], ['capacity', 'ok', 'assumed']);
  assert.deepEqual([res.find, res.pool, res.traffic, res.current], ['nodes', '@llm', 2, 3]);
  assert.deepEqual(res.seeds, { first: 1, count: 3 });
  assert.deepEqual(res.conditions, [{ metric: 'ttft95', op: '<=', threshold: 1.5, unit: 's' }, { metric: 'okShare', op: '>=', threshold: 0.995, unit: 'share' }, { metric: 'perHour', op: '<=', threshold: 30.01, unit: 'USD/h' }]);
  assert.deepEqual([res.search.method, res.search.range, res.search.status, res.search.minimum, res.search.smallestPassing, res.search.unknown, res.search.stopped],
    ['ascending', { min: 1, max: 6 }, 'minimum', 6, 6, [], null]);
  assert.deepEqual(res.tested.map((t) => [t.nodes, t.outcome]), [[1, 'fail'], [2, 'fail'], [3, 'fail'], [4, 'fail'], [5, 'fail'], [6, 'pass']]);
  const six = res.tested[5];
  assert.deepEqual(six.window, { duration: 60, warmup: 0, unit: 's' });
  assert.deepEqual([six.seeds, six.omitted, six.samples.map((x) => x.seed), 'violation' in six], [{ checked: 3, passed: 3, ranges: [[1, 3]] }, 0, [1, 2, 3], false]);
  assert.deepEqual(sampled(res, six, 'ttft95').map((v) => +v.toFixed(3)), [0.814, 1.264, 0.76]);
  assert.deepEqual(sampled(res, six, 'okShare'), [1, 1, 1]);
  for (const v of sampled(res, six, 'perHour')) assert.ok(Math.abs(v - 30) < 1e-9, `$${v} per hour`);
  const ttft = summary(res, six, 'ttft95');
  assert.deepEqual([ttft.condition, ttft.met, +ttft.min.toFixed(3), +ttft.max.toFixed(3), ttft.worst.seed, +ttft.worst.value.toFixed(3)], [0, 3, 0.76, 1.264, 2, 1.264]);
  assert.deepEqual([summary(res, six, 'okShare').worst.value, summary(res, six, 'okShare').met], [1, 3]);
  for (const t of res.tested.slice(0, 5)) {
    assert.deepEqual([t.outcome, t.seeds, 'samples' in t], ['fail', { checked: 1, passed: 0, ranges: [[1, 1]] }, false], `size ${t.nodes}`);
    assert.equal(t.violation.seed, 1);
    assert.ok(t.violation.conditions.length > 0, `size ${t.nodes} carries a violation`);
    for (const c of t.violation.conditions) {
      const k = res.conditions[c.condition];
      assert.ok(typeof c.value === 'number' && (k.op === '<=' ? c.value > k.threshold : c.value < k.threshold), `size ${t.nodes}: ${k.metric} ${c.value} really breaks ${k.op} ${k.threshold} ${k.unit}`);
    }
  }
  assert.deepEqual(broken(res, res.tested[4]).map(([m, v]) => [m, +v.toFixed(3)]), [['ttft95', 4.993]], 'five nodes are too slow on seed 1');
  assert.deepEqual(res.budget, { pairs: { limit: 3000, used: 8 }, steps: { limit: 12000000, used: 48000 } });
  assert.deepEqual(out.recipe.budget, { pairs: 3000, steps: 12000000 });
  assert.deepEqual(out.recipe.argv.slice(2), [...PRICE, ...AGENT, '--node-range', '1:6']);
  assert.deepEqual(out.recipe.conditions, res.conditions);
});

test('capacity without a range reports the coverage of its bisection, capped at 256 nodes, and that it found no answer', () => {
  const r = capacity([...PRICE_MISS, ...AGENT]), out = answer(r), search = out.result.search;
  assert.equal(r.status, 0, 'an incomplete search keeps the exit code of capacity');
  assert.deepEqual([out.status, out.error.code, out.error.field], ['failed', 'search_incomplete', '--node-range']);
  assert.deepEqual([search.method, search.range, search.status, search.minimum, search.smallestPassing], ['bisection', { min: 1, max: 256 }, 'incomplete', null, null]);
  assert.deepEqual(out.result.tested.map((t) => t.nodes), [3, 6, 12, 24, 48, 96, 192, 256]);
  assert.deepEqual(search.unknown[0], [1, 2]);
  assert.ok(out.result.tested.every((t) => t.outcome === 'fail'));
  // The same request with two conditions passes at 6 after a failing 5: feasible, but 1 and 2 were never checked.
  const two = answer(capacity(['--find', 'nodes', '--traffic', '2', '--slo', 'ttft95<=1.5,okShare>=99.5', '--duration', '60', '--warmup', '0', '--seed', '1', '--seeds', '3', ...AGENT]));
  assert.deepEqual([two.status, two.result.search.status, two.result.search.minimum, two.result.search.smallestPassing, two.result.search.unknown], ['ok', 'feasible', null, 6, [[1, 2]]]);
});

test('every size of a range failing is infeasible, a failed result that keeps its coverage; 256 is a valid size', () => {
  const r = capacity(['--find', 'nodes', '--slo', 'perHour<=0', '--duration', '1', '--warmup', '0', '--seed', '1', '--seeds', '2', '--set', 'pool:@llm=256', '--node-range', '255:256', ...AGENT]), out = answer(r);
  assert.equal(r.status, 0);
  assert.deepEqual([out.status, out.error.code, out.error.field, out.result.current], ['failed', 'no_passing_size', '--slo', 256]);
  assert.deepEqual([out.result.search.status, out.result.search.refuted, out.result.search.unknown], ['infeasible', [255, 256], []]);
  assert.deepEqual(out.result.tested.map((t) => [t.nodes, t.seeds.checked, t.violation.seed]), [[255, 1, 1], [256, 1, 1]], 'one violating seed refutes a size');
});

// Independent one-seed CLI runs of the bundled gateway in a 120 s window without warmup.
const TRAFFIC = ['--duration', '120', '--warmup', '0', '--seed', '1', '--seeds', '3'];
test('capacity of traffic names the tested passing and failing multipliers, or the one it lacks, and claims no maximum', () => {
  const all = answer(capacity(['--slo', 'perHour>=0', ...TRAFFIC, ...AGENT]));
  assert.deepEqual([all.status, all.result.find, all.result.baseRps], ['ok', 'traffic', 8]);
  assert.deepEqual([all.result.search.status, all.result.search.highestPassing, all.result.search.lowestFailing, all.result.search.width], ['no_failure_observed', 64, null, null]);
  assert.deepEqual(all.result.search.range, { min: 1 / 64, max: 64 });
  const top = all.result.tested.find((t) => t.factor === 64);
  assert.deepEqual(sampled(all.result, top, 'perHour').map((v) => +v.toFixed(6)), [15, 15, 15]);
  assert.equal(JSON.parse(capacity(['--slo', 'perHour>=0', ...TRAFFIC, '--json']).stdout).failsAt, null);
  for (const [seed, ttft] of [[1, 27.02220500743829], [2, 27.123075483392682], [3, 27.474489299290934]]) {
    const run = JSON.parse(capacity(['--slo', 'perHour>=0', '--duration', '120', '--warmup', '0', '--seed', String(seed), '--seeds', '1', '--json']).stdout);
    assert.ok(Math.abs(run.atLimit.ttft95 - ttft) < 1e-9, `seed ${seed} at 64×`);
  }

  const none = capacity(['--slo', 'perHour<=0', ...TRAFFIC, ...AGENT]), no = answer(none);
  assert.equal(none.status, 0);
  assert.deepEqual([no.status, no.error.code, no.error.field], ['failed', 'no_passing_multiplier', '--slo']);
  assert.deepEqual([no.result.search.status, no.result.search.highestPassing, no.result.search.lowestFailing, no.result.search.width], ['no_pass_observed', null, 1 / 64, null]);
  const last = no.result.tested[no.result.tested.length - 1];
  assert.deepEqual([last.factor, last.outcome, last.seeds.checked, last.violation.seed], [1 / 64, 'fail', 1, 1]);
  assert.ok(Math.abs(broken(no.result, last)[0][1] - 15) < 1e-9);
  assert.equal(JSON.parse(capacity(['--slo', 'perHour<=0', ...TRAFFIC, '--json']).stdout).failsAt, 1 / 32, 'the legacy JSON keeps its value');

  const two = answer(capacity(['--slo', 'ttft95<=1.5,okShare>=99.5', ...TRAFFIC, ...AGENT])), s = two.result.search;
  assert.deepEqual([two.status, s.status, s.highestPassing, s.lowestFailing, s.width, s.stopped], ['ok', 'bracketed', 1.046875, 1.0625, 0.015625, null]);
  const pass = two.result.tested.find((t) => t.factor === 1.046875), fail = two.result.tested.find((t) => t.factor === 1.0625);
  assert.deepEqual(sampled(two.result, pass, 'ttft95').map((v) => +v.toFixed(6)), [1.363965, 0.57536, 1.419077]);
  assert.deepEqual([fail.seeds, fail.violation.seed], [{ checked: 3, passed: 2, ranges: [[1, 3]] }, 3], 'seeds 1 and 2 pass at 1.0625, seed 3 fails');
  assert.deepEqual(broken(two.result, fail).map(([m, v]) => [m, +v.toFixed(6)]), [['ttft95', 1.860099]]);
  assert.deepEqual(two.result.conditions[fail.violation.conditions[0].condition], { metric: 'ttft95', op: '<=', threshold: 1.5, unit: 's' });
});

// A preloaded probe that counts copies and changes of the graph and engine steps; every process adds its counts to one
// file at exit, so counts() covers every call made with this probe.
// root is the checkout whose CLI runs: this one or a private edition.
function probe(root = repo) {
  const dir = temp(), out = path.join(dir, 'counts.json'), file = path.join(dir, 'probe.cjs');
  fs.writeFileSync(file, `const fs = require('node:fs'), V = require(${JSON.stringify(path.join(root, 'experiments', 'variants.js'))}), { Sim } = require(${JSON.stringify(path.join(root, 'sim.js'))});
const counts = { cloneGraph: 0, withSets: 0, setPool: 0, applySet: 0, step: 0 };
for (const k of ['cloneGraph', 'withSets', 'setPool', 'applySet']) { const f = V[k]; V[k] = function (...a) { counts[k]++; return f.apply(this, a); }; }
const step = Sim.prototype.step; Sim.prototype.step = function (...a) { counts.step++; return step.apply(this, a); };
process.on('exit', () => {
  const total = fs.existsSync(${JSON.stringify(out)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(out)}, 'utf8')) : {};
  for (const k of Object.keys(counts)) total[k] = (total[k] || 0) + counts[k];
  fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(total));
});`);
  return { node: ['--require', file], counts: () => JSON.parse(fs.readFileSync(out, 'utf8')) };
}
const untouched = { cloneGraph: 0, withSets: 0, setPool: 0, applySet: 0, step: 0 };

test('capacity refuses a pool size over 256 before it copies the graph, even when a later override would shrink it', () => {
  const p = probe();
  refused(capacity([...PRICE, '--set', 'pool:@llm=257', '--set', 'pool:@llm=3', '--node-range', '1:5', ...AGENT], { node: p.node }), 'pool_size_limit', '--set');
  assert.deepEqual(p.counts(), untouched);
  for (const bad of ['0', '1.5', '2e2', 'x', '9007199254740993']) refused(capacity([...PRICE, '--set', `pool:@llm=${bad}`, ...AGENT]), 'pool_size_limit', '--set');
  // A scenario whose pool already holds 257 nodes.
  const dir = temp(), g = JSON.parse(fs.readFileSync(GATEWAY, 'utf8')), llm = g.nodes.find((n) => n.type === 'llm');
  for (let k = g.nodes.filter((n) => n.type === 'llm').length; k < 257; k++) g.nodes.push({ ...llm, id: `extra-${k}`, name: `LLM-x${k}` });
  fs.writeFileSync(path.join(dir, 'big.json'), JSON.stringify(g));
  const q = probe();
  refused(cli(['capacity', 'big.json', ...PRICE, '--node-range', '1:5', ...AGENT], { cwd: dir, node: q.node }), 'pool_size_limit', '--pool');
  assert.deepEqual(q.counts(), untouched);
  // Overrides that each stay within 256 but leave the searched pool with 399 nodes, sized on the pools they select
  // before the graph is copied: the same refusal, never a graph of 399 models. A later change that would shrink the pool
  // changes a pool of 399 nodes, so it is refused as well.
  const r = probe(), grown = ['--set', 'pool:@llm=200', '--set', 'pool:LLM-2=200'];
  const over = refused(capacity([...PRICE, ...grown, '--node-range', '1:5', ...AGENT], { node: r.node }), 'pool_size_limit', '--pool');
  assert.equal(over.error.message, 'The pool @llm has 399 nodes. capacity searches pools of 1 to 256 nodes.');
  const shrunk = refused(capacity([...PRICE, ...grown, '--set', 'pool:@llm=5', '--node-range', '1:5', ...AGENT], { node: r.node }), 'pool_size_limit', '--set');
  assert.equal(shrunk.error.message, 'The pool @llm has 399 nodes. capacity searches pools of 1 to 256 nodes.');
  assert.deepEqual(r.counts(), untouched);
});

// A pool: change can select the copies an earlier one made, by a pattern of their names or by their IDs; each is sized as
// the engine will build it, so 256 models run and 257 are refused before any copy.
test('capacity sizes a change of the copies an earlier change made as the engine builds them', () => {
  const sized = (sets, o) => capacity(['--find', 'nodes', '--node-range', '1:1', '--slo', 'perHour>=0', '--duration', '1', '--warmup', '0', '--seed', '1', '--seeds', '1', ...sets.flatMap((x) => ['--set', x]), ...AGENT], o);
  for (const sets of [['pool:@llm=200', 'pool:LLM#*=253'], ['pool:@llm=200', 'pool:n4~200=57']]) {
    const ok = answer(sized(sets));
    assert.deepEqual([ok.status, ok.result.current, ok.result.search.minimum], ['ok', 256, 1], sets.join(' '));
    const p = probe(), last = sets[1].replace(/\d+$/, (n) => String(+n + 1));
    const no = refused(sized([sets[0], last], { node: p.node }), 'pool_size_limit', '--pool');
    assert.equal(no.error.message, 'The pool @llm has 257 nodes. capacity searches pools of 1 to 256 nodes.', last);
    assert.deepEqual(p.counts(), untouched);
  }
});

test('capacity checks the range, seeds, multiplier and selector before it reads or changes anything', () => {
  const p = probe(), dir = sandbox(), before = snapshot(dir), at = (args) => cli(['capacity', 'gateway.json', ...args], { cwd: dir, node: p.node });
  for (const range of ['0:5', '5:1', '1:257', 'a:b', '1.5:3', '1e2:3', '3', '1:2:3', '-1:5', '99999999999999999999:1']) refused(at([...PRICE, '--node-range', range, ...AGENT]), 'invalid_node_range', '--node-range');
  refused(at(['--slo', 'ttft95<=1.5', '--node-range', '1:5', ...AGENT]), 'flag_not_applicable', '--node-range');
  refused(at(['--slo', 'ttft95<=1.5', '--pool', '@llm', ...AGENT]), 'flag_not_applicable', '--pool');
  refused(at(['--slo', 'ttft95<=1.5', '--find', 'pools', ...AGENT]), 'allowed_values', '--find');
  refused(at([...PRICE, '--seeds', '3001', ...AGENT]), 'too_many_seeds', '--seeds');
  refused(at([...PRICE, '--seeds', '99999999999999999999', ...AGENT]), 'too_many_seeds', '--seeds');
  for (const f of ['0', 'x', 'Infinity']) refused(at([...PRICE, '--traffic', f, ...AGENT]), 'traffic_factor', '--traffic');
  refused(at(['--find', 'nodes', ...AGENT]), 'missing_argument', '--slo');
  refused(cli(['run', 'gateway.json', '--node-range', '1:5', ...AGENT], { cwd: dir, node: p.node }), 'flag_not_applicable', '--node-range');
  assert.deepEqual(p.counts(), untouched);
  // A selector is matched in the scenario after its overrides, so it is read and copied once, never resized or run.
  const q = probe();
  refused(cli(['capacity', 'gateway.json', ...PRICE, '--pool', 'Nobody', ...AGENT], { cwd: dir, node: q.node }), 'pool_not_found', '--pool');
  assert.deepEqual(q.counts(), { ...untouched, withSets: 1 });
  assert.deepEqual(snapshot(dir), before);
  // Without the agent format capacity checks the range with the same words, before it reads anything.
  for (const [args, words] of [[[...PRICE, '--node-range', '0:5'], /^Error: --node-range expects MIN:MAX/], [['--slo', 'ttft95<=1.5', '--node-range', '1:5'], /^Error: --node-range applies only to --find nodes\./]]) {
    const legacy = cli(['capacity', 'missing.json', ...args], { cwd: dir });
    assert.deepEqual([legacy.status, legacy.stdout], [2, ''], args.join(' '));
    assert.match(legacy.stderr, words);
  }
});

// Seeds are whole numbers a run can name exactly: the first and the last of the requested ones, checked as given.
test('capacity runs exactly the seeds asked for or refuses them: no rounded, truncated or replaced seed or count', () => {
  const second = ['--find', 'nodes', '--node-range', '1:1', '--slo', 'perHour>=0', '--duration', '1', '--warmup', '0', ...AGENT];
  const p = probe(), ask = (seed, seeds) => capacity([...second, '--seed', seed, '--seeds', seeds], { node: p.node });
  const max = String(Number.MAX_SAFE_INTEGER);
  for (const [seed, seeds, field] of [['9007199254740993', '1', '--seed'], ['9007199254740992', '1', '--seed'], [max, '2', '--seeds'], ['9007199254740990', '3', '--seeds'],
    ['7abc', '1', '--seed'], ['1.5', '1', '--seed'], ['1e3', '1', '--seed'], ['1', '2.5', '--seeds'], ['1', '1e3', '--seeds'], ['1', '0', '--seeds'], ['1', '3abc', '--seeds']]) {
    refused(ask(seed, seeds), 'invalid_number', field);
  }
  assert.deepEqual(p.counts(), untouched);
  for (const [seed, seeds] of [[max, '1'], ['9007199254740990', '2'], ['007', '2']]) {
    const out = answer(ask(seed, seeds)), first = +seed, count = +seeds;
    assert.equal(out.status, 'ok', JSON.stringify(out.error));
    assert.deepEqual([out.result.seeds, out.recipe.seed, out.recipe.seeds], [{ first, count }, first, count]);
    assert.deepEqual(out.result.tested[0].samples.map((x) => x.seed), Array.from({ length: count }, (_, i) => first + i));
    assert.deepEqual(out.result.tested[0].seeds.ranges, [[first, first + count - 1]]);
  }
  // The legacy capacity keeps reading these numbers as before.
  const legacy = JSON.parse(capacity(['--find', 'nodes', '--slo', 'perHour>=0', '--duration', '1', '--warmup', '0', '--seed', '7abc', '--seeds', '0', '--json']).stdout);
  assert.equal(legacy.seeds, 1);
});

test('capacity reserves each run against the step budget: a window too long for it runs nothing and says so', () => {
  const p = probe(), r = capacity([...PRICE, '--duration', '120000', '--warmup', '1', '--node-range', '1:5', ...AGENT], { node: p.node }), out = answer(r);
  assert.equal(r.status, 0);
  assert.deepEqual([out.status, out.error.code, out.result.search.status, out.result.tested], ['failed', 'search_incomplete', 'incomplete', []]);
  assert.deepEqual(out.result.search.stopped, { code: 'steps', limit: 12000000, used: 0, next: { nodes: 1, seed: 1, steps: 12000100 } });
  assert.equal(p.counts().step, 0);
  // Without --duration the default window of 600 s counts as well.
  const inferred = answer(capacity(['--find', 'nodes', '--slo', 'ttft95<=1.5', '--warmup', '120000', ...AGENT]));
  assert.deepEqual(inferred.result.search.stopped.next, { nodes: 3, seed: 7, steps: 12060000 });
});

test('capacity writes its detailed record only to the report file, never over an input, and replays from its recipe', () => {
  const dir = sandbox(), before = snapshot(dir), args = ['capacity', 'gateway.json', ...PRICE, '--node-range', '5:6', ...AGENT];
  const plain = answer(cli(args, { cwd: dir }));
  assert.deepEqual(snapshot(dir), before, 'without the flag nothing is written');
  assert.deepEqual(plain.result.tested.map((t) => (t.samples || []).map((x) => x.values.length)), [[], [3, 3, 3]], 'standard output carries the condition metrics only');
  for (const target of ['gateway.json', 'hard.json', 'soft.json', path.join(dir, 'soft.json')]) {
    refused(cli([...args, '--report-file', target], { cwd: dir }), 'report_collision', '--report-file');
    assert.deepEqual(snapshot(dir), before, target);
  }
  const asked = answer(cli([...args, '--report-file', 'capacity-report.json'], { cwd: dir }));
  assert.deepEqual(asked.result, plain.result);
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'capacity-report.json'), 'utf8'));
  assert.deepEqual([report.result, report.recipe], [plain.result, asked.recipe]);
  assert.equal(report.detail.command, 'capacity');
  assert.deepEqual(report.detail.observations.map((x) => [x.nodes, x.seed, x.ok]), [[5, 1, false], [6, 1, true], [6, 2, true], [6, 3, true]]);
  assert.equal(typeof report.detail.observations[1].metrics.arr, 'number', 'every metric of every run');
  assert.equal(typeof report.detail.observations[1].metrics.tokPerSec, 'number');
  const replay = answer(cli(asked.recipe.argv, { cwd: dir }));
  assert.deepEqual(replay.result, plain.result);
});

// One size that passes 300 seeds: standard output summarizes the seeds, the report keeps every run.
test('a large passing seed set stays a short answer: counts, ranges, worst values and five samples; the report has every run', () => {
  const dir = temp(), args = ['--find', 'nodes', '--node-range', '1:1', '--slo', 'perHour>=0', '--duration', '1', '--warmup', '0', '--seed', '1', '--seeds', '300', ...AGENT];
  const r = capacity([...args, '--report-file', 'r.json'], { cwd: dir }), out = answer(r), res = out.result;
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Buffer.byteLength(r.stdout) < 4096, `the answer stays under 4 KiB: ${Buffer.byteLength(r.stdout)} bytes`);
  assert.deepEqual([res.search.status, res.search.minimum, res.tested.length], ['minimum', 1, 1]);
  const row = res.tested[0];
  assert.deepEqual([row.seeds, row.samples.map((x) => x.seed), row.omitted], [{ checked: 300, passed: 300, ranges: [[1, 300]] }, [1, 2, 3, 4, 5], 295]);
  assert.deepEqual(res.conditions, [{ metric: 'perHour', op: '>=', threshold: 0, unit: 'USD/h' }], 'each condition with its unit once');
  const cost = row.conditions[0];
  assert.deepEqual([cost.condition, cost.met, typeof cost.min, typeof cost.max, typeof cost.worst.seed], [0, 300, 'number', 'number', 'number']);
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'r.json'), 'utf8'));
  assert.equal(report.detail.observations.length, 300);
  assert.deepEqual(report.detail.observations.map((x) => x.seed), Array.from({ length: 300 }, (_, i) => i + 1));
  assert.ok(report.detail.observations.every((x) => typeof x.metrics.perHour === 'number'));
  assert.equal(Math.min(...report.detail.observations.map((x) => x.metrics.perHour)), cost.worst.value, 'the worst value is a real run');
});

test('capacity answers share keys, codes and numbers in English and Russian', () => {
  for (const args of [[...PRICE, '--node-range', '4:5'], ['--slo', 'perHour<=0', '--duration', '30', '--warmup', '0', '--seeds', '1'], [...PRICE, '--node-range', '0:5']]) {
    const en = answer(capacity([...args, ...AGENT])), ru = answer(capacity([...args, ...AGENT], { lang: 'ru' }));
    const kinds = (x) => (typeof x === 'string' ? 'string' : Array.isArray(x) ? x.map(kinds) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, kinds(v)])) : x);
    assert.deepEqual(kinds({ ...ru, recipe: null }), kinds({ ...en, recipe: null }), args.join(' '));
    assert.deepEqual(ru.recipe, en.recipe);
    if (en.error) { assert.deepEqual([ru.error.code, ru.error.field], [en.error.code, en.error.field]); assert.notEqual(ru.error.message, en.error.message); }
  }
});

// ---------- the legacy interface ----------

test('without the explicit pair the legacy interface keeps its texts, JSON and exceptions', () => {
  const legacy = (args) => cli(args, { cwd: repo });
  const unknownFormat = legacy(['run', 'scenarios/gateway.json', '--format', 'json']);
  assert.deepEqual([unknownFormat.status, unknownFormat.stdout], [2, '']);
  assert.equal(unknownFormat.stderr, 'Error: Unknown flag --format. Flags for run: --duration, --warmup, --seed, --seeds, --set, --event, --json, -o.\n');
  const report = legacy(['run', 'scenarios/gateway.json', '--report-file', 'x.json']);
  assert.deepEqual([report.status, report.stdout], [2, '']);
  assert.match(report.stderr, /^Error: Unknown flag --report-file\./);
  const command = legacy(['noSuchCommand']);
  assert.deepEqual([command.status, command.stdout], [2, '']);
  assert.match(command.stderr, /^Error: Unknown command "noSuchCommand"\.\n\ndrylay — /);
  const json = JSON.parse(legacy(['run', 'scenarios/gateway.json', ...SHORT, '--json']).stdout);
  assert.equal(json.command, 'run');
  assert.equal(json.runs[0].arr, 891);
  assert.equal('recipe' in json, false, 'the legacy JSON gains no field');
  const csv = legacy(['sweep', 'scenarios/gateway.json', '--vary', 'traffic=1,2', ...SHORT, '--metrics', 'arr', '--csv']);
  assert.equal(csv.status, 0, csv.stderr);
  assert.match(csv.stdout, /^traffic,Requests\n1,891\n2,/);
});

test('main(argv) returns the answer, and an error throws with the answer as its standard output', () => {
  const { main, lastExit, resetExit } = require('../cli.js');
  const out = JSON.parse(main(['run', GATEWAY, ...SHORT, ...AGENT]));
  assert.equal(out.result.metrics.arr.mean, 891);
  assert.throws(() => main(['run', GATEWAY, '--set', '@nosuch.x=1', ...AGENT]), (e) => JSON.parse(e.stdout).error.code === 'node_not_found' && e.info.field === '--set');
  assert.throws(() => main(['noSuchCommand']), (e) => e.stdout === undefined && /^Unknown command/.test(e.message));
  resetExit();
  const failed = JSON.parse(main(['case', 'run', unprovenCase(), ...AGENT]));
  assert.deepEqual([failed.status, lastExit()], ['failed', 1]);
  resetExit();
});

// ---------- compare ----------

test('compare reports both sides with units, paired seeds and each side of the SLO; overrides keep their order', () => {
  const dir = temp(), file = copyGateway(dir);
  const args = ['compare', file, '--set-b', '@router.strategy=rr', '--set', 'traffic=1.2', '--set-b', '@router.strategy=rr', '--set', 'cfg.thr=80',
    '--slo', 'ttft95<=0.0001,okShare>=99', '--duration', '120', '--warmup', '0', '--seed', '3', '--seeds', '2', ...AGENT];
  const r = cli(args, { cwd: dir }), out = answer(r);
  assert.equal(r.status, 0, 'an unmet SLO keeps the exit code of compare');
  assert.equal(out.operation, 'compare');
  assert.equal(out.status, 'failed');
  assert.equal(out.error.code, 'slo_violated');
  assert.deepEqual(out.result.seeds, { first: 3, count: 2 });
  assert.deepEqual(out.result.window, { duration: 120, warmup: 0, unit: 's' });
  const ttft = out.result.metrics.ttft95;
  assert.equal(ttft.unit, 's');
  assert.equal(typeof ttft.a.mean, 'number');
  assert.equal(typeof ttft.b.mean, 'number');
  assert.equal(ttft.consistency.seeds, 2);
  assert.deepEqual(Object.keys(ttft.consistency), ['status', 'sameSign', 'pairs', 'seeds']);
  assert.equal(out.result.metrics.perHour.unit, 'USD/h');
  assert.equal(out.result.metrics.perReq.unit, 'USD/request');
  assert.equal(out.result.annualEffect.unit, 'USD/year');
  assert.deepEqual(out.result.slo.conditions, [{ metric: 'ttft95', op: '<=', threshold: 0.0001, unit: 's' }, { metric: 'okShare', op: '>=', threshold: 0.99, unit: 'share' }]);
  for (const side of ['a', 'b']) {
    assert.equal(out.result.slo[side].met, false, side);
    assert.deepEqual(out.result.slo[side].violations.map((v) => [v.code, v.metric]), [['slo_violated', 'ttft95']], side);
  }
  const v = out.recipe.variants;
  assert.deepEqual(v.map((x) => x.id), ['a', 'b']);
  assert.deepEqual(v[0].overrides, ['traffic=1.2', 'cfg.thr=80']);
  assert.deepEqual(v[1].overrides, ['traffic=1.2', 'cfg.thr=80', '@router.strategy=rr', '@router.strategy=rr']);
  assert.deepEqual(v.map((x) => [x.scenario, x.duration, x.warmup]), [[file, 120, 0], [file, 120, 0]]);
  assert.deepEqual([out.recipe.seed, out.recipe.seeds], [3, 2]);
  assert.deepEqual(out.recipe.argv, args, 'the parameters in their original order');
  assert.deepEqual(out.recipe.conditions, out.result.slo.conditions);
});

test('compare of two files fingerprints each side, and an override of B is named by its own flag', () => {
  const dir = temp(), a = copyGateway(dir, 'a.json'), b = copyGateway(dir, 'b.json');
  const g = JSON.parse(fs.readFileSync(path.join(dir, b), 'utf8')); g.cfg.thr = 70; fs.writeFileSync(path.join(dir, b), JSON.stringify(g));
  const out = answer(cli(['compare', a, b, '--duration', '60', '--seeds', '1', ...AGENT], { cwd: dir }));
  assert.equal(out.status, 'ok');
  assert.equal(out.result.slo, null);
  assert.deepEqual(out.recipe.inputs.map((x) => [x.role, x.variant, x.ref, x.sha256]), [['scenario', 'a', a, sha256(fs.readFileSync(path.join(dir, a)))], ['scenario', 'b', b, sha256(fs.readFileSync(path.join(dir, b)))]]);
  assert.deepEqual(out.recipe.variants.map((x) => x.scenario), [a, b]);
  refused(cli(['compare', a, '--set-b', '@llm.noSuchField=1', ...AGENT], { cwd: dir }), 'unknown_parameter', '--set-b');
  refused(cli(['compare', a, '--set', '@llm.noSuchField=1', '--set-b', 'traffic=2', ...AGENT], { cwd: dir }), 'unknown_parameter', '--set');
});

test('compare of a replay at twice the rate runs B in its own window and says so; one window keeps the legacy JSON', () => {
  const replay = path.join(repo, 'scenarios', 'replay.json'), args = [replay, '--set-b', 'traffic=2', '--seed', '1', '--seeds', '1'];
  const out = answer(cli(['compare', ...args, ...AGENT]));
  assert.deepEqual(out.recipe.variants.map((x) => [x.id, x.duration, x.warmup]), [['a', 731, 0], ['b', 381, 0]]);
  assert.deepEqual(out.result.window, { duration: 731, warmup: 0, unit: 's' }, 'the window of A; the recipe has both');
  const json = JSON.parse(cli(['compare', ...args, '--json']).stdout);
  assert.deepEqual([json.duration, json.warmup, json.windows], [731, 0, { a: { duration: 731, warmup: 0 }, b: { duration: 381, warmup: 0 } }]);
  const text = cli(['compare', ...args]).stdout;
  assert.match(text, /Each variant ran in its own window: A 731 s after 0 s of warmup, B 381 s after 0 s of warmup\./, text);
  const ru = cli(['compare', ...args], { lang: 'ru' }).stdout;
  assert.match(ru, /Каждый вариант прогнан в своём окне: A 731 с после прогрева 0 с, B 381 с после прогрева 0 с\./, ru);
  // The same duration with another warmup is another window too.
  assert.match(cli(['compare', GATEWAY, replay, '--duration', '100', '--seed', '1', '--seeds', '1']).stdout, /Each variant ran in its own window: A 100 s after 60 s of warmup, B 100 s after 0 s of warmup\./);
  // An event after B has ended runs in A only, and the report says so; swapped order warns about B only; past both warns neither runs.
  const late = 'Event at 500 s falls after variant B ends (381 s) and only runs in A.';
  assert.ok(cli(['compare', ...args, '--event', '500:kill:LLM-1']).stdout.includes('> ' + late));
  assert.deepEqual(JSON.parse(cli(['compare', ...args, '--event', '500:kill:LLM-1', '--json']).stdout).warnings, [late]);
  assert.deepEqual(JSON.parse(cli(['compare', replay, GATEWAY, '--set', 'traffic=2', '--seed', '1', '--seeds', '1', '--event', '500:kill:LLM-1', '--json']).stdout).warnings,
    ['Event at 500 s falls after variant A ends (381 s) and only runs in B.']);
  assert.deepEqual(JSON.parse(cli(['compare', GATEWAY, replay, '--set-b', 'traffic=2', '--seed', '1', '--seeds', '1', '--event', '630:kill:LLM-1', '--json']).stdout).warnings,
    ['Event at 630 s falls after both variants end (A: 600 s, B: 381 s) and does not run.']);
  assert.equal('warnings' in JSON.parse(cli(['compare', ...args, '--event', '300:kill:LLM-1', '--json']).stdout), false, 'an event inside both windows');

  const one = cli(['compare', GATEWAY, '--set-b', 'traffic=2', ...SHORT, '--json']), j = JSON.parse(one.stdout);
  assert.equal('windows' in j, false, 'the same window keeps the legacy keys');
  assert.doesNotMatch(cli(['compare', GATEWAY, '--set-b', 'traffic=2', ...SHORT]).stdout, /own window/);
});

test('compare from a zero cache hit prints the change with a direction, not unchanged', () => {
  const args = ['compare', GATEWAY, '--set', '@source.sharedPct=0', '--set-b', '@source.sharedPct=70', '--duration', '120', '--warmup', '0', '--seed', '1', '--seeds', '2'];
  const row = cli(args).stdout.split('\n').find((l) => /^\| Prompt served from cache/.test(l));
  assert.match(row, /^\| Prompt served from cache, % \| 0\.0 \| [1-9]\d\.\d \| — \| better \| consistent, 2\/2 \|$/, row);
  const hit = answer(cli([...args, ...AGENT])).result.metrics.hit;
  assert.deepEqual([hit.delta, hit.direction, hit.consistency.status], [null, 'better', 'consistent']);
});

test('compare names a nonzero shift that two seeds cannot confirm unconfirmed, beside the failed SLO, in both languages and agent-v1', () => {
  const args = ['compare', GATEWAY, '--set-b', 'traffic=1.2', '--seeds', '2', '--slo', 'okShare>=99.5'];
  const text = cli(args).stdout, row = text.split('\n').find((l) => /^\| Successful, %/.test(l));
  assert.match(row, /^\| Successful, % \| 99\.96 \| 97\.31 \| -2\.6 % \| — \| unconfirmed, 2\/2 \|$/, row);
  assert.match(text, /^SLO for B: failed — Successful, %: 97\.31/m);
  assert.match(text, /queue full — 257/);
  assert.match(cli(args, { lang: 'ru' }).stdout, /\| не подтверждено, 2\/2 \|/);
  const ok = answer(cli([...args, ...AGENT])).result.metrics.okShare;
  assert.deepEqual([ok.direction, ok.consistency.status, ok.consistency.sameSign], [null, 'unconfirmed', 2]);
});

// ---------- inputs, traces and privacy ----------

// The bundled replay scenario beside a synthetic three-row trace whose rows carry a private session value.
const SESSION = 'synthetic-private-session-Ω-41';
function traceScenario() {
  const root = temp(), inputs = path.join(root, 'inputs'), caller = path.join(root, 'caller');
  fs.mkdirSync(inputs); fs.mkdirSync(caller);
  const g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'replay.json'), 'utf8'));
  for (const n of g.nodes) if (n.type === 'source') n.trace = 'traffic.jsonl';
  fs.writeFileSync(path.join(inputs, 'g.json'), JSON.stringify(g, null, 2) + '\n');
  const rows = fs.readFileSync(path.join(repo, 'examples', 'trace.jsonl'), 'utf8').split('\n').slice(0, 3).map((x) => ({ ...JSON.parse(x), session_id: SESSION }));
  const bytes = Buffer.from(rows.map((x) => JSON.stringify(x)).join('\r\n') + '\r\n');
  fs.writeFileSync(path.join(inputs, 'traffic.jsonl'), bytes);
  return { root, inputs, caller, trace: path.join(inputs, 'traffic.jsonl'), bytes, first: Buffer.from(JSON.stringify(rows[0]) + '\n') };
}
const TRACE_RUN = ['run', '../inputs/g.json', '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', ...AGENT];

test('the recipe fingerprints the scenario and the trace a run read, without their content or a local path', () => {
  const t = traceScenario(), r = cli(TRACE_RUN, { cwd: t.caller }), out = answer(r), text = r.stdout;
  assert.equal(r.status, 0, r.stderr);
  assert.equal(out.result.metrics.arr.mean, 3);
  assert.deepEqual(out.recipe.inputs, [
    { role: 'scenario', ref: 'g.json', sha256: sha256(fs.readFileSync(path.join(t.inputs, 'g.json'))) },
    { role: 'trace', ref: 'traffic.jsonl', scenario: 'g.json', node: out.recipe.inputs[1].node, sha256: sha256(t.bytes) },
  ]);
  assert.equal(out.recipe.argv[1], 'g.json', 'the argument names the scenario by the same reference');
  assert.equal(text.includes(SESSION), false, 'no trace value leaves the process');
  assert.equal(text.includes(t.root), false, 'no local directory');
  assert.equal(text.includes(fs.realpathSync(t.root)), false, 'no local directory after links');
  assert.deepEqual(fs.readdirSync(t.caller), []);
});

test('the fingerprint is of the bytes the reader got, even when the trace changes right after the read', () => {
  const t = traceScenario(), mark = path.join(t.root, 'mark'), next = path.join(t.root, 'next'), preload = path.join(t.root, 'swap.cjs');
  fs.writeFileSync(next, t.first);
  fs.writeFileSync(preload, `const fs = require('node:fs'), read = fs.readFileSync;
fs.readFileSync = function (f, ...rest) {
  const data = read.call(this, f, ...rest);
  if (typeof f === 'string' && fs.realpathSync(f) === fs.realpathSync(${JSON.stringify(t.trace)}) && !fs.existsSync(${JSON.stringify(mark)})) {
    fs.copyFileSync(${JSON.stringify(next)}, ${JSON.stringify(t.trace)}); fs.writeFileSync(${JSON.stringify(mark)}, '');
  }
  return data;
};`);
  const r = cli(TRACE_RUN, { cwd: t.caller, node: ['--require', preload] }), out = answer(r);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(mark) && fs.readFileSync(t.trace).equals(t.first), 'the trace changed after the read');
  assert.equal(out.result.metrics.arr.mean, 3, 'the run used the bytes it read');
  assert.equal(out.recipe.inputs[1].sha256, sha256(t.bytes));
  assert.equal(r.stdout.includes(sha256(t.first)), false);
});

test('a missing trace, a missing scenario and an unknown node are different errors', () => {
  const t = traceScenario(); fs.rmSync(t.trace);
  refused(cli(TRACE_RUN, { cwd: t.caller }), 'trace_unreadable', 'trace');
  refused(cli(['check', '../inputs/g.json', ...AGENT], { cwd: t.caller }), 'trace_unreadable', 'trace');
  refused(cli(['run', 'nothing.json', ...AGENT]), 'file_unreadable', 'scenario');
  refused(cli(['run', GATEWAY, '--set', '@nosuch.maxSeqs=1', ...AGENT]), 'node_not_found', '--set');
  refused(cli(['run', GATEWAY, '--duration', 'soon', ...AGENT]), 'invalid_duration', '--duration');
  refused(cli(['run', GATEWAY, '--event', 'x', ...AGENT]), 'invalid_event', '--event');
  refused(cli(['compare', GATEWAY, '--set-b', 'traffic=2', '--slo', 'nope', ...AGENT]), 'invalid_condition', '--slo');
});

test('case run fingerprints its description, scenario, trace and measurement files and uses the case seed and events', () => {
  const dir = path.join(temp(), 'measured');
  fs.cpSync(path.join(repo, 'cases', 'replica-prefix-cache'), dir, { recursive: true });
  const g = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8')); g.basis = 'validated';
  fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(g, null, 1) + '\n');
  fs.copyFileSync(path.join(repo, 'examples', 'observed-node.json'), path.join(dir, 'node.json'));
  fs.copyFileSync(path.join(repo, 'examples', 'observed-window.json'), path.join(dir, 'window.json'));
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8'));
  Object.assign(c, { calibration: { obs: 'node.json', node: '@llm' }, observed: 'window.json' });
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(c, null, 1) + '\n');
  const before = snapshot(dir), r = cli(['case', 'run', dir, ...AGENT]), out = answer(r);
  assert.equal(r.status, 1, 'the calibration does not match the scenario: the evidence is unconfirmed');
  assert.equal(out.error.code, 'evidence_unconfirmed');
  const hash = (f) => sha256(fs.readFileSync(path.join(dir, f)));
  assert.deepEqual(out.recipe.inputs.map((x) => [x.role, x.ref, x.sha256]),
    [['case', 'measured/case.json', hash('case.json')], ['scenario', 'measured/scenario.json', hash('scenario.json')], ['trace', 'measured/trace.jsonl', hash('trace.jsonl')], ['calibration', 'measured/node.json', hash('node.json')], ['observed', 'measured/window.json', hash('window.json')]]);
  assert.deepEqual([out.recipe.argv[2], out.recipe.variants[0].scenario], ['measured', 'measured/scenario.json']);
  const run = c.run || {};
  assert.equal(out.recipe.seed, run.seed != null ? run.seed : 7);
  assert.equal(out.recipe.seeds, run.seeds != null ? run.seeds : 5);
  assert.deepEqual(out.recipe.variants.map((x) => x.overrides), ['a', 'b'].filter((s) => c.variants[s]).map((s) => c.variants[s].set || []));
  assert.ok(out.result.evidence.reasons.length > 0 && out.result.evidence.reasons.every((x) => x.code && x.message));
  assert.equal(out.result.evidence.claimed, 'validated');
  assert.equal(r.stdout.includes(dir), false, 'the case directory is named only relative to itself');
  assert.deepEqual(snapshot(dir), before, 'case run writes nothing');
});

test('a passing bundled case answers ok with its claims and the same evidence check as case run --json', () => {
  const r = cli(['case', 'run', 'timestamp-in-prompt', ...AGENT]), out = answer(r);
  const legacy = JSON.parse(cli(['case', 'run', 'timestamp-in-prompt', '--json']).stdout);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([out.operation, out.status, out.result.ok, out.basis], ['case.run', 'ok', legacy.ok, legacy.basis]);
  assert.equal('error' in out, false);
  assert.deepEqual(out.result.claims.map((q) => [q.metric, q.ok, q.value]), legacy.claims.map((q) => [q.metric, q.ok, q.value]));
  assert.equal(out.result.golden.ok, legacy.goldenOk);
  assert.deepEqual(out.result.evidence, { claimed: 'assumed', proven: true, reasons: [] });
  assert.deepEqual(out.recipe.inputs.map((x) => [x.role, x.ref]), [['case', 'timestamp-in-prompt/case.json'], ['scenario', 'timestamp-in-prompt/scenario.json']]);
  assert.equal(r.stdout.includes(repo), false, 'the bundled case is named by its slug, not by the installation');
  assert.deepEqual(out.recipe.variants[1].events, [{ t: 0, do: 'bust', node: 'Product teams' }]);
});

// The fixture case with the TTFT claim on B tightened to 0.28 s, plus a ratio and a difference claim. On
// seeds 1–3 B has TTFT p95 0.176–0.341 s with a mean of 0.237 s: the claim compares the mean, so it passes although the
// worst seed exceeds the threshold. The case still fails, only because its validated evidence has an empty fact.
function meanClaimCase() {
  const dir = path.join(temp(), 'mean-claim');
  fs.cpSync(path.join(repo, 'test', 'cli-regressions', 'fixtures', 'evidence', 'cases', 'ttft-claim'), dir, { recursive: true });
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8'));
  c.claims[0].max = 14;
  c.claims.push({ metric: 'ttft95', on: 'ratio', max: 60, text: 'ratio' }, { metric: 'ttft95', on: 'diff', max: 20, text: 'diff' });
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(c, null, 1) + '\n');
  return dir;
}

test('case run claims say they check the mean of each variant over its seeds: the mean passes where the worst seed fails', () => {
  const dir = meanClaimCase(), r = cli(['case', 'run', dir, ...AGENT]), out = answer(r);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual([out.status, out.result.ok, out.error.code], ['failed', false, 'evidence_unconfirmed']);
  const [ttft, share, ratio, diff] = out.result.claims, A = out.result.variants.a.metrics.ttft95, B = out.result.variants.b.metrics.ttft95;
  for (const q of out.result.claims) assert.equal(q.aggregation, 'mean_per_variant', q.text);
  assert.deepEqual([ttft.value, ttft.max, ttft.ok], [B.mean, 14, true], 'the mean of B meets the threshold');
  assert.ok(B.max > 14, `the worst seed of B (${B.max}) exceeds the threshold the claim passes`);
  assert.equal(share.ok, true);
  assert.equal(ratio.value, B.mean / A.mean, 'ratio divides the means');
  assert.equal(diff.value, B.mean - A.mean, 'diff subtracts the means');
  const schema = answer(cli(['schema', '--json', '--topic', 'command.case.run']));
  assert.equal(schema.agent.claims.aggregation, ttft.aggregation, 'the catalog declares the aggregation every claim row carries');
  // The legacy answers keep their shape and values.
  const legacy = cli(['case', 'run', dir, '--json']), doc = JSON.parse(legacy.stdout);
  assert.equal(legacy.status, 1);
  assert.deepEqual(doc.claims.map((q) => [q.value, q.ok, 'aggregation' in q]), out.result.claims.map((q) => [q.value, q.ok, false]));
  // The pair the topic points to: the same case run on its worst seed alone, run.seeds 1, gives that seed's own A and B.
  // There the ratio of the pair breaks the bound that the ratio of the means met.
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8'));
  Object.assign(c.run, { seed: 3, seeds: 1 });
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(c, null, 1) + '\n');
  const one = answer(cli(['case', 'run', dir, ...AGENT])).result, pair = one.claims[2];
  assert.equal(one.variants.b.metrics.ttft95.mean, B.max, 'seed 3 alone is the worst seed of B');
  assert.deepEqual([pair.value, pair.ok, ratio.ok], [one.variants.b.metrics.ttft95.mean / one.variants.a.metrics.ttft95.mean, false, true]);
});

// ---------- check ----------
test('serial LLM calls stay visible in check, run, compare and node capacity regardless of output mode', () => {
  const dir = temp();
  const direct = path.join(dir, 'direct.json');
  const serial = path.join(dir, 'serial.json');
  const doc = { nodes: [
    { id: 'a', name: 'Client', type: 'source', p: { rps: 1 } },
    { id: 'b', name: 'First', type: 'llm' },
  ], edges: [{ from: 'a', to: 'b' }] };
  fs.writeFileSync(direct, JSON.stringify(doc));
  doc.nodes.push({ id: 'c', name: 'Second', type: 'llm' });
  doc.edges.push({ from: 'a', to: 'c' });
  fs.writeFileSync(serial, JSON.stringify(doc));
  const checked = answer(cli(['check', serial, ...AGENT]));
  assert.deepEqual(checked.result.diagnostics.find((x) => x.code === 'serial-llm')?.nodeIds, ['a']);
  assert.match(cli(['check', serial], { lang: 'ru' }).stdout, /последовательно/);
  assert.deepEqual(answer(cli(['check', direct, ...AGENT])).warnings, []);
  const literal = ['pool:@llm=2', '--seeds', '1', '--duration', '30', '--warmup', '0'];
  const capacity = ['capacity', direct, '--find', 'nodes', '--node-range', '1:2', '--slo', 'arr>=1', '--seeds', '1'];
  for (const args of [['run', direct, '--set', ...literal], ['compare', direct, '--set-b', ...literal], capacity]) {
    assert.match(answer(cli([...args, ...AGENT])).warnings.join(' '), /in sequence/);
    assert.match(answer(cli([...args, '--json'])).warnings.join(' '), /in sequence/);
    assert.match(cli(args, { lang: 'ru' }).stdout, /последовательно/);
  }
});


test('check answers with the document diagnostics and its own findings, and no run applies to its recipe', () => {
  const dir = temp(), g = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
  g.edges.push({ from: g.nodes[0].id, to: 'missing-node' });
  g.nodes.push({ id: 'island', type: 'llm', name: 'Island', x: 0, y: 0, p: {} });
  fs.writeFileSync(path.join(dir, 'broken.json'), JSON.stringify(g));
  const r = cli(['check', 'broken.json', ...AGENT], { cwd: dir }), out = answer(r);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([out.operation, out.status], ['check', 'ok']);
  const codes = out.result.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('dropped-edge'), codes.join());
  assert.ok(codes.includes('unreachable'), codes.join());
  assert.deepEqual(out.result.diagnostics.find((d) => d.code === 'unreachable').nodeIds, ['island']);
  assert.equal(out.result.nodes, g.nodes.length);
  assert.ok(out.warnings.length > 0);
  assert.deepEqual([out.recipe.seed, out.recipe.seeds, out.recipe.variants, out.recipe.conditions], [null, null, null, null]);
  assert.deepEqual(out.recipe.inputs.map((x) => x.role), ['scenario']);
  const t = traceScenario(), traced = answer(cli(['check', '../inputs/g.json', ...AGENT], { cwd: t.caller }));
  assert.deepEqual(traced.result.traces.map((x) => [x.source, x.requests]), [['file', 3]]);
  assert.deepEqual(traced.recipe.inputs.map((x) => [x.role, x.ref, x.node]), [['scenario', 'g.json', undefined], ['trace', 'traffic.jsonl', traced.result.traces[0].node]]);
  assert.equal(JSON.stringify(traced).includes(SESSION), false);
});

// ---------- the report file ----------

test('--report-file writes only the named report; a replay of the recipe reproduces the numbers; a changed input shows in its hash', () => {
  const dir = sandbox(), before = snapshot(dir), run = ['run', 'gateway.json', ...SHORT, ...AGENT];
  const plain = cli(run, { cwd: dir }), first = answer(plain);
  assert.deepEqual(snapshot(dir), before, 'without the flag nothing is written');
  const asked = cli([...run, '--report-file', 'report.json'], { cwd: dir }), second = answer(asked);
  assert.equal(asked.status, 0, asked.stderr);
  assert.deepEqual(second.result, first.result);
  const after = snapshot(dir); delete after['report.json'];
  assert.deepEqual(after, before, 'only the report appeared');
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
  assert.deepEqual([report.v, report.result, report.recipe], [1, first.result, second.recipe]);
  assert.equal(report.detail.command, 'run', 'the full record of the legacy JSON');
  assert.equal(report.detail.runs.length, 1);
  // The recipe alone repeats the call.
  const replay = answer(cli(first.recipe.argv, { cwd: dir }));
  assert.deepEqual(replay.result, first.result);
  assert.deepEqual(replay.recipe.inputs, first.recipe.inputs);
  // A changed scenario is visible in its fingerprint before anyone reads the numbers.
  const g = JSON.parse(fs.readFileSync(path.join(dir, 'gateway.json'), 'utf8')); g.cfg.thr = 74;
  fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify(g, null, 1));
  const changed = answer(cli(['run', 'other.json', ...SHORT, ...AGENT], { cwd: dir }));
  assert.notEqual(changed.recipe.inputs[0].sha256, first.recipe.inputs[0].sha256);
});

test('the report may not land on an input: the file itself, a hard link or a symbolic link to it, or a trace', () => {
  for (const lang of ['en', 'ru']) {
    const dir = sandbox(), before = snapshot(dir);
    for (const target of ['gateway.json', 'hard.json', 'soft.json', './gateway.json', path.join(dir, 'soft.json')]) {
      refused(cli(['run', 'gateway.json', ...SHORT, ...AGENT, '--report-file', target], { cwd: dir, lang }), 'report_collision', '--report-file');
      assert.deepEqual(snapshot(dir), before, `${lang} ${target}`);
    }
    refused(cli(['run', 'soft.json', ...SHORT, ...AGENT, '--report-file', 'hard.json'], { cwd: dir, lang }), 'report_collision', '--report-file');
    refused(cli(['compare', 'gateway.json', '--set-b', 'traffic=2', ...SHORT, ...AGENT, '--report-file', 'hard.json'], { cwd: dir, lang }), 'report_collision', '--report-file');
    refused(cli(['case', 'run', 'case', ...AGENT, '--report-file', 'case/scenario.json'], { cwd: dir, lang }), 'report_collision', '--report-file');
    assert.deepEqual(snapshot(dir), before, lang);
  }
  const t = traceScenario(), link = path.join(t.caller, 'alias.jsonl'); fs.linkSync(t.trace, link);
  const bytes = fs.readFileSync(t.trace);
  refused(cli([...TRACE_RUN, '--report-file', 'alias.jsonl'], { cwd: t.caller }), 'report_collision', '--report-file');
  assert.ok(fs.readFileSync(t.trace).equals(bytes), 'the trace keeps its bytes');
  refused(cli(['run', GATEWAY, ...SHORT, ...AGENT, '--report-file', path.join(temp(), 'no', 'such', 'dir', 'r.json')]), 'report_unwritable', '--report-file');
});

// ---------- languages ----------

// The answer with every string replaced by its type: what must be the same in every language.
const shape = (x) => (typeof x === 'string' ? 'string' : Array.isArray(x) ? x.map(shape) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, shape(v)])) : x);
test('English and Russian answers share keys, codes and numbers, and an empty metric stays null', () => {
  const dir = temp(), file = copyGateway(dir);
  for (const args of [['run', file, ...SHORT], ['compare', file, '--set-b', '@router.strategy=rr', '--slo', 'ttft95<=0.2', '--duration', '60', '--seeds', '2'], ['case', 'run', 'timestamp-in-prompt'], ['check', file], ['run', file, '--set', '@llm.nope=1']]) {
    const en = answer(cli([...args, ...AGENT], { cwd: dir })), ru = answer(cli([...args, ...AGENT], { cwd: dir, lang: 'ru' }));
    const strip = (a) => { const { recipe, ...rest } = a; return { ...shape(rest), recipe: recipe && { ...recipe } }; };
    assert.deepEqual(strip(ru), strip(en), args.join(' '));
    if (en.error) assert.deepEqual([ru.error.code, ru.error.field], [en.error.code, en.error.field]);
    if (en.status === 'error') assert.notEqual(ru.error.message, en.error.message, 'the words follow the language');
  }
  const agent = answer(cli(['run', path.join(repo, 'scenarios', 'agent.json'), '--duration', '60', '--seeds', '1', ...AGENT]));
  const nulls = Object.entries(agent.result.metrics).filter(([, m]) => m.mean === null).map(([k]) => k);
  const legacy = JSON.parse(cli(['run', path.join(repo, 'scenarios', 'agent.json'), '--duration', '60', '--seeds', '1', '--json']).stdout);
  assert.deepEqual(nulls, Object.keys(legacy.mean).filter((k) => legacy.mean[k] === null));
});

test('an invalid --lang with the pair answers in the format too', () => {
  const r = spawnSync(process.execPath, [CLI, '--lang', 'xx', 'run', GATEWAY, ...AGENT], { encoding: 'utf8' });
  const out = answer(r);
  assert.equal(r.status, 2);
  assert.deepEqual([out.v, out.status, out.error.code, out.error.field], [1, 'error', 'invalid_language', '--lang']);
});

// ---------- portable references ----------

// Files restored by their recipe references under dir, from the bytes each fingerprint names.
function restore(recipe, bytesBySha, dir) {
  for (const x of recipe.inputs) {
    const dest = path.resolve(dir, x.ref);
    assert.ok(dest.startsWith(path.resolve(dir) + path.sep), `the reference ${x.ref} stays inside the input set`);
    assert.ok(bytesBySha.has(x.sha256), x.ref);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytesBySha.get(x.sha256));
  }
}
const keep = (map, file) => { const bytes = fs.readFileSync(file); map.set(sha256(bytes), bytes); };

test('a comparison of two absolute files with one name is rebuilt elsewhere from its recipe and the original bytes', () => {
  const root = temp(), caller = path.join(root, 'caller'), bytes = new Map(), files = [];
  fs.mkdirSync(caller);
  for (const [label, rps] of [['baseline', 8], ['proposal', 2]]) {
    const dir = path.join(root, 'original', 'company', label), g = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
    g.nodes.find((n) => n.type === 'source').p.rps = rps;
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(g));
    files.push(path.join(dir, 'scenario.json')); keep(bytes, files[files.length - 1]);
  }
  const args = ['compare', ...files, '--seed', '1', '--seeds', '1', '--duration', '30', '--warmup', '0', '--set-b', 'traffic=1', '--set-b', 'traffic=1', ...AGENT];
  const out = answer(cli(args, { cwd: caller })), recipe = out.recipe, refs = recipe.inputs.map((x) => x.ref);
  assert.equal(JSON.stringify(recipe).includes(root), false, 'no private root');
  assert.equal(new Set(refs).size, 2, refs.join());
  assert.deepEqual(recipe.argv.slice(1, 3), refs, 'argv names the files by the same references');
  assert.deepEqual(recipe.variants.map((v) => v.scenario), refs, 'and so do the variants');
  assert.deepEqual(recipe.argv.slice(3), args.slice(3), 'the other parameters keep their order and repeats');
  const relocated = path.join(root, 'relocated'); fs.mkdirSync(relocated);
  restore(recipe, bytes, relocated);
  const again = answer(cli(recipe.argv, { cwd: relocated }));
  assert.deepEqual(again.result, out.result);
  assert.deepEqual(again.recipe.inputs, recipe.inputs);
});

test('relative scenarios sharing a trace and an absolute case directory are rebuilt from their recipes', () => {
  const root = temp(), company = path.join(root, 'company'), caller = path.join(root, 'caller'), bytes = new Map();
  fs.mkdirSync(path.join(company, 'shared'), { recursive: true }); fs.mkdirSync(caller);
  const trace = path.join(company, 'shared', 'traffic.jsonl');
  fs.copyFileSync(path.join(repo, 'examples', 'trace.jsonl'), trace); keep(bytes, trace);
  const rel = [];
  for (const [label, strategy] of [['a', 'rr'], ['b', 'least']]) {
    const g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'replay.json'), 'utf8'));
    for (const n of g.nodes) { if (n.type === 'source') n.trace = '../shared/traffic.jsonl'; if (n.type === 'router') n.p.strategy = strategy; }
    fs.mkdirSync(path.join(company, label)); fs.writeFileSync(path.join(company, label, 'scenario.json'), JSON.stringify(g));
    keep(bytes, path.join(company, label, 'scenario.json')); rel.push(`../company/${label}/scenario.json`);
  }
  const out = answer(cli(['compare', ...rel, '--duration', '30', '--warmup', '0', '--seeds', '1', ...AGENT], { cwd: caller }));
  assert.deepEqual(out.recipe.inputs.map((x) => [x.role, x.ref]), [['scenario', 'a/scenario.json'], ['trace', 'shared/traffic.jsonl'], ['scenario', 'b/scenario.json'], ['trace', 'shared/traffic.jsonl']]);
  assert.deepEqual(out.recipe.inputs.filter((x) => x.role === 'trace').map((x) => x.scenario), ['a/scenario.json', 'b/scenario.json']);
  const relocated = path.join(root, 'relocated'); fs.mkdirSync(relocated);
  restore(out.recipe, bytes, relocated);
  assert.deepEqual(answer(cli(out.recipe.argv, { cwd: relocated })).result, out.result);
  // A case named by its absolute directory.
  const dir = path.join(root, 'private', 'measured'), caseBytes = new Map();
  fs.cpSync(path.join(repo, 'cases', 'replica-prefix-cache'), dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) keep(caseBytes, path.join(dir, f));
  const c = { ...JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8')), run: { duration: '60', seeds: 1 } };
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(c)); keep(caseBytes, path.join(dir, 'case.json'));
  const ran = answer(cli(['case', 'run', dir, ...AGENT], { cwd: caller }));
  assert.deepEqual(ran.recipe.inputs.map((x) => x.ref), ['measured/case.json', 'measured/scenario.json', 'measured/trace.jsonl']);
  assert.equal(ran.recipe.argv[2], 'measured');
  assert.equal(JSON.stringify(ran.recipe).includes(root), false);
  const elsewhere = temp(); restore(ran.recipe, caseBytes, elsewhere);
  const replayed = answer(cli(ran.recipe.argv, { cwd: elsewhere }));
  assert.deepEqual([replayed.result.variants, replayed.result.claims], [ran.result.variants, ran.result.claims]);
});

// A synthetic machine inside one new directory: a home and a temporary directory with distinctive names, given to the
// CLI as HOME and TMPDIR, and the bytes of every file written there by its SHA-256.
const PRIVATE = ['home-synthetic', 'user-synthetic', 'tmp-synthetic'];
function machine() {
  const root = temp(), home = path.join(root, 'home-synthetic', 'user-synthetic'), tmp = path.join(root, 'tmp-synthetic'), caller = path.join(root, 'caller');
  for (const d of [home, tmp, caller]) fs.mkdirSync(d, { recursive: true });
  const bytes = new Map(), env = { HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); keep(bytes, file); return file; };
  return { root, home, tmp, caller, bytes, env, write };
}
// The recipe names no part of the machine above the inputs: neither the home nor the temporary directory.
function portable(recipe, m) {
  const text = JSON.stringify(recipe);
  for (const part of [m.root, fs.realpathSync(m.root), ...PRIVATE]) assert.equal(text.includes(part), false, `${part} in ${text}`);
}
// The replay scenario with every source reading trace and the router on strategy.
function traced(trace, strategy = 'rr') {
  const g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'replay.json'), 'utf8'));
  for (const n of g.nodes) { if (n.type === 'source') n.trace = trace; if (n.type === 'router') n.p.strategy = strategy; }
  return JSON.stringify(g);
}
const TRACE = fs.readFileSync(path.join(repo, 'examples', 'trace.jsonl'), 'utf8').split('\n').filter(Boolean);
const rows = (from, count) => TRACE.slice(from, from + count).join('\n') + '\n';
// The recipe restored into a new directory and run there with the default environment answers the same.
function replays(out, m) {
  const relocated = path.join(m.root, 'relocated'); fs.rmSync(relocated, { recursive: true, force: true }); fs.mkdirSync(relocated);
  restore(out.recipe, m.bytes, relocated);
  const again = answer(cli(out.recipe.argv, { cwd: relocated }));
  assert.deepEqual([again.status, again.result], [out.status, out.result]);
  assert.deepEqual(again.recipe, out.recipe, 'the replay gives the same recipe');
}

test('inputs from the home and the temporary directory are named without either and replay elsewhere', () => {
  const m = machine(), g = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
  const a = m.write(path.join(m.home, 'work', 'a.json'), JSON.stringify(g));
  g.nodes.find((n) => n.type === 'source').p.rps = 2;
  const b = m.write(path.join(m.tmp, 'b.json'), JSON.stringify(g));
  const out = answer(cli(['compare', a, b, '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', ...AGENT], { cwd: m.caller, env: m.env }));
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.recipe.inputs.map((x) => x.ref), ['a.json', 'b.json'], 'unrelated files keep only their names');
  assert.deepEqual(out.recipe.argv.slice(1, 3), ['a.json', 'b.json']);
  portable(out.recipe, m);
  replays(out, m);
});

test('scenarios with one name and their traces in disjoint trees keep their layouts in numbered directories', () => {
  const m = machine(), files = [];
  for (const [base, from, strategy] of [[path.join(m.home, 'team'), 0, 'rr'], [path.join(m.tmp, 'work'), 40, 'least']]) {
    m.write(path.join(base, 'shared', 'traffic.jsonl'), rows(from, 40));
    files.push(m.write(path.join(base, 'a', 'scenario.json'), traced('../shared/traffic.jsonl', strategy)));
  }
  const out = answer(cli(['compare', ...files, '--duration', '30', '--warmup', '0', '--seeds', '1', ...AGENT], { cwd: m.caller, env: m.env }));
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.recipe.inputs.map((x) => [x.role, x.variant, x.ref, x.scenario]), [
    ['scenario', 'a', '1/a/scenario.json', undefined], ['trace', 'a', '1/shared/traffic.jsonl', '1/a/scenario.json'],
    ['scenario', 'b', '2/a/scenario.json', undefined], ['trace', 'b', '2/shared/traffic.jsonl', '2/a/scenario.json']]);
  assert.deepEqual(out.recipe.argv.slice(1, 3), ['1/a/scenario.json', '2/a/scenario.json']);
  assert.deepEqual(out.recipe.variants.map((v) => v.scenario), ['1/a/scenario.json', '2/a/scenario.json']);
  portable(out.recipe, m);
  replays(out, m);
});

test('a trace named through the folder of its own scenario keeps that folder in the recipe', () => {
  const m = machine(), dir = path.join(m.root, 'team', 'a');
  m.write(path.join(dir, 'traffic.jsonl'), rows(0, 30));
  m.write(path.join(dir, 'scenario.json'), traced('../a/traffic.jsonl'));
  const out = answer(cli(['run', path.join(dir, 'scenario.json'), '--duration', '30', '--warmup', '0', '--seeds', '1', ...AGENT], { cwd: m.caller, env: m.env }));
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.recipe.inputs.map((x) => x.ref), ['a/scenario.json', 'a/traffic.jsonl'], 'the path ../a/ needs the folder a');
  portable(out.recipe, m);
  replays(out, m);
});

test('a case in the home directory whose scenario lies above it keeps the layout under a stand-in for the home', () => {
  const m = machine(), dir = path.join(m.home, 'measured');
  const c = { ...JSON.parse(fs.readFileSync(path.join(repo, 'cases', 'replica-prefix-cache', 'case.json'), 'utf8')), scenario: '../../shared/scenario.json', run: { duration: '60', seeds: 1 } };
  delete c.golden;
  m.write(path.join(dir, 'case.json'), JSON.stringify(c));
  const shared = path.join(m.root, 'home-synthetic', 'shared');
  m.write(path.join(shared, 'scenario.json'), fs.readFileSync(path.join(repo, 'cases', 'replica-prefix-cache', 'scenario.json')));
  m.write(path.join(shared, 'trace.jsonl'), fs.readFileSync(path.join(repo, 'cases', 'replica-prefix-cache', 'trace.jsonl')));
  const r = cli(['case', 'run', dir, ...AGENT, '--report-file', 'case.json'], { cwd: m.caller, env: m.env }), out = answer(r);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(out.recipe.inputs.map((x) => [x.role, x.ref]), [['case', '1/measured/case.json'], ['scenario', 'shared/scenario.json'], ['trace', 'shared/trace.jsonl']]);
  assert.deepEqual([out.recipe.argv[2], out.recipe.variants[0].scenario], ['1/measured', 'shared/scenario.json']);
  assert.equal(out.recipe.argv[out.recipe.argv.length - 1], 'case.json', 'the report keeps its name beside the restored set');
  portable(out.recipe, m);
  const relocated = path.join(m.root, 'relocated'); fs.mkdirSync(relocated);
  restore(out.recipe, m.bytes, relocated);
  const again = answer(cli(out.recipe.argv, { cwd: relocated }));
  assert.deepEqual([again.status, again.result, again.recipe], [out.status, out.result, out.recipe]);
  assert.ok(fs.existsSync(path.join(relocated, 'case.json')), 'the replay wrote its report beside the restored inputs');
});

test('a trace a recipe cannot name elsewhere is refused with what to change, and no report is written', () => {
  const m = machine(), dir = path.join(m.root, 'elsewhere');
  const trace = m.write(path.join(m.home, 'traffic.jsonl'), rows(0, 20));
  const cases = [
    ['absolute.json', trace],
    ['above-root.json', '../'.repeat(path.resolve(dir).split(path.sep).length + 2) + path.relative(path.parse(trace).root, trace).split(path.sep).join('/')],
    ['through-home.json', '../home-synthetic/user-synthetic/traffic.jsonl'],
  ];
  for (const [name, reference] of cases) {
    m.write(path.join(dir, name), traced(reference));
    for (const args of [['run', name, '--duration', '30', '--warmup', '0', '--seeds', '1'], ['check', name]]) {
      const before = snapshot(dir), out = refused(cli([...args, ...AGENT, '--report-file', 'report.json'], { cwd: dir, env: m.env }), 'recipe_unportable', 'trace');
      assert.ok(out.error.node, `${name}: the node is named`);
      assert.deepEqual(snapshot(dir), before, `${name}: nothing written`);
    }
  }
});

// ---------- an input saved during the calculation ----------

test('a report named after an input saved by an editor during the run is refused; the new document and its aliases stay', () => {
  // case run names only the case directory, so the scenario inside it is read, and saved, during the calculation.
  const root = temp(), dir = path.join(root, 'case'), file = path.join(dir, 'scenario.json'), hard = path.join(dir, 'hard.json'), preload = path.join(temp(), 'editor.cjs');
  fs.cpSync(path.join(repo, 'cases', 'timestamp-in-prompt'), dir, { recursive: true });
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8')); c.run = { duration: '60', seeds: 1 }; delete c.golden;
  // The cache claim (at most 0.01 %) holds over the case's 600 s window, not over this shortened one.
  c.claims = c.claims.filter((q) => q.metric !== 'hit');
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(c));
  fs.linkSync(file, hard); fs.symlinkSync('scenario.json', path.join(dir, 'soft.json'));
  const old = fs.statSync(file).ino, consumed = sha256(fs.readFileSync(file)), mark = path.join(root, 'saved');
  const saved = Buffer.from(fs.readFileSync(file, 'utf8').replace(/"thr": \d+/, '"thr": 74'));
  assert.notEqual(sha256(saved), consumed);
  // An editor saves by writing a new file beside the old one and renaming it over the name, right after the CLI read it.
  fs.writeFileSync(preload, `const fs = require('node:fs'), read = fs.readFileSync;
fs.readFileSync = function (f, ...rest) {
  const data = read.call(this, f, ...rest);
  if (typeof f === 'string' && !fs.existsSync(${JSON.stringify(mark)}) && fs.realpathSync(f) === fs.realpathSync(${JSON.stringify(file)})) {
    const temporary = ${JSON.stringify(file)} + '.swp';
    fs.writeFileSync(temporary, Buffer.from(${JSON.stringify(saved.toString('base64'))}, 'base64'));
    fs.renameSync(temporary, ${JSON.stringify(file)}); fs.writeFileSync(${JSON.stringify(mark)}, '');
  }
  return data;
};`);
  const reopen = () => { fs.rmSync(mark, { force: true }); fs.rmSync(file); fs.linkSync(hard, file); };
  for (const target of ['case/scenario.json', 'case/soft.json', 'case/hard.json', file]) {
    reopen();
    refused(cli(['case', 'run', 'case', ...AGENT, '--report-file', target], { cwd: root, node: ['--require', preload] }), 'report_collision', '--report-file');
    assert.ok(fs.existsSync(mark), `${target}: the editor saved during the run`);
    assert.ok(fs.readFileSync(file).equals(saved), `${target}: the saved document keeps its bytes`);
    assert.notEqual(fs.statSync(file).ino, old, `${target}: under a new inode`);
    assert.equal(fs.readlinkSync(path.join(dir, 'soft.json')), 'scenario.json');
    assert.deepEqual([fs.statSync(hard).ino, sha256(fs.readFileSync(hard))], [old, consumed], `${target}: the hard link keeps the consumed bytes`);
    assert.deepEqual(fs.readdirSync(root).sort(), ['case', 'saved']);
  }
  // A genuinely separate report is still written, and the fingerprint is of the consumed bytes.
  reopen();
  const ok = cli(['case', 'run', 'case', ...AGENT, '--report-file', 'separate.json'], { cwd: root, node: ['--require', preload] });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(answer(ok).recipe.inputs.find((x) => x.role === 'scenario').sha256, consumed);
  assert.ok(fs.readFileSync(file).equals(saved) && fs.existsSync(path.join(root, 'separate.json')));
});

// ---------- a private edition ----------

// A private client, agent and router that reuse the stock ones under other ids keep their families in agent-v1 as in
// the legacy check: the client replays the same requests from a trace file and from embedded rows, the recipe
// fingerprints the scenario and the trace it read, and check finds the same clients, traces and warnings as for the
// stock types.
test('a private edition’s client, agent and router answer in agent-v1 as the stock ones', (t) => {
  const { privateEdition, RECORDED_CLIENT } = require('./private-node.js');
  const clone = (family) => `'use strict';\nmodule.exports = { ...require('./${family}.js'), id: 'team-${family}' };\n`;
  const edition = privateEdition({ files: { 'recorded-client': RECORDED_CLIENT, 'team-agent': clone('agent'), 'team-router': clone('router') } });
  t.after(edition.remove);
  const dir = path.join(edition.dir, 'work'); fs.mkdirSync(dir);
  const trace = Buffer.from([0, 1, 3].map((s) => JSON.stringify({ ts: `2026-11-20T10:00:0${s}.000Z`, prompt_tokens: 40, completion_tokens: 15 }) + '\n').join(''));
  fs.writeFileSync(path.join(dir, 'requests.jsonl'), trace);
  const rows = [0, 1, 3].map((s) => ({ t: s, prompt: 40, out: 15 }));
  const STOCK = { client: 'source', agent: 'agent', router: 'router' }, PRIVATE = { client: 'recorded-client', agent: 'team-agent', router: 'team-router' };
  const write = (name, g) => { fs.writeFileSync(path.join(dir, name), JSON.stringify({ dir: 'h', cfg: { thr: 75 }, ...g })); return name; };
  const fed = (types, name, trace) => write(name, { nodes: [{ id: 'feed', type: types.client, name: 'Measured feed', x: 0, y: 0, p: { rps: 0 }, trace },
    { id: 'sink', type: 'service', name: 'Service', x: 200, y: 0, p: { ms: 0, conc: 2 } }], edges: [{ from: 'feed', to: 'sink' }] });
  const wired = (types, name) => write(name, {
    nodes: [{ id: 'feed', type: types.client, name: 'Measured feed', x: 0, y: 0, p: { rps: 0 }, trace: rows },
      { id: 'policy', type: types.agent, name: 'Policy', x: 200, y: 0, p: {} }, { id: 'tool', type: 'tools', name: 'Only tool', x: 400, y: 0 },
      { id: 'cascade', type: types.router, name: 'Cascade', x: 200, y: 200, p: { strategy: 'cascade' } },
      ...[0, 1, 2].map((i) => ({ id: `m${i}`, type: 'api', name: `Model ${i}`, x: 400, y: 200 * (i + 1) }))],
    edges: [{ from: 'feed', to: 'policy' }, { from: 'policy', to: 'tool' }, { from: 'feed', to: 'cascade' }, ...[0, 1, 2].map((i) => ({ from: 'cascade', to: `m${i}` }))] });
  const run = (args) => spawnSync(process.execPath, [path.join(edition.dir, 'cli.js'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } });
  const agent = (args) => { const r = run([...args, ...AGENT]); assert.equal(r.status, 0, r.stdout + r.stderr); return answer(r); };
  const RUN = ['--duration', '33', '--warmup', '0', '--seed', '1', '--seeds', '1'];
  const plain = (x) => JSON.parse(JSON.stringify(x).replaceAll('recorded-client', 'source').replaceAll('team-agent', 'agent').replaceAll('team-router', 'router'));

  const replay = { file: agent(['run', fed(PRIVATE, 'private-file.json', 'requests.jsonl'), ...RUN]), rows: agent(['run', fed(PRIVATE, 'private-rows.json', rows), ...RUN]) };
  const stock = agent(['run', fed(STOCK, 'stock-file.json', 'requests.jsonl'), ...RUN]);
  assert.equal(replay.file.result.metrics.arr.mean, 3, 'the private client replays the three requests of its trace file');
  assert.deepEqual(replay.rows.result, replay.file.result, 'embedded rows replay as the same requests');
  const typeOf = (out) => out.result.nodes.find((n) => n.id === 'feed').type;
  assert.deepEqual([typeOf(replay.file), typeOf(replay.rows), typeOf(stock)], ['recorded-client', 'recorded-client', 'source'], 'result.nodes names each type ID as written');
  assert.deepEqual(plain(replay.file.result), stock.result, 'and as the stock client, up to the type IDs result.nodes names');
  assert.deepEqual(replay.file.recipe.inputs, [
    { role: 'scenario', ref: 'private-file.json', sha256: sha256(fs.readFileSync(path.join(dir, 'private-file.json'))) },
    { role: 'trace', ref: 'requests.jsonl', scenario: 'private-file.json', node: 'feed', sha256: sha256(trace) },
  ]);
  assert.deepEqual(replay.rows.recipe.inputs.map((x) => x.role), ['scenario']);

  const checked = agent(['check', wired(PRIVATE, 'private-check.json')]), reference = agent(['check', wired(STOCK, 'stock-check.json')]);
  const codes = reference.result.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('agent-without-model') && codes.includes('cascade-middle') && !codes.includes('no-clients'), codes.join());
  assert.deepEqual(reference.result.traces, [{ node: 'feed', source: 'embedded', requests: 3, lastArrival: 3 }]);
  assert.deepEqual(plain([checked.status, checked.basis, checked.result, checked.warnings]), [reference.status, reference.basis, reference.result, reference.warnings]);
  const legacy = (file) => { const r = run(['check', file]); return { status: r.status, stdout: r.stdout.replace(file, '<scenario>'), stderr: r.stderr }; };
  assert.deepEqual(legacy('private-check.json'), legacy('stock-check.json'), 'the legacy check reads the same');
});

// The bundled gateway with its client of 8 RPS made the private client: the bounded traffic search of the edition's CLI
// counts it as the base traffic and checks the same multipliers with the same seed metrics as for the stock client,
// loading only the edition's own modules and opening no connection.
test('a private client’s traffic search in agent-v1 counts its RPS and checks what the stock client does', (t) => {
  const { privateEdition, RECORDED_CLIENT } = require('./private-node.js');
  const edition = privateEdition({ files: { 'recorded-client': RECORDED_CLIENT } });
  t.after(edition.remove);
  const dir = path.join(edition.dir, 'work'); fs.mkdirSync(dir);
  const gateway = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
  const write = (name, type) => {
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ ...gateway, nodes: gateway.nodes.map((n) => (n.type === 'source' ? { ...n, type } : n)) }));
    return name;
  };
  // Records every module the CLI loads from outside its edition and every lookup or connection it starts.
  const outside = path.join(dir, 'outside.jsonl'), watch = path.join(temp(), 'watch.cjs');
  fs.writeFileSync(watch, `const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const root = ${JSON.stringify(fs.realpathSync(edition.dir) + path.sep)}, log = (x) => fs.appendFileSync(${JSON.stringify(outside)}, JSON.stringify(x) + '\\n');
for (const [name, fns] of [['dns', ['lookup', 'resolve', 'resolve4', 'resolve6']], ['net', ['connect', 'createConnection']], ['http', ['request', 'get']], ['https', ['request', 'get']]]) {
  const m = require('node:' + name);
  for (const fn of fns) { const original = m[fn]; m[fn] = function (...a) { log({ call: name + '.' + fn }); return original.apply(this, a); }; }
}
if (typeof fetch === 'function') { const original = fetch; globalThis.fetch = (...a) => { log({ call: 'fetch' }); return original(...a); }; }
process.on('exit', () => { for (const file of Object.keys(Module._cache)) if (file !== __filename && !file.startsWith(root)) log({ module: file }); });
`);
  const capacityOf = (file) => {
    const r = spawnSync(process.execPath, ['--require', watch, path.join(edition.dir, 'cli.js'), 'capacity', file, '--find', 'traffic', '--slo', 'ttft95<=1.5,okShare>=99.5', ...TRAFFIC, ...AGENT],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return answer(r);
  };
  const own = capacityOf(write('private-gateway.json', 'recorded-client')), stock = capacityOf(write('stock-gateway.json', 'source'));
  const s = own.result.search;
  assert.deepEqual([own.status, own.result.find, own.result.baseRps], ['ok', 'traffic', 8], 'the private client is the base traffic');
  assert.deepEqual([s.status, s.highestPassing, s.lowestFailing, s.width], ['bracketed', 1.046875, 1.0625, 0.015625]);
  const fail = own.result.tested.find((x) => x.factor === 1.0625);
  assert.deepEqual([fail.seeds, fail.violation.seed], [{ checked: 3, passed: 2, ranges: [[1, 3]] }, 3]);
  assert.deepEqual(own.result, stock.result, 'the same multipliers, seeds and metrics as the stock client');
  assert.equal(fs.existsSync(outside) ? fs.readFileSync(outside, 'utf8') : '', '', 'nothing outside the edition was loaded or looked up');
});

// The models of the bundled gateway made a private type of the LLM family: @llm selects them and the copies of them that
// pool: changes make, sized before any copy as for the stock models.
test('a private edition sizes the pools of its LLM type through pool: changes before any copy', (t) => {
  const { privateEdition } = require('./private-node.js');
  const edition = privateEdition({ files: { 'team-llm': `'use strict';\nmodule.exports = { ...require('./llm.js'), id: 'team-llm' };\n` } });
  t.after(edition.remove);
  const dir = path.join(edition.dir, 'work'); fs.mkdirSync(dir);
  const gateway = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({ ...gateway, nodes: gateway.nodes.map((n) => (n.type === 'llm' ? { ...n, type: 'team-llm' } : n)) }));
  const sized = (sets, o = {}) => {
    const r = spawnSync(process.execPath, [...(o.node || []), path.join(edition.dir, 'cli.js'), 'capacity', 'team.json', '--find', 'nodes', '--node-range', '1:1', '--slo', 'perHour>=0',
      '--duration', '1', '--warmup', '0', '--seed', '1', '--seeds', '1', ...sets.flatMap((x) => ['--set', x]), ...AGENT], { cwd: dir, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const ok = answer(sized(['pool:@llm=200', 'pool:LLM#*=253']));
  assert.deepEqual([ok.status, ok.result.current, ok.result.search.minimum], ['ok', 256, 1]);
  const p = probe(edition.dir);
  const no = refused(sized(['pool:@llm=200', 'pool:LLM-2=200'], { node: p.node }), 'pool_size_limit', '--pool');
  assert.equal(no.error.message, 'The pool @llm has 399 nodes. capacity searches pools of 1 to 256 nodes.');
  refused(sized(['pool:@llm=200', 'pool:LLM-2=200', 'pool:@team-llm=5'], { node: p.node }), 'pool_size_limit', '--set');
  assert.deepEqual(p.counts(), untouched);
});

// ---------- the report link changed by another writer ----------

// Another program changes the report entry at the k-th file operation of the CLI on it: it points the name at an input
// by a symbolic or a hard link, or saves a report of its own there, each by a rename, as tools retarget a name; flap
// alternates the link to an input and its own report at every other operation from the k-th on. After every such
// moment the inputs keep their bytes and names, no temporary file stays, and every report left is complete.
const REPORT_EDITS = ['symlink', 'hardlink', 'save', 'flap'];
function competitor(dir, report, edit, k, mark) {
  const file = path.join(temp(), 'competitor.cjs');
  fs.writeFileSync(file, `const fs = require('node:fs'), path = require('node:path');
const dir = ${JSON.stringify(dir)}, report = ${JSON.stringify(report)}, mark = ${JSON.stringify(mark)};
const original = {}; let calls = 0, busy = false;
const ours = (p) => { if (typeof p !== 'string') return false; const abs = path.resolve(p); return path.dirname(abs) === dir && path.basename(abs).includes(path.basename(report)); };
let flaps = 0;
function edit() {
  const temporary = path.join(dir, 'competitor.part'), kind = ${JSON.stringify(edit)} === 'flap' ? (flaps++ % 2 ? 'save' : 'symlink') : ${JSON.stringify(edit)};
  if (kind === 'symlink') original.symlinkSync('gateway.json', temporary);
  else if (kind === 'hardlink') original.linkSync(path.join(dir, 'gateway.json'), temporary);
  else original.writeFileSync(temporary, '{"theirs":true}\\n');
  original.renameSync(temporary, report); original.writeFileSync(mark, String(calls));
}
for (const name of ['lstatSync', 'statSync', 'realpathSync', 'openSync', 'renameSync', 'linkSync', 'readlinkSync', 'existsSync', 'writeFileSync', 'symlinkSync', 'unlinkSync']) {
  original[name] = fs[name];
  fs[name] = function (p, ...rest) {
    if (!busy && (ours(p) || ours(rest[0])) && (${JSON.stringify(edit)} === 'flap' ? ++calls >= ${k} && (calls - ${k}) % 2 === 0 : ++calls === ${k})) { busy = true; try { edit(); } finally { busy = false; } }
    return original[name].call(this, p, ...rest);
  };
}`);
  return file;
}

// The CLI in its own process, without waiting for it: several competitors run at once.
function cliLater(args, { cwd, lang = 'en', node = [] }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...node, CLI, ...args], { cwd, env: { ...process.env, DRYLAY_LANG: lang } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr, cwd }));
  });
}

test('a report link retargeted by another writer before publication never reaches an input; a report is whole or refused', async () => {
  const states = {
    missing: () => {},
    regular: (dir) => fs.writeFileSync(path.join(dir, 'report.json'), '{"previous":true}\n'),
    linked: (dir) => { fs.writeFileSync(path.join(dir, 'old.json'), '{"previous":true}\n'); fs.symlinkSync('old.json', path.join(dir, 'report.json')); },
    aimed: (dir) => fs.symlinkSync('hard.json', path.join(dir, 'report.json')),
    shared: (dir) => { fs.writeFileSync(path.join(dir, 'old.json'), '{"previous":true}\n'); fs.linkSync(path.join(dir, 'old.json'), path.join(dir, 'report.json')); },
  };
  let moments = 0, refusals = 0;
  const race = async (state, setup, edit) => {
    for (let k = 1; ; k++) {
      const dir = fs.realpathSync(sandbox()), report = path.join(dir, 'report.json'), mark = path.join(temp(), 'edited');
      setup(dir);
      const inputs = ['gateway.json', 'hard.json', 'soft.json'].map((f) => [f, snapshot(dir)[f]]);
      const lang = k % 2 ? 'en' : 'ru', where = `${state} ${edit} k=${k}`;
      const r = await cliLater(['check', 'gateway.json', ...AGENT, '--report-file', 'report.json'], { cwd: dir, lang, node: ['--require', competitor(dir, report, edit, k, mark)] });
      const after = snapshot(dir), edited = fs.existsSync(mark);
      for (const [f, before] of inputs) assert.deepEqual(after[f], before, `${where}: the input ${f} is untouched`);
      assert.deepEqual(Object.keys(after).filter((f) => /\.tmp$|\.part$/.test(f)), [], `${where}: no temporary file stays`);
      const reports = ['report.json', 'old.json'].map((f) => path.join(dir, f))
        .filter((f) => fs.existsSync(f) && fs.statSync(f).ino !== fs.statSync(path.join(dir, 'gateway.json')).ino)
        .map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))).filter((d) => d.v);
      if (r.status === 0) {
        const out = answer(r);
        assert.equal(out.status, 'ok', where);
        for (const d of reports) assert.deepEqual([d.operation, d.result, d.recipe], ['check', out.result, out.recipe], `${where}: a complete report`);
        assert.ok(reports.length > 0 || edited, `${where}: the report is there unless the other writer replaced it later`);
      } else {
        assert.equal(answer(r).error.code, 'report_collision', where); refused(r, 'report_collision', '--report-file'); refusals++;
        assert.deepEqual(reports, [], `${where}: a refusal writes no report`);
      }
      if (!edited) return;
      moments++;
    }
  };
  await Promise.all(Object.entries(states).flatMap(([state, setup]) => REPORT_EDITS.map((edit) => race(state, setup, edit))));
  assert.ok(moments >= 100, `the edit happened at ${moments} moments`);
  assert.ok(refusals > 0, 'a report link pointed at an input in time is refused');
});

test('a report named after an input removed during the run is refused and nothing appears under its name', () => {
  // case run names only the case directory, so the scenario inside it is read, and removed, during the calculation.
  const root = temp(), dir = path.join(root, 'case'), file = path.join(dir, 'scenario.json'), preload = path.join(temp(), 'remove.cjs');
  fs.cpSync(path.join(repo, 'cases', 'timestamp-in-prompt'), dir, { recursive: true });
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8')); c.run = { duration: '60', seeds: 1 }; delete c.golden;
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(c));
  fs.writeFileSync(preload, `const fs = require('node:fs'), read = fs.readFileSync;
fs.readFileSync = function (f, ...rest) {
  const data = read.call(this, f, ...rest);
  if (typeof f === 'string' && fs.existsSync(f) && fs.realpathSync(f) === ${JSON.stringify(fs.realpathSync(file))}) fs.unlinkSync(f);
  return data;
};`);
  refused(cli(['case', 'run', 'case', ...AGENT, '--report-file', 'case/scenario.json'], { cwd: root, node: ['--require', preload] }), 'report_collision', '--report-file');
  assert.equal(fs.existsSync(file), false, 'the removed input stays removed');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !fs.readdirSync(path.join(repo, 'cases', 'timestamp-in-prompt')).includes(f)), [], 'nothing new in the case');
});

// ---------- a recipe with a report ----------

// The call that asked for a report gives a recipe that asks for one too, under a name of the restored set that is none
// of its inputs nor the directories holding them, so the set restored anywhere replays with its report beside it.
function replayWithReport(args, cwd, bytes) {
  const out = answer(cli(args, { cwd }));
  assert.equal(out.status, 'ok', JSON.stringify(out.error));
  const recipe = out.recipe, elsewhere = temp();
  assert.equal(recipe.argv.length, args.length, 'argv keeps its length');
  const named = recipe.argv.flatMap((a, i) => (recipe.argv[i - 1] === '--report-file' ? [a] : []));
  assert.equal(named.length, args.filter((a) => a === '--report-file').length, 'every --report-file keeps its value');
  const taken = recipe.inputs.flatMap((x) => [x.ref, x.ref.split('/')[0]]).map((p) => p.toLowerCase());
  for (const name of named) {
    assert.ok(!name.includes('/') && !path.isAbsolute(name) && name !== '.' && name !== '..', `${name} is a plain file name`);
    assert.ok(!taken.includes(name.toLowerCase()), `${name} is no input of the set: ${taken}`);
  }
  restore(recipe, bytes, elsewhere);
  const before = snapshot(elsewhere), replay = cli(recipe.argv, { cwd: elsewhere }), again = answer(replay);
  assert.equal(replay.status, 0, replay.stdout);
  assert.deepEqual([again.result, again.recipe.inputs, again.recipe.argv], [out.result, recipe.inputs, recipe.argv]);
  const after = snapshot(elsewhere), last = named[named.length - 1];
  for (const f of Object.keys(before)) assert.deepEqual(after[f], before[f], `the restored ${f} keeps its bytes`);
  assert.deepEqual(Object.keys(after).filter((f) => !(f in before)), [last], 'only the report appears');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(elsewhere, last), 'utf8')).result, out.result);
  return { out, named };
}

test('a recipe emitted with a report replays from the restored inputs alone, with its report under a free name', () => {
  const root = temp(), original = path.join(root, 'original'), reports = path.join(root, 'reports'), bytes = new Map();
  fs.mkdirSync(original); fs.mkdirSync(reports);
  const scenario = path.join(original, 'gateway.json'); fs.copyFileSync(GATEWAY, scenario); keep(bytes, scenario);
  const run = ['run', scenario, '--duration', '20', '--warmup', '0', '--seed', '1', '--seeds', '1', ...AGENT];
  // The report and the input share a name in different directories: the recipe gives the report another one.
  const same = replayWithReport([...run, '--report-file', path.join(reports, 'gateway.json')], original, bytes);
  assert.equal(JSON.stringify(same.out.recipe).includes(root), false, 'no private root');
  assert.ok(fs.existsSync(path.join(reports, 'gateway.json')), 'the original call wrote the report it was asked for');
  // In any letter case, and for every repeat of the flag, the last of which is the one written.
  replayWithReport([...run, '--report-file', 'first.json', '--report-file', path.join(reports, 'GATEWAY.JSON')], original, bytes);
  // A plain name that is free stays as it was; a report in a subdirectory keeps only its name.
  assert.deepEqual(replayWithReport([...run, '--report-file', 'report.json'], original, bytes).named, ['report.json']);
  assert.deepEqual(replayWithReport([...run, '--report-file', '../reports/r.json'], original, bytes).named, ['r.json']);
  // Two inputs with one name in directories: the report may not take a directory name of the set either.
  const pair = ['baseline', 'proposal'].map((label) => {
    const file = path.join(root, 'company', label, 'gateway.json'); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(GATEWAY, file); keep(bytes, file); return file;
  });
  const compare = ['compare', ...pair, '--set-b', 'traffic=2', '--duration', '20', '--warmup', '0', '--seed', '1', '--seeds', '1', ...AGENT];
  replayWithReport([...compare, '--report-file', path.join(reports, 'baseline')], root, bytes);
  assert.deepEqual(replayWithReport([...compare, '--report-file', path.join(reports, 'gateway.json')], root, bytes).named, ['gateway.json'],
    'a name that only a deeper input has is free at the top of the set');
  // When the name with .report is an input too, the next free number follows.
  const taken = path.join(original, 'gateway.report.json'); fs.copyFileSync(GATEWAY, taken); keep(bytes, taken);
  assert.deepEqual(replayWithReport(['compare', scenario, taken, ...compare.slice(3), '--report-file', path.join(reports, 'gateway.json')], original, bytes).named,
    ['gateway.report-2.json']);
});

// --event targets: a node that no evaluated scenario has stops the command with invalid_event; a target only one side,
// combination or pool size has, and an event that changes nothing on its node, are warnings.
const NOPE = ['--event', '10:kill:NoSuchNode'];
const NOOP = ['--event', '10:slow:n3'];   // the router has no slow action
const CAP_FAIL = ['--slo', 'perHour<=0', '--duration', '5', '--warmup', '0', '--seed', '1', '--seeds', '1'];
const OBS_WINDOW = path.join(repo, 'examples', 'observed-window.json');
const eventRefused = (r, label) => {
  assert.equal(r.status, 2, `${label}: ${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /NoSuchNode|n4~9/, label);
};

test('an --event node that no evaluated scenario has stops run, compare, sweep, capacity and backtest with invalid_event', () => {
  for (const args of [['run', GATEWAY, ...SHORT], ['compare', GATEWAY, '--set-b', '@router.strategy=rr', ...SHORT],
    ['capacity', GATEWAY, '--slo', 'okShare>=99', ...SHORT], ['capacity', GATEWAY, '--find', 'nodes', '--slo', 'okShare>=99', ...SHORT]]) {
    const r = cli([...args, ...NOPE, ...AGENT]), out = answer(r);
    assert.equal(r.status, 2, args.join(' '));
    assert.deepEqual([out.status, out.error.code, out.error.field], ['error', 'invalid_event', '--event'], args.join(' '));
    assert.match(out.error.message, /NoSuchNode/);
    const text = cli([...args, ...NOPE]);
    eventRefused(text, args.join(' '));
    assert.equal(text.stdout, '', 'nothing is measured');
  }
  for (const args of [['sweep', GATEWAY, '--vary', 'traffic=1,2', ...SHORT], ['sweep', GATEWAY, '--vary', 'traffic=1', '--csv', ...SHORT],
    ['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:2', '--slo', 'okShare>=99', ...SHORT],
    ['backtest', GATEWAY, '--obs', OBS_WINDOW, '--seeds', '1']]) {
    const r = cli([...args, ...NOPE]);
    eventRefused(r, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  }
});

test('compare warns about an --event node that only one variant has and stops when neither has it', () => {
  const b = cli(['compare', GATEWAY, '--set-b', 'pool:@llm=4', '--event', '0:kill:n4~4', ...SHORT, ...AGENT]), outB = answer(b);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(outB.status, 'ok');
  assert.deepEqual(outB.warnings.filter((w) => w.includes('n4~4')).length, 1, outB.warnings.join('\n'));
  assert.match(outB.warnings.find((w) => w.includes('n4~4')), /\bA\b/, 'names the side without the node');
  const a = cli(['compare', GATEWAY, '--set', 'pool:@llm=4', '--set-b', 'pool:@llm=3', '--event', '0:kill:n4~4', ...SHORT, ...AGENT]), outA = answer(a);
  assert.equal(a.status, 0, a.stderr);
  assert.match(outA.warnings.find((w) => w.includes('n4~4')), /\bB\b/);
  const text = cli(['compare', GATEWAY, '--set-b', 'pool:@llm=4', '--event', '0:kill:n4~4', ...SHORT]);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.split('\n').some((l) => l.startsWith('> ') && l.includes('n4~4')), text.stdout);
  const legacy = JSON.parse(cli(['compare', GATEWAY, '--set-b', 'pool:@llm=4', '--event', '0:kill:n4~4', ...SHORT, '--json']).stdout);
  assert.equal(legacy.warnings.filter((w) => w.includes('n4~4')).length, 1);
  const neither = cli(['compare', GATEWAY, '--set-b', 'pool:@llm=4', '--event', '0:kill:n4~9', ...SHORT, ...AGENT]);
  assert.equal(neither.status, 2);
  assert.equal(answer(neither).error.code, 'invalid_event');
});

test('compare and sweep report an --event that changes nothing on its node once; without warnings the legacy JSON keeps its keys', () => {
  const c = answer(cli(['compare', GATEWAY, '--set-b', '@router.strategy=rr', ...NOOP, ...SHORT, ...AGENT]));
  assert.equal(c.warnings.filter((w) => /no effect/.test(w)).length, 1, c.warnings.join('\n'));
  const cj = JSON.parse(cli(['compare', GATEWAY, '--set-b', '@router.strategy=rr', ...NOOP, ...SHORT, '--json']).stdout);
  assert.equal(cj.warnings.filter((w) => /no effect/.test(w)).length, 1);
  const ct = cli(['compare', GATEWAY, '--set-b', '@router.strategy=rr', ...NOOP, ...SHORT]).stdout;
  assert.ok(ct.split('\n').some((l) => l.startsWith('> ') && /no effect/.test(l)), ct);
  assert.equal('warnings' in JSON.parse(cli(['compare', GATEWAY, '--set-b', '@router.strategy=rr', ...SHORT, '--json']).stdout), false);

  const sj = JSON.parse(cli(['sweep', GATEWAY, '--vary', 'traffic=1,2', ...NOOP, ...SHORT, '--json']).stdout);
  assert.equal(sj.warnings.filter((w) => /no effect/.test(w)).length, 1, 'one warning for every combination');
  // traffic=2 would be the cheapest and warn that it drops requests; a grid whose best row serves everything has no warnings
  assert.equal('warnings' in JSON.parse(cli(['sweep', GATEWAY, '--vary', 'traffic=0.5,1', ...SHORT, '--json']).stdout), false);
  const st = cli(['sweep', GATEWAY, '--vary', 'traffic=1', ...NOOP, ...SHORT]).stdout;
  assert.ok(st.split('\n').some((l) => l.startsWith('> ') && /no effect/.test(l)), st);
  const csv = cli(['sweep', GATEWAY, '--vary', 'traffic=1', ...NOOP, ...SHORT, '--csv']);
  assert.equal(csv.status, 0, csv.stderr);
  assert.match(csv.stderr, /no effect/, 'the warning goes to stderr');
  assert.doesNotMatch(csv.stdout, /no effect/, 'stdout stays CSV');
  assert.match(csv.stdout.split('\n')[0], /^traffic,/);
});

// A scenario file whose own events[] slows the router, which has no slow action: the loader's warning reaches every
// output of every command, once.
function fileEventScenario() {
  const dir = temp(), g = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
  g.events = [{ t: 0, do: 'slow', node: 'n3' }];
  fs.writeFileSync(path.join(dir, 'events.json'), JSON.stringify(g, null, 1));
  return path.join(dir, 'events.json');
}
test('compare, sweep, capacity and backtest report the warnings of the events[] in the scenario file', () => {
  const file = fileEventScenario(), once = (list, label) => assert.equal(list.filter((w) => /no effect/.test(w)).length, 1, `${label}: ${list.join('\n')}`);
  const cases = {
    compare: ['compare', file, '--set-b', '@router.strategy=rr', ...SHORT],
    compare2: ['compare', file, file, ...SHORT],
    sweep: ['sweep', file, '--vary', 'traffic=1,2', ...SHORT],
    capacity: ['capacity', file, ...CAP_FAIL],
    nodes: ['capacity', file, '--find', 'nodes', ...CAP_FAIL],
    range: ['capacity', file, '--find', 'nodes', '--node-range', '1:1', ...CAP_FAIL],
    backtest: ['backtest', file, '--obs', OBS_WINDOW, '--seeds', '1'],
  };
  for (const [label, args] of Object.entries(cases)) {
    const json = cli([...args, '--json']);
    assert.equal(json.status, 0, `${label}: ${json.stderr}`);
    once(JSON.parse(json.stdout).warnings || [], label + ' --json');
    const text = cli(args).stdout.split('\n').filter((l) => l.startsWith('> '));
    once(text, label + ' text');
  }
  for (const label of ['compare', 'compare2', 'capacity', 'range']) once(answer(cli([...cases[label], ...AGENT])).warnings, label + ' agent-v1');
  const csv = cli([...cases.sweep, '--csv']);
  assert.match(csv.stderr, /no effect/);
  assert.doesNotMatch(csv.stdout, /no effect/);
  assert.equal('warnings' in JSON.parse(cli(['sweep', GATEWAY, '--vary', 'traffic=1', ...SHORT, '--json']).stdout), false, 'no warnings, no key');
});

test('an --event time or duration too large for a finite number of seconds is invalid_event', () => {
  const huge = '1' + '0'.repeat(400);   // digits only, but beyond the largest finite double
  for (const spec of [`${huge}:kill:NoSuchNode`, `${huge}:kill:n4`, '10:spike:n1:1e999', `10:spike:n1:${huge}`]) {
    const r = cli(['run', GATEWAY, ...SHORT, '--event', spec, ...AGENT]), out = answer(r);
    assert.equal(r.status, 2, spec);
    assert.deepEqual([out.error.code, out.error.field], ['invalid_event', '--event'], spec);
    const text = cli(['run', GATEWAY, ...SHORT, '--event', spec]);
    assert.equal(text.status, 2, spec);
    assert.equal(text.stdout, '', spec);
  }
});

test('sweep runs an --event node that some combinations lack with a warning and stops when every combination lacks it', () => {
  const some = cli(['sweep', GATEWAY, '--vary', 'pool:@llm=3,4', '--event', '0:kill:n4~4', ...SHORT, '--json']);
  assert.equal(some.status, 0, some.stderr);
  assert.equal(JSON.parse(some.stdout).warnings.filter((w) => w.includes('n4~4')).length, 1);
  eventRefused(cli(['sweep', GATEWAY, '--vary', 'pool:@llm=3,4', '--event', '0:kill:n4~9', ...SHORT]), 'sweep n4~9');
});

test('capacity shows --event warnings in every text branch, its legacy JSON and agent-v1, and accepts a node only larger pools have', () => {
  const has = (text) => text.split('\n').some((l) => l.startsWith('> ') && /no effect/.test(l));
  const traffic = cli(['capacity', GATEWAY, ...CAP_FAIL, ...NOOP]);
  assert.match(traffic.stdout, /1\/64/, 'the early return of the traffic search');
  assert.ok(has(traffic.stdout), traffic.stdout);
  const legacyNodes = cli(['capacity', GATEWAY, '--find', 'nodes', ...CAP_FAIL, ...NOOP]);
  assert.match(legacyNodes.stdout, /insufficient/, 'the early return of the bisection');
  assert.ok(has(legacyNodes.stdout), legacyNodes.stdout);
  const range = cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:1', ...CAP_FAIL, ...NOOP]);
  assert.match(range.stdout, /Every pool size/, 'the early return of the range search');
  assert.ok(has(range.stdout), range.stdout);
  for (const args of [[...CAP_FAIL], ['--find', 'nodes', ...CAP_FAIL], ['--find', 'nodes', '--node-range', '1:1', ...CAP_FAIL]]) {
    const doc = JSON.parse(cli(['capacity', GATEWAY, ...args, ...NOOP, '--json']).stdout);
    assert.equal(doc.warnings.filter((w) => /no effect/.test(w)).length, 1, args.join(' '));
    assert.equal('warnings' in JSON.parse(cli(['capacity', GATEWAY, ...args, '--json']).stdout), false, args.join(' '));
  }
  const agent = answer(cli(['capacity', GATEWAY, ...CAP_FAIL, ...NOOP, ...AGENT]));
  assert.equal(agent.warnings.filter((w) => /no effect/.test(w)).length, 1);
  const grown = cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:4', ...CAP_FAIL, '--event', '0:kill:n4~4', ...AGENT]), g = answer(grown);
  assert.equal(grown.status, 0, grown.stderr);
  assert.ok(g.warnings.some((w) => w.includes('n4~4')), 'smaller sizes run without the event');
  const absent = cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:4', ...CAP_FAIL, '--event', '0:kill:n4~9', ...AGENT]);
  assert.equal(absent.status, 2);
  assert.equal(answer(absent).error.code, 'invalid_event');
});

// A search that stops at a size without the --event node never applied the event: the answer is invalid_event, not a
// result measured without it.
test('capacity --find nodes refuses an --event node absent from every pool size the search actually ran', () => {
  const PASS = ['--slo', 'perHour>=0', '--duration', '5', '--warmup', '0', '--seed', '1', '--seeds', '1'], EV = ['--event', '0:kill:n4~4'];
  const agent = cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:4', ...PASS, ...EV, ...AGENT]), out = answer(agent);
  assert.equal(agent.status, 2, agent.stdout);
  assert.deepEqual([out.status, out.error.code, out.error.field], ['error', 'invalid_event', '--event']);
  assert.match(out.error.message, /n4~4/);
  for (const args of [['--node-range', '1:4'], []]) {
    for (const mode of [[], ['--json']]) {
      const r = cli(['capacity', GATEWAY, '--find', 'nodes', ...args, ...PASS, ...EV, ...mode]);
      assert.equal(r.status, 2, [...args, ...mode].join(' ') + '\n' + r.stdout);
      assert.equal(r.stdout, '', 'no result measured without the event');
      assert.match(r.stderr, /n4~4/);
    }
  }
  // When the search ran some sizes with the node and some without, the warning names the sizes that ran without it.
  const some = answer(cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '3:4', ...CAP_FAIL, ...EV, ...AGENT]));
  assert.equal(some.status, 'failed');
  const w = some.warnings.filter((x) => x.includes('n4~4'));
  assert.equal(w.length, 1, some.warnings.join('\n'));
  assert.match(w[0], /\b3\b/, 'names the size that ran without the event');
  assert.doesNotMatch(w[0], /from 3 to 4/, 'size 4 ran with the event');
});

test('an --event error lists only nodes that some evaluated scenario has', () => {
  const one = cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:1', ...CAP_FAIL, ...NOPE, ...AGENT]), out = answer(one);
  assert.equal(one.status, 2);
  assert.match(out.error.message, /Available: .*"LLM-1"/, out.error.message);
  assert.doesNotMatch(out.error.message, /LLM-2|LLM-3/, 'a one-node pool has only LLM-1');
  const b = answer(cli(['compare', GATEWAY, '--set-b', 'pool:@llm=4', ...NOPE, ...SHORT, ...AGENT]));
  assert.match(b.error.message, /"LLM#4"/, 'variant B has the copy LLM#4');
  const s = cli(['sweep', GATEWAY, '--vary', 'pool:@llm=1,4', ...NOPE, ...SHORT]);
  assert.equal(s.status, 2);
  assert.match(s.stderr, /"LLM#4"/, 'the four-node combination has LLM#4');
});

test('sweep checks --event targets one combination at a time', () => {
  // 3000 combinations of pools up to 250 nodes: holding every graph at once needs far more than this heap.
  const r = cli(['sweep', GATEWAY, '--vary', 'pool:@llm=1:250:1', '--vary', 'traffic=1:12:1', '--seeds', '1', ...NOPE], { node: ['--max-old-space-size=48'] });
  assert.equal(r.status, 2, r.stderr.slice(-400));
  assert.match(r.stderr, /NoSuchNode/);
});

// Scoped validated evidence: what the observations checked, and the scenario's note only for a proven, unmodified run.
const GLM5 = path.join(repo, 'cases', 'inferencex-glm5-decode');
const GLM5_NOTE = 'InferenceX GLM-5-FP8 on vLLM with tensor parallelism 8. Median decode time per output token at concurrency 16 only.';
const ONLY_TABLE = 'Only the aggregate metrics listed in this table were checked against observations.';
const FACT_TABLE = /^\| Metric \| Observed \| Model \|/m;
// A copy of the GLM-5 case with change(caseJSON, observedJSON) applied.
function glm5Case(change) {
  const dir = path.join(temp(), 'glm5');
  fs.cpSync(GLM5, dir, { recursive: true });
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8')), ob = JSON.parse(fs.readFileSync(path.join(dir, 'observed.json'), 'utf8'));
  change(c, ob);
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(c, null, 1) + '\n');
  fs.writeFileSync(path.join(dir, 'observed.json'), JSON.stringify(ob, null, 1) + '\n');
  return dir;
}
// A validated case proven by replica windows alone: two LLM replicas, ten long requests and no aggregate metrics.
function replicaCase() {
  const dir = path.join(temp(), 'replica-only'), trace = Array.from({ length: 10 }, (_, i) => ({ t: 0.1 * (i + 1), prompt: 10, out: 2000, prefix: i }));
  const llm = (id, i) => ({ id, type: 'llm', name: 'LLM-' + (i + 1), x: 400, y: 100 * i, p: { maxSeqs: 32, queueMax: 64, decodeTps: 1, batchPenalty: 0, warmup: 0, sleepAfter: 0, prefillTps: 12000 } });
  const files = {
    'scenario.json': { dir: 'h', basis: 'validated', basisNote: 'Replica load of two LLM nodes only', cfg: { thr: 75 }, edges: [{ from: 'src', to: 'rt' }, { from: 'rt', to: 'a' }, { from: 'rt', to: 'b' }],
      nodes: [{ id: 'src', type: 'source', name: 'Client', x: 0, y: 0, p: { rps: 0, timeout: 1800 }, trace },
        { id: 'rt', type: 'router', name: 'Router', x: 200, y: 0, p: { strategy: 'rr', burst: false, failover: false } }, llm('a', 0), llm('b', 1)] },
    'calibration.json': { decode: [{ concurrency: 1, tok_per_sec: 1 }, { concurrency: 4, tok_per_sec: 1 }] },
    'observed.json': { replicas: { intervalSeconds: 300, windows: [{ a: 5, b: 5 }, { a: 5, b: 5 }] } },
    'case.json': { title: 'Replica windows', question: 'Do the replicas agree?', scenario: 'scenario.json', run: { warmup: '10', seed: 7, seeds: 1 },
      calibration: { node: '@llm', obs: 'calibration.json' }, observed: 'observed.json', variants: { a: { label: 'base', set: [] } }, claims: [] },
  };
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, doc] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(doc, null, 1) + '\n');
  return dir;
}

test('a validated case names the metrics its observations checked, with the scenario note, in text and agent-v1', () => {
  const text = cli(['case', 'run', 'inferencex-glm5-decode']);
  assert.equal(text.status, 0, text.stderr);
  const evidence = text.stdout.split('\n').find((l) => l.startsWith('Evidence: '));
  assert.ok(evidence.startsWith('Evidence: validated. Checked against observed traffic; predictions apply only to the compared metrics under the measured conditions.'), evidence);
  assert.ok(evidence.includes(GLM5_NOTE), evidence);
  assert.match(text.stdout, FACT_TABLE);
  assert.ok(text.stdout.includes(ONLY_TABLE), text.stdout);
  const out = answer(cli(['case', 'run', 'inferencex-glm5-decode', ...AGENT]));
  assert.deepEqual(out.result.evidence, { claimed: 'validated', proven: true, reasons: [], compared: ['tpot50'], comparedVariant: 'a', note: GLM5_NOTE });
  const ru = cli(['case', 'run', 'inferencex-glm5-decode'], { lang: 'ru' }).stdout;
  assert.ok(ru.includes('сверено с фактом. Модель проверена на реальном трафике; абсолютным числам можно доверять только по проверенным метрикам и в измеренных условиях'), ru);
});

test('a case validated by replica windows alone prints no empty metric table and says the replica loads were checked', () => {
  const dir = replicaCase(), text = cli(['case', 'run', dir]);
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.doesNotMatch(text.stdout, FACT_TABLE);
  assert.ok(!text.stdout.includes(ONLY_TABLE), 'no aggregate metric was compared');
  assert.match(text.stdout, /Replica-window loads were checked against observations/);
  const out = answer(cli(['case', 'run', dir, ...AGENT]));
  assert.deepEqual(out.result.evidence, { claimed: 'validated', proven: true, reasons: [], compared: [], comparedVariant: 'a', comparedReplicas: true, note: 'Replica load of two LLM nodes only' });
});

test('a validated case never endorses a modified variant or a failed check with its note', () => {
  const modified = glm5Case((c) => { c.variants.b = { label: 'slower decode', set: ['@llm.decodeTps=40'] }; });
  const text = cli(['case', 'run', modified]).stdout, evidence = text.split('\n').find((l) => l.startsWith('Evidence: '));
  assert.ok(evidence.startsWith('Evidence: assumed.'), evidence);
  assert.ok(!text.includes(GLM5_NOTE), 'the note describes the unmodified scenario');
  const m = answer(cli(['case', 'run', modified, ...AGENT]));
  assert.equal(m.basis, 'assumed');
  assert.deepEqual([m.result.evidence.compared, 'note' in m.result.evidence], [['tpot50'], false]);
  const failed = glm5Case((c, ob) => { ob.metrics.tpot50 = 60; });
  const f = cli(['case', 'run', failed, ...AGENT]), fo = answer(f);
  assert.equal(f.status, 1);
  assert.deepEqual([fo.result.evidence.proven, fo.result.evidence.compared, 'note' in fo.result.evidence], [false, ['tpot50'], false]);
  assert.ok(!cli(['case', 'run', failed]).stdout.includes(GLM5_NOTE));
});

test('a validated case with variant B says the observations checked variant A only', () => {
  const dir = glm5Case((c) => { c.variants.b = { label: 'model down', set: [], events: ['0:kill:model'] }; c.claims = []; delete c.golden; });
  const text = cli(['case', 'run', dir]);
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.ok(!text.stdout.includes(ONLY_TABLE), 'the unscoped sentence would cover variant B too');
  assert.match(text.stdout, /^Only the aggregate metrics listed in this table, for variant A, were checked against observations\.$/m, text.stdout);
  const out = answer(cli(['case', 'run', dir, ...AGENT]));
  assert.equal(out.basis, 'validated');
  assert.deepEqual([out.result.evidence.proven, out.result.evidence.compared, out.result.evidence.comparedVariant], [true, ['tpot50'], 'a']);
  assert.equal(out.result.variants.b.metrics.tpot50.mean, null, 'variant B is down and has no TPOT');
  const ru = cli(['case', 'run', dir], { lang: 'ru' }).stdout;
  assert.match(ru, /варианту? A/, ru);
});

test('case run prints unconfirmed evidence on its evidence line, not only below', () => {
  const failed = glm5Case((c, ob) => { ob.metrics.tpot50 = 60; });
  const text = cli(['case', 'run', failed]);
  assert.equal(text.status, 1);
  const evidence = text.stdout.split('\n').find((l) => l.startsWith('Evidence: '));
  assert.ok(evidence.startsWith('Evidence: validated (UNCONFIRMED — see the evidence check below).'), evidence);
  assert.ok(!evidence.includes('Checked against observed traffic'), 'no promise for an unconfirmed check');
  assert.match(text.stdout, /Evidence check failed:/);
  const ru = cli(['case', 'run', failed], { lang: 'ru' }).stdout.split('\n').find((l) => l.startsWith('Основание чисел: '));
  assert.ok(ru.startsWith('Основание чисел: сверено с фактом (не подтверждено — см. проверку ниже).'), ru);
  const unproven = cli(['case', 'run', unprovenCase()]).stdout.split('\n').find((l) => l.startsWith('Evidence: '));
  assert.ok(unproven.startsWith('Evidence: validated (UNCONFIRMED'), unproven);
});

test('the Russian GLM-5 case names its evidence once and translates the scenario note', () => {
  const ru = cli(['case', 'run', 'inferencex-glm5-decode'], { lang: 'ru' }), line = ru.stdout.split('\n').find((l) => l.startsWith('Основание чисел: '));
  assert.equal(ru.status, 0, ru.stderr);
  assert.equal((line.match(/[Сс]верено с фактом/g) || []).length, 1, line);
  assert.doesNotMatch(line, /Median decode time per output token/, 'the note is translated');
  assert.match(line, /16 одновременных запросах/, line);
  const dir = glm5Case((c) => { delete c.translations; });
  assert.ok(cli(['case', 'run', dir], { lang: 'ru' }).stdout.includes(GLM5_NOTE), 'an untranslated note is printed as written');
});

// capacity --find nodes grows a pool by copying its first node and shrinks it by keeping the first nodes: a pool whose
// nodes differ in type or parameters is sized as if they did not, which the answer says.
const MIXED = /mixes nodes/;
test('capacity --find nodes warns when the pool it sizes mixes node types or parameters, judged after the overrides', () => {
  const slower = ['--set', 'LLM-3.decodeTps=40'], hasLine = (text) => text.split('\n').some((l) => l.startsWith('> ') && MIXED.test(l));
  const text = cli(['capacity', GATEWAY, '--find', 'nodes', ...slower, ...CAP_FAIL]);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(hasLine(text.stdout), text.stdout);
  assert.match(text.stdout, /LLM-3/, 'names the nodes that differ from the first');
  const range = cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:1', ...slower, ...CAP_FAIL]).stdout;
  assert.ok(hasLine(range), range);
  for (const args of [['--find', 'nodes'], ['--find', 'nodes', '--node-range', '1:1']]) {
    const doc = JSON.parse(cli(['capacity', GATEWAY, ...args, ...slower, ...CAP_FAIL, '--json']).stdout);
    assert.equal(doc.warnings.filter((w) => MIXED.test(w)).length, 1, args.join(' '));
    assert.equal('warnings' in JSON.parse(cli(['capacity', GATEWAY, ...args, ...CAP_FAIL, '--json']).stdout), false, 'names and positions do not make a pool mixed');
  }
  const agent = answer(cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:1', ...slower, ...CAP_FAIL, ...AGENT]));
  assert.equal(agent.warnings.filter((w) => MIXED.test(w)).length, 1);
  assert.equal(answer(cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:1', ...CAP_FAIL, ...AGENT])).warnings.some((w) => MIXED.test(w)), false);
  const trimmed = answer(cli(['capacity', GATEWAY, '--find', 'nodes', '--node-range', '1:1', ...slower, '--set', 'pool:@llm=2', ...CAP_FAIL, ...AGENT]));
  assert.equal(trimmed.warnings.some((w) => MIXED.test(w)), false, 'the pool after the overrides holds two equal nodes');
  assert.equal(cli(['capacity', GATEWAY, ...slower, ...CAP_FAIL]).stdout.split('\n').some((l) => MIXED.test(l)), false, 'the traffic search sizes no pool');
});

test('capacity --find nodes refuses a --pool that the overrides removed before it inspects the pool', () => {
  const r = cli(['capacity', GATEWAY, '--find', 'nodes', '--set', 'pool:@llm=1', '--pool', 'n6', ...CAP_FAIL, ...AGENT]), out = answer(r);
  assert.equal(r.status, 2);
  assert.deepEqual([out.error.code, out.error.field], ['pool_not_found', '--pool']);
  const text = cli(['capacity', GATEWAY, '--find', 'nodes', '--set', 'pool:@llm=1', '--pool', 'n6', ...CAP_FAIL]);
  assert.equal(text.status, 2);
  assert.match(text.stderr, /n6/);
});

// run --format agent-v1: per-node load and bottleneck in graph order. load is the mean over the seeds; bind is the most
// frequent non-null bottleneck across seeds, a tie going to the one seen first, and null when no seed has one.
const nodesOf = (args) => answer(cli(['run', ...args, ...AGENT])).result.nodes;
// The gateway with prefill near the slot share, where the bottleneck of LLM-1 and LLM-2 changes from seed to seed.
const EDGE = ['--set', '@llm.prefillTps=6000', '--set', '@llm.maxBatchedTokens=0', '--duration', '60', '--warmup', '0'];
const modeOf = (binds) => { const seen = binds.filter((b) => b != null); if (!seen.length) return null; const n = (b) => seen.filter((x) => x === b).length; return seen.reduce((best, b) => (n(b) > n(best) ? b : best)); };

test('run --format agent-v1 lists every node in graph order with its id, name, type, mean load and modal bottleneck', () => {
  const out = answer(cli(['run', GATEWAY, ...SHORT, ...AGENT])), g = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
  assert.deepEqual(Object.keys(out.result), ['window', 'seeds', 'metrics', 'needAtLeast', 'errors', 'nodes', 'even']);
  assert.deepEqual(out.result.nodes.map((n) => [n.id, n.type]), g.nodes.map((n) => [n.id, n.type]));
  for (const n of out.result.nodes) assert.deepEqual(Object.keys(n), ['id', 'name', 'type', 'load', 'bind'], n.id);
  const detail = JSON.parse(cli(['run', GATEWAY, ...SHORT, '--json']).stdout).nodes;
  assert.deepEqual(out.result.nodes.map((n) => [n.name, n.load, n.bind]), detail.map((n) => [n.name, n.load, n.bind]), 'the same numbers as --json');
  assert.deepEqual(out.result.nodes.filter((n) => n.type !== 'llm').map((n) => [n.load, n.bind]), [[null, null], [null, null], [null, null]], 'nodes without a load report null');
  for (let first = 1; first <= 3; first++) {
    const per = [first, first + 1, first + 2].map((s) => nodesOf([GATEWAY, ...EDGE, '--seed', String(s), '--seeds', '1']));
    const many = nodesOf([GATEWAY, ...EDGE, '--seed', String(first), '--seeds', '3']);
    many.forEach((n, i) => assert.equal(n.bind, modeOf(per.map((p) => p[i].bind)), `${n.id} from seed ${first}`));
    if (first === 2) assert.deepEqual(per.map((p) => p[3].bind), ['pre', 'slot', 'slot'], 'LLM-1 from seed 2: the majority differs from the first seed');
  }
  const tie = nodesOf([GATEWAY, ...EDGE, '--seed', '2', '--seeds', '2']);
  assert.equal(tie[3].bind, 'pre', 'a tie goes to the bottleneck of the earliest seed');
});

test('run --format agent-v1 tells nodes with one name apart by id and reports service slot utilization', () => {
  const dir = temp(), g = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
  g.nodes.find((n) => n.id === 'n5').name = 'LLM-1';
  fs.writeFileSync(path.join(dir, 'twins.json'), JSON.stringify(g));
  const twins = nodesOf([path.join(dir, 'twins.json'), ...SHORT]).filter((n) => n.name === 'LLM-1');
  assert.deepEqual(twins.map((n) => n.id), ['n4', 'n5']);
  const rag = nodesOf([path.join(repo, 'scenarios', 'rag.json'), ...SHORT]), service = rag.find((n) => n.type === 'service');
  assert.ok(service.load > 0, `service load ${service.load}`);
  assert.equal(service.bind, 'slot');
});

// schema documents what each of the ten event actions does and which node types it changes, from the node catalog.
test('schema documents every events[] action with its effect and the node types it applies to', () => {
  const r = cli(['schema']), lines = r.stdout.split('\n');
  assert.equal(r.status, 0, r.stderr);
  const item = (action) => { const l = lines.find((x) => x.startsWith('  - `' + action + '`')); assert.ok(l, `no line for ${action}`); return l; };
  for (const a of ['kill', 'restore', 'slow', 'unslow', 'flush', 'spike', 'bust', 'unbust', 'bloat', 'unbloat']) item(a);
  assert.match(item('kill'), /any node/);
  assert.match(item('kill'), /stops sending new requests.*already sent may still finish/, 'a stopped client does not cancel what it sent');
  assert.match(item('flush'), /`llm`, `api`\)/);
  assert.doesNotMatch(item('flush'), /`cache`/, 'a response cache has no flush action');
  assert.match(item('slow'), /`cache`/);
  assert.doesNotMatch(item('slow'), /`router`/, 'a router has no slow action');
  assert.match(item('spike'), /`source`/);
  assert.match(item('spike'), /30/);
  assert.match(item('spike'), /trace/);
  for (const a of ['bust', 'unbust', 'bloat', 'unbloat']) assert.match(item(a), /\(`source`\)/, a);
  const ru = cli(['schema'], { lang: 'ru' }).stdout;
  assert.ok(ru.split('\n').some((l) => l.startsWith('  - `kill`') && /любой узел/.test(l) && /уже отправленные .*могут завершиться/.test(l)), 'the Russian schema lists the actions too');
});

test('agent-v1 rejects out-of-range overrides with override_range instead of silently clamping across all commands', () => {
  const dir = temp(), file = copyGateway(dir);
  const cases = [
    [['run', file, ...SHORT, '--set', '@llm.maxSeqs=0', ...AGENT], '--set'],
    [['run', file, ...SHORT, '--set', '@llm.maxSeqs=99999', ...AGENT], '--set'],
    [['run', file, ...SHORT, '--set', 'cfg.thr=101', ...AGENT], '--set'],
    [['compare', file, ...SHORT, '--set', '@llm.maxSeqs=0', '--set-b', '@router.strategy=rr', ...AGENT], '--set'],
    [['compare', file, ...SHORT, '--set-b', '@llm.maxSeqs=0', ...AGENT], '--set-b'],
    [['compare', file, ...SHORT, '--set-b', 'cfg.thr=5', ...AGENT], '--set-b'],
    [['capacity', file, '--slo', 'perHour>=0', '--duration', '30', '--warmup', '0', '--seeds', '1', '--set', '@llm.maxSeqs=0', ...AGENT], '--set'],
    [['review', file, '--set-b', '@llm.maxSeqs=0', '--slo', 'perHour>=0', '--duration', '30', '--warmup', '0', '--seeds', '1', ...AGENT], '--set-b'],
  ];
  for (const [args, field] of cases) {
    for (const lang of ['en', 'ru']) {
      const r = cli(args, { cwd: dir, lang });
      const out = refused(r, 'override_range', field);
      assert.match(out.error.message, lang === 'en' ? /between/ : /в диапазоне от/, `${lang}: ${args.join(' ')}`);
    }
  }
  // Strict mode also rejects unknown cfg.* keys and non-decimal or empty numeric literals consistently.
  for (const [args, code, field] of [
    [['run', file, ...SHORT, '--set', 'cfg.foo=50', ...AGENT], 'unknown_parameter', '--set'],
    [['compare', file, ...SHORT, '--set-b', 'cfg.foo=50', ...AGENT], 'unknown_parameter', '--set-b'],
    [['capacity', file, '--slo', 'perHour>=0', '--duration', '30', '--warmup', '0', '--seeds', '1', '--set', 'cfg.foo=50', ...AGENT], 'unknown_parameter', '--set'],
    [['review', file, '--set-b', 'cfg.foo=50', '--slo', 'perHour>=0', '--duration', '30', '--warmup', '0', '--seeds', '1', ...AGENT], 'unknown_parameter', '--set-b'],
    [['run', file, ...SHORT, '--set', '@llm.maxSeqs=0x10', ...AGENT], 'expected_number', '--set'],
    [['run', file, ...SHORT, '--set', '@llm.maxSeqs=', ...AGENT], 'expected_number', '--set'],
    [['run', file, ...SHORT, '--set', 'traffic=0x2', ...AGENT], 'expected_number', '--set'],
  ]) {
    refused(cli(args, { cwd: dir }), code, field);
  }
  // Legacy CLI without --format agent-v1 keeps clamping for backwards compatibility.
  const legacy = cli(['run', file, ...SHORT, '--set', '@llm.maxSeqs=0', '--json'], { cwd: dir });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).set[0], '@llm.maxSeqs=0');
});

test('overriding synthetic source parameters on a trace source warns in EN and RU while valid trace overrides stay quiet', () => {
  const replay = path.join(repo, 'scenarios', 'replay.json');
  const synthetic = ['@source.rps=20', '@source.prompt=500', '@source.sharedPct=50', '@source.prefixes=5', '@source.out=100', '@source.profile=day', '@source.nightPct=30'];
  for (const spec of synthetic) {
    const en = answer(cli(['run', replay, '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set', spec, ...AGENT]));
    assert.equal(en.status, 'ok', spec);
    assert.ok(en.warnings.some((w) => w.includes(spec) && /replays a traffic trace/.test(w)), `${spec}: ${JSON.stringify(en.warnings)}`);
    if (spec.includes('.rps=')) assert.ok(en.warnings.some((w) => w.includes('traffic=')), 'rps warning points to traffic=');
    const ru = answer(cli(['run', replay, '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set', spec, ...AGENT], { lang: 'ru' }));
    assert.ok(ru.warnings.some((w) => w.includes(spec) && /воспроизводит запись трафика/.test(w)), `ru ${spec}: ${JSON.stringify(ru.warnings)}`);
    if (spec.includes('.rps=')) assert.ok(ru.warnings.some((w) => w.includes('traffic=')), 'ru rps warning points to traffic=');
  }
  // Also warns in compare (--set-b), capacity, review (--set-b) and sweep (--vary).
  const cmp = answer(cli(['compare', replay, '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set-b', '@source.rps=20', ...AGENT]));
  assert.ok(cmp.warnings.some((w) => w.includes('@source.rps=20') && /replays a traffic trace/.test(w)));
  const cap = answer(cli(['capacity', replay, '--slo', 'perHour>=0', '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set', '@source.prompt=500', ...AGENT]));
  assert.ok(cap.warnings.some((w) => w.includes('@source.prompt=500') && /replays a traffic trace/.test(w)));
  const rev = answer(cli(['review', replay, '--slo', 'perHour>=0', '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set-b', '@source.out=100', ...AGENT]));
  assert.ok(rev.warnings.some((w) => w.includes('@source.out=100') && /replays a traffic trace/.test(w)));
  // Review Markdown report escapes HTML-like node names and contains no raw HTML tags in override warnings.
  const revMd = cli(['review', replay, '--slo', 'perHour>=0', '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set-b', '@source.rps=20']);
  assert.equal(revMd.status, 0, revMd.stderr);
  assert.doesNotMatch(revMd.stdout, /<multiplier>|<множитель>/);
  assert.match(revMd.stdout, /traffic=2/);
  const swp = cli(['sweep', replay, '--vary', '@source.rps=10,20', '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--json']);
  assert.equal(swp.status, 0, swp.stderr);
  assert.ok((JSON.parse(swp.stdout).warnings || []).some((w) => w.includes('@source.rps=10') && /replays a traffic trace/.test(w)));
  // share (with noTraces file-backed trace) warns on synthetic overrides, stays quiet on unloaded sharedPct, and sets traceRate for traffic=.
  const shWarn = cli(['share', replay, '--set', '@source.rps=20', '--base', 'https://tools.example/drylay/']);
  assert.equal(shWarn.status, 0, shWarn.stderr);
  assert.match(shWarn.stderr, /@source\.rps=20.*replays a traffic trace/);
  const shRu = cli(['share', replay, '--set', '@source.rps=20', '--base', 'https://tools.example/drylay/'], { lang: 'ru' });
  assert.equal(shRu.status, 0, shRu.stderr);
  assert.match(shRu.stderr, /@source\.rps=20.*воспроизводит запись трафика/);
  const shShared = cli(['share', replay, '--set', '@source.sharedPct=50', '--base', 'https://tools.example/drylay/']);
  assert.equal(shShared.status, 0, shShared.stderr);
  assert.doesNotMatch(shShared.stderr, /replays a traffic trace/);
  // backtest warns on trace overrides as well.
  const bt = cli(['backtest', replay, '--obs', path.join(repo, 'examples', 'observed-window.json'), '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set', '@source.rps=20', '--json']);
  assert.equal(bt.status, 0, bt.stderr);
  assert.ok((JSON.parse(bt.stdout).warnings || []).some((w) => w.includes('@source.rps=20') && /replays a traffic trace/.test(w)));
  // Two-file compare prefixes trace override warnings with the variant side.
  const twoCmp = answer(cli(['compare', replay, replay, '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set-b', '@source.rps=20', ...AGENT]));
  assert.ok(twoCmp.warnings.some((w) => w.startsWith('B · ') && w.includes('@source.rps=20')));

  // Valid overrides on a trace source produce no trace-override warning.
  for (const valid of ['traffic=2', '@source.klass=batch', '@source.timeout=30', '@source.deadline=600']) {
    const out = answer(cli(['run', replay, '--duration', '30', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set', valid, ...AGENT]));
    assert.equal(out.status, 'ok', valid);
    assert.equal(out.warnings.some((w) => /replays a traffic trace/.test(w)), false, `${valid}: ${JSON.stringify(out.warnings)}`);
  }

  // Embedded trace with prefix and no explicit shared count actually reads sharedPct, so sharedPct must not warn there.
  const dir = temp(), g = JSON.parse(fs.readFileSync(GATEWAY, 'utf8'));
  g.nodes[0].trace = [{ t: 0, prompt: 100, out: 10, prefix: 'sys' }];
  fs.writeFileSync(path.join(dir, 'prefix-only.json'), JSON.stringify(g));
  const prefixOnly = answer(cli(['run', 'prefix-only.json', '--duration', '10', '--warmup', '0', '--seed', '1', '--seeds', '1', '--set', '@source.sharedPct=50', ...AGENT], { cwd: dir }));
  assert.equal(prefixOnly.warnings.some((w) => /replays a traffic trace/.test(w)), false, 'prefix-only trace uses sharedPct');
});
