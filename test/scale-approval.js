'use strict';
// A deliberate change of the simulated numbers against the benchmark base of the scale gate. In a new repository that
// holds a copy of this checkout, three commits follow the current one: a model change without approval, its exact
// results approved in test/scale-baseline.json, then one more model change. The first and the last fail the gate, the
// approved one passes it in the CI evidence bundle and replays. Nothing of this checkout is changed.
//   node test/scale-approval.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

let passed = 0, failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✔ ${name}`); }
  catch (e) { failed++; console.log(`✖ ${name}\n  ${String(e.message).split('\n').join('\n  ')}`); }
};

const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-approval-'))), work = path.join(outer, 'repo');
process.on('exit', () => fs.rmSync(outer, { recursive: true, force: true }));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (...args) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8' }).trim();
// Every file of this checkout that Git tracks or would track, as it is now.
for (const rel of execFileSync('git', ['-C', repo, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
  if (!fs.existsSync(path.join(repo, rel))) continue;
  fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
  fs.copyFileSync(path.join(repo, rel), path.join(work, rel));
}
git('init', '-q');
const commit = (message, edit) => {
  if (edit) edit();
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '--no-verify', '--no-gpg-sign', '-m', message);
  return git('rev-parse', 'HEAD');
};
const change = (rel, from, to) => () => {
  const file = path.join(work, rel), text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), `${rel} holds ${from}`);
  fs.writeFileSync(file, text.replace(from, to));
};
const node = (args) => spawnSync(process.execPath, args, { cwd: work, encoding: 'utf8' });
const scale = (base, candidate, out) => node(['test/scale.js', '--base', base, '--candidate', candidate, '--only', 'reference', '--out', out]);
const make = (base, out) => node(['scripts/ci-evidence.js', 'make', '--base', base, '--only', 'reference', '--out', out]);
const reportOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'scale-report.json'), 'utf8'));
const REASON = 'decode slows down more with each neighbour in the batch';

const base = commit('the current model');
const drifted = commit('model: decode slows down more with each neighbour in the batch', change('nodes/llm/serve.js', 'p.batchPenalty / 100', 'p.batchPenalty / 80'));
let drift = [];

test('a model change without approval fails the scale gate and names the exact results to approve', () => {
  const out = path.join(outer, 'drift'), r = scale(base, drifted, out);
  assert.equal(r.status, 1, `scale: ${r.stderr.slice(-2000)}`);
  const report = reportOf(out), row = report.cold.find((c) => c.id === 'reference');
  assert.equal(row.verdict.outcome, 'differs');
  assert.deepEqual([report.revisions.base.sha, report.revisions.candidate.sha], [base, drifted], 'the exact compared commits');
  drift = report.drift || [];
  assert.ok(Array.isArray(report.drift) && drift.some((d) => d.id === 'reference'), `the report lists the differing results: ${JSON.stringify(drift)}`);
  for (const d of drift) assert.deepEqual(Object.keys(d).sort(), ['base', 'candidate', 'id']);
  assert.deepEqual(drift.find((d) => d.id === 'reference'), { id: 'reference', base: row.base.sha256[0], candidate: row.candidate.sha256[0] });
  assert.match(r.stdout, /test\/scale-baseline\.json/, 'the readable report says where an approval goes');
});

test('a changed model compared to itself still fails the recorded output contract', () => {
  const out = path.join(outer, 'same-revision');
  const r = scale(drifted, drifted, out);
  assert.equal(r.status, 1, 'identical revisions do not mask incorrect numbers');
  assert.deepEqual(reportOf(out).drift, drift);
});

const approved = commit('approve the decode slowdown in the scale baseline', () => {
  const file = path.join(work, 'test', 'scale-baseline.json'), b = JSON.parse(fs.readFileSync(file, 'utf8'));
  b.approved.push(...drift.map((d) => ({ ...d, reason: REASON })));
  fs.writeFileSync(file, JSON.stringify(b, null, 1) + '\n');
});

test('the approved results pass the CI evidence gate, which keeps the approval in its report and replays', () => {
  const out = path.join(outer, 'approved'), r = make(base, out);
  assert.equal(r.status, 0, `make: ${r.stderr.slice(-3000)}`);
  const report = reportOf(path.join(out, 'scale')), row = report.cold.find((c) => c.id === 'reference');
  assert.deepEqual([report.revisions.base.sha, report.revisions.candidate.sha], [base, approved]);
  assert.equal(row.verdict.outcome, 'approved');
  assert.equal(row.verdict.approval, REASON);
  assert.deepEqual(report.drift, [], 'nothing left unapproved');
  assert.deepEqual(report.baseline, { file: 'test/scale-baseline.json', sha256: sha256(execFileSync('git', ['show', `${approved}:test/scale-baseline.json`], { cwd: work })) });
  const v = node(['scripts/ci-evidence.js', 'verify', out]);
  assert.equal(v.status, 0, `verify: ${v.stdout}${v.stderr.slice(-3000)}`);
});

const further = commit('model: prefill shares the node with decode', change('nodes/llm/serve.js', 'const preCap = p.prefillTps / slow', 'const preCap = 0.9 * p.prefillTps / slow'));

test('one more model change on top of the approved one fails the gate again', () => {
  const out = path.join(outer, 'further'), r = make(base, out);
  assert.equal(r.status, 1, `make should fail: ${r.stderr.slice(-3000)}`);
  assert.match(r.stderr, /reference: differs/);
  assert.ok(!fs.existsSync(out), 'no bundle is kept');
  const s = scale(approved, further, path.join(outer, 'further-scale'));
  assert.equal(s.status, 1, 'the change differs from the approved model too');
});

console.log(failed ? `FAILED: ${failed} of ${failed + passed} scale approval checks.` : `OK: ${passed} scale approval checks.`);
process.exitCode = failed ? 1 : 0;
