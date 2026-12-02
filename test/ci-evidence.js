'use strict';
// The CI evidence bundle of scripts/ci-evidence.js and the ci.yml job that keeps it. A real bundle is made from this
// checkout as CI makes it (the first public commit and candidate HEAD, the reference configuration
// only), replayed from new folders and then tampered with: every change to its bytes or to a recorded result must make
// the replay fail.
//   node test/ci-evidence.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readWorkflow } = require('./release-rehearsal.js');

const repo = path.join(__dirname, '..'), script = path.join(repo, 'scripts', 'ci-evidence.js');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const evidence = (args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8' });
const walk = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
  const r = rel ? `${rel}/${e.name}` : e.name;
  return e.isDirectory() ? walk(dir, r) : [r];
}).sort();
const sums = (dir) => walk(dir).filter((rel) => rel !== 'SHA256SUMS').map((rel) => `${sha256(fs.readFileSync(path.join(dir, rel)))}  ${rel}\n`).join('');

let passed = 0, failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✔ ${name}`); }
  catch (e) { failed++; console.log(`✖ ${name}\n  ${String(e.message).split('\n').join('\n  ')}`); }
};

const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-ci-evidence-test-'))), bundle = path.join(outer, 'evidence');
process.on('exit', () => fs.rmSync(outer, { recursive: true, force: true }));
// A copy of the bundle, changed by fn, in a new folder.
const tampered = (name, fn) => {
  const dir = path.join(outer, name);
  fs.cpSync(bundle, dir, { recursive: true });
  fn(dir);
  return dir;
};
const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
const baseline = JSON.parse(fs.readFileSync(path.join(repo, 'test', 'scale-baseline.json'), 'utf8'));
const initial = spawnSync('git', ['-C', repo, 'rev-list', '--first-parent', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

test('ci.yml makes, replays and keeps the evidence bundle 30 days on every push and pull request, read-only', () => {
  const ci = readWorkflow('ci.yml'), job = ci.jobs.evidence;
  assert.ok(job, 'ci.yml has an evidence job');
  assert.equal(job.if, undefined, 'it runs for pushes to any branch and for pull requests');
  assert.equal(job.permissions, undefined, 'it keeps the read-only default of the workflow');
  assert.deepEqual(ci.permissions, { contents: 'read' });
  assert.ok(ci.jobs.publish.needs.includes('evidence'), 'publishing waits for the evidence');
  const checkout = job.steps.find((s) => String(s.uses).startsWith('actions/checkout@'));
  assert.deepEqual(checkout.with, { ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false }, 'the whole history, for the base revision');
  const make = job.steps.findIndex((s) => /node scripts\/ci-evidence\.js make /.test(String(s.run)));
  const verify = job.steps.findIndex((s) => /node scripts\/ci-evidence\.js verify /.test(String(s.run)));
  const upload = job.steps.findIndex((s) => String(s.uses).startsWith('actions/upload-artifact@'));
  assert.ok(make >= 0 && make < verify && verify < upload, 'make, then replay, then upload');
  assert.equal(job.steps[make].run, 'node scripts/ci-evidence.js make --only reference --out "$RUNNER_TEMP/evidence"', 'one labelled representative configuration against the base of test/scale-baseline.json');
  assert.match(job.steps[verify].run, /verify "\$RUNNER_TEMP\/evidence"/);
  assert.deepEqual(job.steps[upload].with, { name: 'evidence-${{ github.sha }}', path: '${{ runner.temp }}/evidence', 'if-no-files-found': 'error', 'retention-days': 30 });
});

test('CONTRIBUTING names the CI evidence artifact and how to replay it', () => {
  const text = fs.readFileSync(path.join(repo, 'CONTRIBUTING.md'), 'utf8');
  assert.match(text, /`evidence-<sha>`/);
  assert.match(text, /node scripts\/ci-evidence\.js verify /);
  assert.match(text, /node scripts\/ci-evidence\.js make /);
});

test('the checked-in baseline covers every cold workload and its fixed output', () => {
  assert.equal(baseline.v, 2);
  for (const { id } of require('./scale.js').plan()) assert.match(baseline.expected[id], /^[a-f0-9]{64}$/);
  assert.ok(Array.isArray(baseline.approved));
  const text = fs.readFileSync(path.join(repo, 'CONTRIBUTING.md'), 'utf8');
  assert.match(text, /test\/scale-baseline\.json/);
  assert.match(text, /`approved`/);
});

test('make packs the package, answers the recipe from its install, measures scale against the benchmark base and lists every file in SHA256SUMS', () => {
  const r = evidence(['make', '--only', 'reference', '--out', bundle]);
  assert.equal(r.status, 0, `make: ${r.stderr.slice(-3000)}`);
  const files = walk(bundle), manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'evidence.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  assert.equal(manifest.v, 1);
  assert.equal(manifest.revision, head, 'the exact revision the bundle was made from');
  // The package: npm pack of this checkout under its scoped name.
  assert.deepEqual([manifest.package.name, manifest.package.version], [pkg.name, pkg.version]);
  assert.equal(manifest.package.file, `package/${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`);
  assert.equal(sha256(fs.readFileSync(path.join(bundle, manifest.package.file))), manifest.package.sha256);
  // The recipe: an agent-v1 answer of the installed package and exactly the inputs it names, with their bytes.
  const answer = JSON.parse(fs.readFileSync(path.join(bundle, manifest.recipe.answer), 'utf8'));
  assert.equal(answer.status, 'ok');
  assert.deepEqual(answer.recipe.build.version, pkg.version);
  assert.equal(answer.recipe.build.buildId, require(path.join(repo, 'edition.js')).buildId, 'the answer names the build of this checkout');
  assert.deepEqual(manifest.recipe.inputs, answer.recipe.inputs.map((i) => ({ ref: i.ref, sha256: i.sha256 })));
  assert.deepEqual(files.filter((f) => f.startsWith('recipe/inputs/')), answer.recipe.inputs.map((i) => `recipe/inputs/${i.ref}`).sort(), 'only the allowed inputs');
  for (const i of answer.recipe.inputs) assert.equal(sha256(fs.readFileSync(path.join(bundle, 'recipe', 'inputs', i.ref))), i.sha256, `${i.ref} is the input of the recipe`);
  // The scale measurement: the --out folder of test/scale.js, labelled with the configuration it covers.
  const report = JSON.parse(fs.readFileSync(path.join(bundle, manifest.scale.dir, 'scale-report.json'), 'utf8'));
  assert.equal(manifest.scale.only, 'reference', 'a representative run says which configuration it is');
  assert.equal(manifest.scale.command, report.recipe.command);
  assert.equal(report.revisions.candidate.sha, head);
  assert.equal(report.revisions.base.sha, initial, 'the default comparison uses the first public commit');
  assert.deepEqual(report.drift, [], 'no unapproved drift');
  assert.ok(report.environment.node, 'the report keeps the environment');
  assert.ok(files.includes('scale/SHA256SUMS') && files.some((f) => f.startsWith('scale/inputs/')), 'the scale inputs and their checksums');
  // SHA256SUMS, written last, lists every other file once.
  assert.equal(fs.readFileSync(path.join(bundle, 'SHA256SUMS'), 'utf8'), sums(bundle));
  // No local path of the machine that made it.
  for (const f of files.filter((f) => /\.(json|md)$|SHA256SUMS$/.test(f))) {
    const text = fs.readFileSync(path.join(bundle, f), 'utf8');
    for (const local of [outer, repo, os.tmpdir(), fs.realpathSync(os.tmpdir()), os.homedir()]) assert.ok(!text.includes(local), `${f} names a local path`);
  }
});

test('make refuses a folder that already exists and leaves it as it was', () => {
  const before = sums(bundle), r = evidence(['make', '--base', 'HEAD', '--only', 'reference', '--out', bundle]);
  assert.equal(r.status, 2);
  assert.equal(sums(bundle), before);
});

test('verify installs the packed package in a new folder and replays the recipe from only its inputs', () => {
  const r = evidence(['verify', bundle]);
  assert.equal(r.status, 0, `verify: ${r.stdout}${r.stderr.slice(-3000)}`);
  assert.match(r.stdout, /replayed/);
});

test('verify runs the installed drylay in a folder apart from its install', () => {
  // Every node process the verify starts records its script and working folder; nothing else changes.
  const log = path.join(outer, 'observed.jsonl'), observer = path.join(outer, 'observer.js');
  fs.writeFileSync(observer, `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ script: process.argv[1], cwd: process.cwd() }) + '\\n');\n`);
  const r = spawnSync(process.execPath, [script, 'verify', bundle], { cwd: repo, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--require ${observer}` } });
  assert.equal(r.status, 0, `verify: ${r.stdout}${r.stderr.slice(-3000)}`);
  const runs = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((p) => /[\\/]node_modules[\\/]/.test(p.script) && path.basename(p.script) === 'cli.js');
  assert.equal(runs.length, 1, `one replay by the installed drylay: ${JSON.stringify(runs)}`);
  const [{ script: cli, cwd }] = runs, install = cli.slice(0, cli.search(/[\\/]node_modules[\\/]/));
  const within = (a, b) => a === b || a.startsWith(b + path.sep);
  assert.ok(!within(cwd, install) && !within(install, cwd), `the replay folder ${cwd} and the install ${install} are disjoint`);
});

const refuses = (dir, reason) => {
  const r = evidence(['verify', dir]);
  assert.equal(r.status, 1, `verify should fail: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, reason);
};

test('verify fails on a missing checksum list, a changed or an unlisted file', () => {
  refuses(tampered('no-sums', (d) => fs.rmSync(path.join(d, 'SHA256SUMS'))), /SHA256SUMS/);
  refuses(tampered('changed', (d) => fs.appendFileSync(path.join(d, 'recipe', 'inputs', 'gateway.json'), ' ')), /checksum.*recipe\/inputs\/gateway\.json/);
  refuses(tampered('extra', (d) => fs.writeFileSync(path.join(d, 'recipe', 'inputs', 'other.json'), '{}')), /not listed.*recipe\/inputs\/other\.json/);
});

test('verify fails when a recorded result differs from the replay, even with consistent checksums', () => {
  refuses(tampered('result', (d) => {
    const file = path.join(d, 'recipe', 'answer.json'), answer = JSON.parse(fs.readFileSync(file, 'utf8'));
    answer.result.metrics.arr.mean += 1;
    fs.writeFileSync(file, JSON.stringify(answer, null, 1) + '\n');
    fs.writeFileSync(path.join(d, 'SHA256SUMS'), sums(d));
  }), /replay differs/);
});

test('verify fails when the package is not the recorded archive, even with consistent checksums', () => {
  refuses(tampered('package', (d) => {
    const file = path.join(d, 'evidence.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.package.sha256 = '0'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(manifest, null, 1) + '\n');
    fs.writeFileSync(path.join(d, 'SHA256SUMS'), sums(d));
  }), /package/);
});

console.log(failed ? `FAILED: ${failed} of ${failed + passed} CI evidence checks.` : `OK: ${passed} CI evidence checks.`);
process.exitCode = failed ? 1 : 0;
