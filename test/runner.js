'use strict';
// npm test runs node test/run.js: every test/*.js file except the listed helpers, one line per suite, the failures
// with a rerun command at the end and the exit code of the whole run. These checks run the runner on small fixture
// folders and pin how it discovers the suites of this repository.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const runner = path.join(__dirname, 'run.js');

function fixture(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
const run = (args, env = {}) => spawnSync(process.execPath, [runner, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } });

const NODE_TEST = "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\n";
const PASSING = NODE_TEST + "test('keeps quiet when it passes', () => {});\ntest('also passes', () => {});\n";
const FAILING = NODE_TEST + "test('passes before the failure', () => {});\ntest('adds numbers', () => { assert.equal(1 + 1, 3); });\n";
const PLAIN = "console.log('ok first');\nconsole.log('ok second');\nconsole.log('\\n2 plain checks passed');\n";
const CRASH = "console.log('setting up');\nthrow new Error('boom while loading the scenario');\n";

test('a passing run prints one line per suite and exits 0', (t) => {
  const dir = fixture(t, { 'a.js': PASSING, 'b.js': PLAIN });
  const r = run(['--dir', dir]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.match(lines.find((l) => / a\b/.test(l)), /^✔ a\s+2 tests\s+\d/);
  assert.match(lines.find((l) => / b\b/.test(l)), /^✔ b\s+2 plain checks passed\s+\d/);
  assert.match(lines[lines.length - 1], /^OK: 2 suites passed/);
  assert.doesNotMatch(r.stdout, /keeps quiet when it passes|ok first|TAP version/, 'passing details stay out of the default output');
});

test('a failing test names itself, its assertion and a rerun command, and the run exits 1', (t) => {
  const dir = fixture(t, { 'a.js': PASSING, 'math.js': FAILING });
  const r = run(['--dir', dir]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^✖ math\s+1 of 2 tests failed/m);
  assert.match(r.stdout, /not ok 2 - adds numbers/);
  assert.match(r.stdout, /2 !== 3/);
  assert.match(r.stdout, new RegExp(`Rerun: node ${path.join(dir, 'math.js').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(r.stdout, /npm test -- --verbose/);
  assert.match(r.stdout, /FAILED: 1 of 2 suites/);
  assert.doesNotMatch(r.stdout, /passes before the failure|keeps quiet|TestContext\.<anonymous>/, 'passing tests and stack frames are left out');
});

test('a suite that crashes before it reports shows the end of its output', (t) => {
  const dir = fixture(t, { 'crash.js': CRASH, 'b.js': PLAIN });
  const r = run(['--dir', dir]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^✖ crash\s+exit code 1/m);
  assert.match(r.stdout, /boom while loading the scenario/);
  assert.match(r.stdout, /^✔ b\b/m, 'the other suites still run');
});

test('a node:test file in which no test ran fails instead of passing quietly', (t) => {
  const dir = fixture(t, { 'empty.js': NODE_TEST + "test.skip('later', () => {});\n" });
  const r = run(['--dir', dir]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^✖ empty\s+no test ran \(1 skipped\)/m);
});

test('--verbose shows the full output of every suite', (t) => {
  const dir = fixture(t, { 'a.js': PASSING, 'b.js': PLAIN });
  const r = run(['--dir', dir, '--verbose']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /keeps quiet when it passes/);
  assert.match(r.stdout, /ok first/);
});

// --verbose only adds the raw output: each suite line, the counts, the summary and the exit code stay the same.
test('switching verbosity changes neither a verdict, the counts nor the exit code', (t) => {
  const dir = fixture(t, { 'a.js': PASSING, 'b.js': PLAIN, 'empty.js': NODE_TEST + "test.skip('later', () => {});\n", 'math.js': FAILING });
  const verdicts = (r) => r.stdout.split('\n').filter((l) => /^[✔✖] /.test(l)).map((l) => l.replace(/\s+[\d.]+ s$/, ''));
  const summary = (r) => r.stdout.split('\n').find((l) => /^(OK|FAILED):/.test(l)).replace(/ in \d+ s\b/, '');
  const quiet = run(['--dir', dir]), loud = run(['--dir', dir, '--verbose']);
  assert.deepEqual(verdicts(loud), verdicts(quiet));
  assert.deepEqual(verdicts(quiet).slice(0, 3), ['✔ a      2 tests', '✔ b      2 plain checks passed', '✖ empty  no test ran (1 skipped)']);
  assert.equal(summary(loud), summary(quiet));
  assert.deepEqual([quiet.status, loud.status], [1, 1]);
  assert.match(loud.stdout, /passes before the failure/, 'the raw output still streams');
  const passing = fixture(t, { 'a.js': PASSING, 'b.js': PLAIN });
  for (const args of [[], ['--verbose']]) {
    const r = run(['--dir', passing, ...args]);
    assert.equal(r.status, 0, r.stdout);
    assert.match(summary(r), /^OK: 2 suites passed \(2 node:test tests\)/, args.join(' '));
  }
});

test('named suites run alone; an unknown name is a usage error with the list of suites', (t) => {
  const dir = fixture(t, { 'a.js': PASSING, 'math.js': FAILING });
  const only = run(['--dir', dir, 'a']);
  assert.equal(only.status, 0, only.stdout);
  assert.doesNotMatch(only.stdout, /math/);
  const unknown = run(['--dir', dir, 'nope']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown suite nope.*a, math/s);
});

// Every file that npm test ran before the runner still runs, and a new file in test/ joins the run without an edit.
test('the repository suites include every earlier npm test step, the case check and any new file', () => {
  const earlier = ['share', 'edition', 'schema-agent', 'agent-format', 'cli-regressions', 'scenario-input', 'editor-session',
    'editor-replay', 'build-contract', 'engine-contract', 'metrics', 'experiments', 'evidence', 'vllm', 'public-case',
    'file-actions', 'compat', 'scale-contract', 'scale-approval', 'smoke', 'replicas', 'model', 'router-standby'];
  const r = run(['--list']);
  assert.equal(r.status, 0, r.stderr);
  const listed = r.stdout.trim().split('\n');
  for (const name of [...earlier, 'cases', 'runner']) assert.ok(listed.includes(name), `${name} runs in npm test`);
  const helpers = ['compat-cli', 'private-node', 'run', 'scale'];
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3));
  assert.deepEqual(listed.slice().sort(), files.filter((f) => !helpers.includes(f)).sort(), 'every other test/*.js file is a suite');
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).scripts.test, 'node test/run.js');
});
