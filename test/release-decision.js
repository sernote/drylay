'use strict';
// Release decision and workflow trust conditions. Runs in memory: no Actions, no network.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const { decide } = require('../scripts/release-decision.js');
const { parseYAML } = require('./release-rehearsal.js');

const sha = (c) => c.repeat(40);
const hash = (c) => c.repeat(64);
const A = sha('a'), B = sha('b'), C = sha('c');

// One publish slot. A run reads the current remote main only when it leaves the queue.
function deliver(site, remote, run) {
  const result = decide({ mode: run.mode || 'main', verifiedSha: run.sha, remoteMainSha: remote.main,
    expectedSha256: run.expected, artifactSha256: run.artifact, record: run.record });
  if (result.publish) site.push(run.sha);
  return result;
}
const run = (s, h) => ({ sha: s, expected: h, artifact: h });

test('the current main publishes and an older verified revision is skipped without failing', () => {
  assert.deepEqual(decide({ mode: 'main', verifiedSha: B, remoteMainSha: B, expectedSha256: hash('1'), artifactSha256: hash('1') }), { publish: true, reason: 'current' });
  assert.deepEqual(decide({ mode: 'main', verifiedSha: A, remoteMainSha: B, expectedSha256: hash('1'), artifactSha256: hash('1') }), { publish: false, reason: 'stale' });
});

test('B newer than A: B decides first, a late A is skipped', () => {
  const site = [], remote = { main: B };
  assert.equal(deliver(site, remote, run(B, hash('b'))).reason, 'current');
  assert.equal(deliver(site, remote, run(A, hash('a'))).reason, 'stale');
  assert.deepEqual(site, [B]);
});

test('C holds the slot while B and A wait: either dequeue order publishes B and skips A', () => {
  for (const order of [[A, B], [B, A]]) {
    const site = [], remote = { main: C };
    assert.equal(deliver(site, remote, run(C, hash('c'))).reason, 'current');
    remote.main = A; remote.main = B;            // A, then B land on main while C deploys
    const reasons = Object.fromEntries(order.map((s) => [s, deliver(site, remote, run(s, hash(s[0]))).reason]));
    assert.deepEqual(reasons, { [A]: 'stale', [B]: 'current' });
    assert.deepEqual(site, [C, B]);
  }
});

test('an artifact whose bytes differ from the verified hash fails instead of publishing', () => {
  const site = [];
  assert.deepEqual(deliver(site, { main: B }, { sha: B, expected: hash('b'), artifact: hash('e') }), { publish: false, reason: 'artifact-mismatch' });
  assert.deepEqual(deliver(site, { main: B }, { sha: A, expected: hash('a'), artifact: hash('e') }), { publish: false, reason: 'artifact-mismatch' });
  assert.deepEqual(site, []);
});

// What scripts/release-record.js hands over after checking the record, its run and its post-deployment check.
const verified = (s, h, runId = '101') => ({ verified: true, sha: s, sha256: h, runId });

test('a pending manual rollback with a matching record bypasses only the main filter', () => {
  const record = verified(A, hash('a')), site = [];
  assert.deepEqual(deliver(site, { main: B }, { mode: 'rollback', sha: A, expected: hash('a'), artifact: hash('a'), record }), { publish: true, reason: 'rollback' });
  assert.deepEqual(deliver(site, { main: B }, { mode: 'rollback', sha: A, expected: hash('d'), artifact: hash('d'), record }), { publish: false, reason: 'record-mismatch' });
  assert.deepEqual(deliver(site, { main: B }, { mode: 'rollback', sha: C, expected: hash('a'), artifact: hash('a'), record }), { publish: false, reason: 'record-mismatch' });
  assert.deepEqual(deliver(site, { main: B }, { mode: 'rollback', sha: A, expected: hash('a'), artifact: hash('d'), record }), { publish: false, reason: 'artifact-mismatch' });
  assert.deepEqual(deliver(site, { main: B }, { mode: 'rollback', sha: A, expected: hash('a'), artifact: hash('a') }), { publish: false, reason: 'untrusted-record' });
  assert.deepEqual(site, [A]);
});

test('a correctly hashed record that was not verified after a deployment cannot roll back', () => {
  const at = (record) => decide({ mode: 'rollback', verifiedSha: A, remoteMainSha: B, expectedSha256: hash('a'), artifactSha256: hash('a'), record });
  for (const record of [{ sha: A, sha256: hash('a') }, { ...verified(A, hash('a')), verified: 'yes' }, { ...verified(A, hash('a')), runId: '' }, { ...verified(A, hash('a')), runId: 'latest' }, null]) {
    assert.deepEqual(at(record), { publish: false, reason: 'untrusted-record' }, JSON.stringify(record));
  }
  assert.deepEqual(at(verified(A, hash('a'))), { publish: true, reason: 'rollback' });
});

test('malformed inputs are rejected rather than treated as a decision', () => {
  const ok = { mode: 'main', verifiedSha: A, remoteMainSha: A, expectedSha256: hash('1'), artifactSha256: hash('1') };
  for (const bad of [{ mode: 'deploy' }, { remoteMainSha: '' }, { verifiedSha: 'main' }, { expectedSha256: undefined }, { artifactSha256: 'abc' }]) {
    assert.throws(() => decide({ ...ok, ...bad }), TypeError, JSON.stringify(bad));
  }
});

test('the command line hashes the artifact, reports the decision and fails only on a hash mismatch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-release-'));
  try {
    const file = path.join(dir, 'index.html'), out = path.join(dir, 'output');
    fs.writeFileSync(file, '<!doctype html>\n');
    const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const cli = (remote, expected) => {
      fs.writeFileSync(out, '');
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'release-decision.js'), '--mode', 'main', '--verified-sha', A,
        '--remote-main-sha', remote, '--expected-sha256', expected, '--artifact', file], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
      return { status: r.status, stdout: r.stdout, output: fs.readFileSync(out, 'utf8') };
    };
    assert.deepEqual(cli(A, digest), { status: 0, stdout: `{"publish":true,"reason":"current","sha256":"${digest}"}\n`, output: 'publish=true\n' });
    assert.deepEqual(cli(B, digest), { status: 0, stdout: `{"publish":false,"reason":"stale","sha256":"${digest}"}\n`, output: 'publish=false\n' });
    assert.equal(cli(A, hash('0')).status, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- workflow trust conditions ---------- */
const workflow = (name) => { const f = path.join(__dirname, '..', '.github', 'workflows', name); return { text: fs.readFileSync(f, 'utf8'), doc: parseYAML(fs.readFileSync(f, 'utf8'), name) }; };
const ci = workflow('ci.yml'), pages = workflow('pages.yml');
const keysDeep = (o, key, at = '') => (o && typeof o === 'object' ? Object.entries(o).flatMap(([k, v]) => [...(k === key ? [at + k] : []), ...keysDeep(v, key, at + k + '.')]) : []);

test('the YAML reader handles the shapes used by the workflows', () => {
  assert.deepEqual(parseYAML('a: 1\nb:\n  - x\n  - k: v\n    w: [1, 2]\nc: |\n  line\n# note\nd: "q" # c\n', 't'), { a: 1, b: ['x', { k: 'v', w: [1, 2] }], c: '  line', d: 'q' });
  assert.throws(() => parseYAML('a: 1\n  b: 2\n', 't'), /unexpected indentation/);
});

test('pages.yml runs only when called by ci.yml', () => {
  assert.deepEqual(Object.keys(pages.doc.on), ['workflow_call']);
});

test('the publish job holds the only Pages concurrency group and queues instead of cancelling', () => {
  const groups = [...keysDeep(ci.doc, 'concurrency').map((k) => 'ci.yml:' + k), ...keysDeep(pages.doc, 'concurrency').map((k) => 'pages.yml:' + k)];
  assert.deepEqual(groups, ['ci.yml:jobs.publish.concurrency']);
  const p = ci.doc.jobs.publish;
  assert.equal(p.uses, './.github/workflows/pages.yml');
  assert.equal(p.concurrency.queue, 'max');
  assert.equal(p.concurrency['cancel-in-progress'], false);
  assert.ok(typeof p.concurrency.group === 'string' && p.concurrency.group, 'a fixed group name');
});

test('only publish can write, each called job gets only its own write, and checks are read-only', () => {
  assert.deepEqual(ci.doc.permissions, { contents: 'read' });
  const writes = [];
  for (const [name, wf] of [['ci.yml', ci], ['pages.yml', pages]]) {
    for (const line of wf.text.split('\n')) if (/^\s*[\w-]+:\s*write\s*$/.test(line)) writes.push(`${name}: ${line.trim()}`);
  }
  assert.deepEqual(writes.sort(), ['ci.yml: deployments: write', 'ci.yml: id-token: write', 'ci.yml: pages: write',
    'pages.yml: deployments: write', 'pages.yml: id-token: write', 'pages.yml: pages: write'].sort());
  assert.deepEqual(ci.doc.jobs.publish.permissions, { contents: 'read', actions: 'read', deployments: 'write', pages: 'write', 'id-token': 'write' });
  for (const [name, job] of Object.entries(ci.doc.jobs)) if (name !== 'publish') assert.ok(!job.permissions, `${name} keeps the read-only default`);
  assert.equal(pages.doc.permissions, undefined);
  // Within the call: Pages for the deployment, the release record for the job that writes it after the check, nothing for the check.
  assert.deepEqual(pages.doc.jobs.deploy.permissions, { contents: 'read', actions: 'read', deployments: 'read', pages: 'write', 'id-token': 'write' });
  assert.deepEqual(pages.doc.jobs.postcheck.permissions, { contents: 'read' });
  assert.deepEqual(pages.doc.jobs.record.permissions, { contents: 'read', deployments: 'write' });
  assert.deepEqual(Object.keys(pages.doc.jobs), ['deploy', 'postcheck', 'record']);
});

test('publish waits for every check and runs only for the trusted main branch', () => {
  const p = ci.doc.jobs.publish, checks = Object.keys(ci.doc.jobs).filter((j) => j !== 'publish');
  assert.deepEqual([...p.needs].sort(), checks.sort());
  assert.match(p.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(p.if, /github\.event_name != 'pull_request'/);
  assert.doesNotMatch(p.if, /always\(\)/, 'a cancelled run never publishes');
  assert.deepEqual(Object.keys(ci.doc.on).sort(), ['pull_request', 'push', 'workflow_dispatch']);
});

test('the browser job runs on a runner image the pinned browser kit supports', () => {
  // ubuntu-latest moved to 26.04, where playwright-core 1.60.0 refuses to install chromium; pin together, upgrade together.
  const kit = JSON.parse(fs.readFileSync(path.join(__dirname, 'qa', 'package.json'), 'utf8'));
  assert.equal(kit.devDependencies['playwright-core'], '1.60.0');
  assert.equal(ci.doc.jobs.browser['runs-on'], 'ubuntu-24.04');
});

test('a stale revision is filtered before it joins the deploy queue, and every job checks out one SHA', () => {
  const p = ci.doc.jobs.publish, pre = /needs\.(\w+)\.outputs\.(\w+) == 'true'/.exec(p.if);
  assert.ok(pre, 'publish requires a positive pre-queue decision');
  const job = ci.doc.jobs[pre[1]], [, outStep, outKey] = /^\$\{\{ steps\.(\w+)\.outputs\.(\w+) \}\}$/.exec(job.outputs[pre[2]]) || [];
  const step = job.steps.find((s) => s.id === outStep);
  assert.ok(step && outKey === 'publish' && /node scripts\/release-decision\.js --mode main/.test(step.run), 'the pre-queue filter uses the same decision');
  // Tools come from the checked revision. Only the deployment, for the showreel file, and the post-deployment check also
  // check out the published revision, each into its own folder; the deployment runs nothing from it.
  const checkouts = [ci, pages].flatMap((wf) => Object.values(wf.doc.jobs).flatMap((j) => (j.steps || []).filter((s) => String(s.uses).startsWith('actions/checkout@'))));
  assert.ok(checkouts.length >= 6);
  const published = checkouts.filter((s) => s.with && s.with.ref !== '${{ github.sha }}');
  assert.deepEqual(published, ['deploy', 'postcheck'].flatMap((n) => pages.doc.jobs[n].steps.filter((s) => s.with && s.with.ref === '${{ inputs.sha }}')));
  assert.deepEqual(published.map((s) => s.with), [0, 1].map(() => ({ ref: '${{ inputs.sha }}', path: 'target', 'persist-credentials': false })));
  assert.deepEqual(pages.doc.jobs.deploy.steps.flatMap((s) => String(s.run || '').match(/\btarget\/\S*/g) || []), ['target/docs/showreel.mp4', 'target/docs/showreel.mp4']);
  for (const s of checkouts) assert.equal(s.with['persist-credentials'], false);
});

test('Pages deploys the verified artifact after a decision under the publish lock', () => {
  const jobs = Object.entries(pages.doc.jobs), deploy = jobs.find(([, j]) => (j.steps || []).some((s) => String(s.uses).startsWith('actions/deploy-pages@')));
  assert.ok(deploy, 'a job deploys Pages');
  const steps = deploy[1].steps, at = (re) => steps.findIndex((s) => re.test(String(s.uses || '') + '\n' + String(s.run || '')));
  const decision = at(/scripts\/release-decision\.js/), download = at(/actions\/download-artifact@/), upload = at(/actions\/upload-pages-artifact@/), deployAt = at(/actions\/deploy-pages@/);
  assert.ok(download >= 0 && download < decision && decision < upload && upload < deployAt, 'download → decide → upload → deploy');
  for (const s of steps.slice(decision + 1)) assert.match(String(s.if), /steps\.decision\.outputs\.publish == 'true'/, `${s.uses || s.name} runs only after a positive decision`);
  assert.equal(steps[decision].id, 'decision');
  assert.ok(!steps.some((s) => /npm (ci|install|test)|node build\.js|npm run build/.test(String(s.run || ''))), 'Pages does not rebuild or retest');
  // The post-deployment check is a job of this called workflow and therefore runs under the same lock.
  assert.ok(pages.doc.jobs.postcheck, 'pages.yml checks the published address');
  for (const [name, job] of jobs) if (name !== deploy[0]) assert.ok([].concat(job.needs || []).includes(deploy[0]), `${name} runs after the deployment`);
});

test('the post-deployment check reads the address Pages reports and installs its own browser', () => {
  const deploy = pages.doc.jobs.deploy, check = pages.doc.jobs.postcheck, record = pages.doc.jobs.record;
  assert.equal(deploy.outputs.page_url, '${{ steps.deployment.outputs.page_url }}');
  assert.equal(deploy.outputs.published, '${{ steps.decision.outputs.publish }}');
  assert.equal(check.needs, 'deploy');
  // Every job of the call names its status: a red check of the caller (a rollback on a red tip) must not skip it through an
  // implicit success(), while a failure, skip or cancellation inside the call still stops what follows.
  assert.equal(deploy.if, '${{ !cancelled() }}');
  assert.equal(check.if, "${{ !cancelled() && needs.deploy.result == 'success' && needs.deploy.outputs.published == 'true' }}");
  assert.equal(check['runs-on'], ci.doc.jobs.browser['runs-on'], 'the same runner image as the browser job');
  const run = check.steps.filter((s) => s.run).map((s) => s.run.trim());
  // Packages and the browser are not inherited between jobs: the check installs the published revision's pinned kit itself.
  assert.deepEqual(run[0].split('\n').map((l) => l.trim()), ['npm ci --prefix target/test/qa', 'npm exec --prefix target/test/qa -- playwright-core install --with-deps chromium']);
  const bytes = check.steps.find((s) => /release-check\.js/.test(String(s.run))), browser = check.steps.find((s) => /browser\.mjs/.test(String(s.run)));
  assert.equal(bytes.run.trim(), 'node scripts/release-check.js --url "$PAGE_URL" --sha256 "$EXPECTED"');
  assert.deepEqual(bytes.env, { PAGE_URL: '${{ needs.deploy.outputs.page_url }}', EXPECTED: '${{ inputs.sha256 }}' });
  // Chromium opens the address whose bytes were checked: the reported one, or where a hosting redirect led.
  assert.equal(browser.run.trim(), 'node target/test/browser.mjs --suite release --url "$PAGE_URL"');
  assert.deepEqual(browser.env, { PAGE_URL: `\${{ steps.${bytes.id}.outputs.url }}` });
  assert.ok(check.steps.indexOf(bytes) < check.steps.indexOf(browser));
  // The record is written only after both checks of the same call passed.
  assert.deepEqual(record.needs, ['deploy', 'postcheck']);
  assert.equal(record.if, "${{ !cancelled() && needs.deploy.result == 'success' && needs.postcheck.result == 'success' && needs.deploy.outputs.published == 'true' }}",
    'a failed or skipped check skips the record');
  for (const [name, job] of Object.entries(pages.doc.jobs)) {
    assert.match(String(job.if), /^\$\{\{ !cancelled\(\)( && |\s*\}\}$)/, `${name} states its status function`);
    assert.doesNotMatch(String(job.if), /always\(\)|success\(\)|failure\(\)/, `${name} has no other status function`);
    for (const n of [].concat(job.needs || [])) assert.ok(String(job.if).includes(`needs.${n}.result == 'success'`), `${name} runs only after ${n} succeeded`);
  }
  assert.match(record.steps.find((s) => /release-record\.js write/.test(String(s.run))).run, /--page-url "\$PAGE_URL"/);
});

test('ci.yml keeps 30 days of site artifacts with their manifest and offers a manual rollback only to main', () => {
  const upload = ci.doc.jobs.browser.steps.find((s) => String(s.uses).startsWith('actions/upload-artifact@'));
  assert.deepEqual(upload.with, { name: 'site-${{ github.sha }}', path: 'release', 'if-no-files-found': 'error', 'retention-days': 30 });
  const inputs = ci.doc.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ['rollback_sha', 'rollback_sha256', 'rollback_run_id']);
  for (const i of Object.values(inputs)) assert.equal(i.required, false);
});

test('publish runs for a green current main and for a complete manual rollback even on a red tip, never for a pull request, a cancelled run or an incomplete request', async () => {
  const { jobCondition, substitute, runJob } = require('./release-rehearsal.js'), p = ci.doc.jobs.publish;
  // The publish call a run would make, or null. Jobs other than the checks run as written; the checks get the given results.
  const at = async (github, inputs = {}, { current = 'true', test: t = 'success', browser = 'success', evidence = 'success', cancelled = false } = {}) => {
    const gh = { sha: A, ref: 'refs/heads/main', run_id: 1, run_attempt: 1, repository: 'acme/drylay', ...github }, needs = {};
    for (const n of [].concat(p.needs)) {
      if (n === 'test') needs[n] = { result: t, outputs: {} };
      else if (n === 'browser') needs[n] = { result: browser, outputs: browser === 'success' ? { sha256: hash('1'), current } : {} };
      else if (n === 'evidence') needs[n] = { result: evidence, outputs: {} };
      else { const j = await runJob(ci.doc.jobs[n], { ctx: { github: gh, inputs, needs: {} }, api: { url: 'http://127.0.0.1:9' } }); needs[n] = { result: j.result, outputs: j.outputs }; }
    }
    const ctx = { github: gh, inputs, needs, cancelled };
    return jobCondition(p.if, ctx) ? Object.fromEntries(Object.entries(p.with).map(([k, v]) => [k, substitute(v, ctx)])) : null;
  };
  const none = { rollback_sha: '', rollback_sha256: '', rollback_run_id: '' }, back = { rollback_sha: B, rollback_sha256: hash('b'), rollback_run_id: '42' };
  const dispatch = { event_name: 'workflow_dispatch' }, push = { event_name: 'push' }, tip = { mode: 'main', sha: A, sha256: hash('1'), run_id: '' };
  const rollback = { mode: 'rollback', sha: B, sha256: hash('b'), run_id: '42' };
  assert.deepEqual(await at(push), tip);
  assert.deepEqual(await at(dispatch, none), tip, 'a manual run without inputs checks and publishes the tip');
  assert.deepEqual(await at(dispatch, back, { current: 'false' }), rollback);
  // An ordinary failure, a skipped check or a cancelled run never publishes the tip.
  for (const [label, o] of [['red tests', { test: 'failure' }], ['red browser', { browser: 'failure' }], ['skipped browser', { browser: 'skipped' }],
    ['red evidence', { evidence: 'failure' }], ['skipped evidence', { evidence: 'skipped' }], ['cancelled evidence', { evidence: 'cancelled' }],
    ['cancelled run', { test: 'cancelled', cancelled: true }], ['stale', { current: 'false' }]]) {
    assert.equal(await at(push, {}, o), null, `push: ${label}`);
    assert.equal(await at(dispatch, none, o), null, `manual run of the tip: ${label}`);
  }
  // Recovery waits for the checks of the tip to finish, not to pass: the record, its bytes and the post-deployment check decide inside pages.yml.
  assert.deepEqual(await at(dispatch, back, { test: 'failure' }), rollback, 'a red test of the tip does not block a rollback');
  assert.deepEqual(await at(dispatch, back, { browser: 'failure' }), rollback, 'a red browser check of the tip does not block a rollback');
  assert.deepEqual(await at(dispatch, back, { evidence: 'failure' }), rollback, 'a red evidence bundle of the tip does not block a rollback');
  assert.equal(await at(dispatch, back, { evidence: 'failure', cancelled: true }), null, 'a cancelled rollback with red evidence publishes nothing');
  for (const partial of [{ ...back, rollback_sha256: '' }, { ...back, rollback_run_id: '' }, { ...back, rollback_sha: '' }]) {
    assert.equal(await at(dispatch, partial, { evidence: 'failure' }), null, `incomplete with red evidence ${JSON.stringify(partial)}`);
  }
  assert.equal(await at({ event_name: 'pull_request', ref: 'refs/pull/1/merge' }, back, { evidence: 'failure' }), null, 'a pull request with red evidence never publishes');
  assert.equal(await at(dispatch, back, { test: 'cancelled', cancelled: true }), null, 'a cancelled rollback publishes nothing');
  // An incomplete rollback request is neither a rollback nor a publication of the tip.
  for (const partial of [{ ...back, rollback_sha256: '' }, { ...back, rollback_run_id: '' }, { ...back, rollback_sha: '' }, { ...none, rollback_sha: B }]) {
    for (const o of [{}, { test: 'failure' }]) assert.equal(await at(dispatch, partial, o), null, `incomplete ${JSON.stringify(partial)} ${JSON.stringify(o)}`);
  }
  assert.equal(await at({ ...dispatch, ref: 'refs/heads/topic' }, back), null, 'a rollback from another branch never publishes');
  assert.equal(await at({ ...dispatch, ref: 'refs/heads/topic' }, back, { test: 'failure' }), null, 'nor with a red tip');
  assert.equal(await at({ event_name: 'pull_request', ref: 'refs/pull/1/merge' }, back), null, 'a pull request never publishes');
  assert.equal(await at({ event_name: 'pull_request', ref: 'refs/pull/1/merge' }, back, { test: 'failure' }), null, 'nor with red checks');
  assert.equal(await at(push, back, { current: 'false' }), null, 'rollback inputs count only for a manual run');
});

/* ---------- executable workflow steps ---------- */
// Run the exact shell text of a workflow step the way Actions does when no shell is set (bash -e, no pipefail), with tools replaced by shims.
const stepScript = (step) => { const ls = step.run.split('\n'), ind = Math.min(...ls.filter((l) => l.trim()).map((l) => l.search(/\S/))); return ls.map((l) => l.slice(ind)).join('\n') + '\n'; };
function stepProcess(step, shims) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-shim-'));
  for (const [name, body] of Object.entries(shims)) { fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body + '\n'); fs.chmodSync(path.join(bin, name), 0o755); }
  return { bin, args: ['--noprofile', '--norc', '-e', '-c', stepScript(step)], env: (env) => ({ PATH: `${bin}:${process.env.PATH}`, HOME: os.tmpdir(), ...env }) };
}
function runStep(step, { cwd, env, shims }) {
  const p = stepProcess(step, shims);
  try { return spawnSync('bash', p.args, { cwd, encoding: 'utf8', env: p.env(env) }); } finally { fs.rmSync(p.bin, { recursive: true, force: true }); }
}
// The same, without blocking this process, so the test can also serve the step's HTTP requests.
async function runStepAsync(step, { cwd, env, shims }) {
  const p = stepProcess(step, shims);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('bash', p.args, { cwd, env: p.env(env), stdio: ['ignore', 'pipe', 'pipe'] }), res = { stdout: '', stderr: '' };
      child.stdout.on('data', (d) => { res.stdout += d; }); child.stderr.on('data', (d) => { res.stderr += d; });
      child.on('error', reject).on('close', (status) => resolve({ ...res, status }));
    });
  } finally { fs.rmSync(p.bin, { recursive: true, force: true }); }
}

test('a pull request compares its real base and head, which differ from the merge commit, and never falls back', () => {
  const step = ci.doc.jobs.test.steps.find((s) => /test\/compat-cli\.js/.test(String(s.run)));
  assert.deepEqual(step.env, { EVENT_NAME: '${{ github.event_name }}', PR_BASE: '${{ github.event.pull_request.base.sha }}', PR_HEAD: '${{ github.event.pull_request.head.sha }}', PUSH_BEFORE: '${{ github.event.before }}' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-pr-')), log = path.join(dir, 'calls');
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).stdout.trim();
  try {
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'root'); const root = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'topic'); git('commit', '-q', '--allow-empty', '-m', 'head'); const head = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main'); git('commit', '-q', '--allow-empty', '-m', 'base'); const base = git('rev-parse', 'HEAD');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'topic'); const merge = git('rev-parse', 'HEAD');
    assert.equal(new Set([base, head, merge]).size, 3);
    const calls = (env) => {
      fs.writeFileSync(log, '');
      const r = runStep(step, { cwd: dir, env, shims: { node: `echo "$*" >> "${log}"` } });
      return { status: r.status, calls: fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
    };
    const compare = (b, c) => [`test/compat-cli.js --base ${root} --candidate ${c} --against snapshot`, `test/compat-cli.js --base ${b} --candidate ${c} --against pr-base`];
    assert.deepEqual(calls({ EVENT_NAME: 'pull_request', PR_BASE: base, PR_HEAD: head, PUSH_BEFORE: '' }), { status: 0, calls: compare(base, head) });
    for (const bad of [{ PR_HEAD: 'f'.repeat(40) }, { PR_BASE: '' }, { PR_HEAD: '' }]) {
      assert.deepEqual(calls({ EVENT_NAME: 'pull_request', PR_BASE: base, PR_HEAD: head, PUSH_BEFORE: '', ...bad }), { status: 1, calls: [] }, JSON.stringify(bad));
    }
    assert.deepEqual(calls({ EVENT_NAME: 'push', PR_BASE: '', PR_HEAD: '', PUSH_BEFORE: head }), { status: 0, calls: compare(head, merge) });
    assert.deepEqual(calls({ EVENT_NAME: 'push', PR_BASE: '', PR_HEAD: '', PUSH_BEFORE: '0'.repeat(40) }), { status: 0, calls: compare(base, merge) });
    assert.deepEqual(calls({ EVENT_NAME: 'workflow_dispatch', PR_BASE: '', PR_HEAD: '', PUSH_BEFORE: '' }), { status: 0, calls: compare(base, merge) });
    git('checkout', '-q', '--detach', root);
    assert.deepEqual(calls({ EVENT_NAME: 'push', PR_BASE: '', PR_HEAD: '', PUSH_BEFORE: '0'.repeat(40) }),
      { status: 0, calls: [`test/compat-cli.js --base ${root} --candidate ${root} --against snapshot`] }, 'first push runs the snapshot contract');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('both freshness checks read the full main ref from the job API with an authenticated read and fail closed', async () => {
  const fresh = ci.doc.jobs.browser.steps.find((s) => s.id === 'fresh'), decision = pages.doc.jobs.deploy.steps.find((s) => s.id === 'decision');
  // The token reaches only these steps, and all run only for the trusted main branch: pages.yml runs only from publish.
  const restore = pages.doc.jobs.deploy.steps.find((s) => s.id === 'restore'), write = pages.doc.jobs.record.steps.find((s) => /release-record\.js write/.test(String(s.run)));
  const withToken = [ci, pages].flatMap((wf) => Object.values(wf.doc.jobs).flatMap((j) => (j.steps || []).filter((s) => s.env && 'GH_TOKEN' in s.env)));
  assert.deepEqual(withToken, [fresh, restore, decision, write]);
  assert.ok(!/github\.token|secrets\./.test(ci.text.replace(/GH_TOKEN: \$\{\{ github\.token \}\}/g, '') + pages.text.replace(/GH_TOKEN: \$\{\{ github\.token \}\}/g, '')), 'no other token use');
  assert.match(fresh.if, /github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'/);
  // A stand-in for the REST API at GITHUB_API_URL: like a private repository, it answers only with the job token.
  let reply, requests;
  const api = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, accept: req.headers.accept });
    const r = req.headers.authorization === 'Bearer token-x' ? reply : { status: 401, body: { message: 'Requires authentication' } };
    res.writeHead(r.status, { 'content-type': 'application/json' }).end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-fresh-')), log = path.join(dir, 'gh-calls'), out = path.join(dir, 'output');
  try {
    fs.mkdirSync(path.join(dir, 'release')); fs.writeFileSync(path.join(dir, 'release', 'index.html'), '<!doctype html>\n');
    fs.symlinkSync(path.join(__dirname, '..', 'scripts'), path.join(dir, 'scripts'));
    const digest = require('node:crypto').createHash('sha256').update('<!doctype html>\n').digest('hex');
    const ref = (s, extra) => ({ status: 200, body: { ref: 'refs/heads/main', object: { sha: s, type: 'commit' }, ...extra } });
    // github.com serves the API at https://api.github.com, GitHub Enterprise Server at https://<host>/api/v3.
    for (const prefix of ['', '/api/v3']) for (const [label, step] of [['ci.yml fresh', fresh], ['pages.yml decision', decision]]) {
      const at = `${label} at "${prefix || '/'}"`;
      assert.equal(step.env.GH_TOKEN, '${{ github.token }}', label);
      assert.doesNotMatch(step.run, /ls-remote/, label);
      const go = async (r) => {
        reply = r; requests = []; fs.writeFileSync(log, ''); fs.writeFileSync(out, '');
        // A gh that would answer for any host: the step must not depend on gh's per-host credentials.
        const res = await runStepAsync(step, { cwd: dir, shims: { gh: `echo "$*" >> "${log}"; echo ${A}` }, env: { GH_TOKEN: 'token-x', EXPECTED: digest, GITHUB_SHA: A, MODE: 'main', SHA: A,
          GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'acme/private-fork', GITHUB_SERVER_URL: 'https://ghe.example.com', GITHUB_API_URL: `http://127.0.0.1:${api.address().port}${prefix}` } });
        assert.equal(fs.readFileSync(log, 'utf8'), '', `${at}: gh is not used`);
        assert.ok(!(res.stdout + res.stderr).includes('token-x'), `${at}: the token is not printed`);
        return { status: res.status, output: fs.readFileSync(out, 'utf8'), requests };
      };
      const get = [{ method: 'GET', url: `${prefix}/repos/acme/private-fork/git/ref/heads/main`, auth: 'Bearer token-x', accept: 'application/vnd.github+json' }];
      assert.deepEqual(await go(ref(A)), { status: 0, output: 'publish=true\n', requests: get }, at);
      assert.deepEqual(await go(ref(B)), { status: 0, output: 'publish=false\n', requests: get }, at);
      for (const bad of [{ status: 401, body: { message: 'Bad credentials' } }, { status: 404, body: { message: 'Not Found' } }, { status: 500, body: '' },
        { status: 301, body: { message: 'Moved Permanently', url: 'https://example.com' } }, ref(A, { ref: 'refs/heads/main-old' }), ref(A, { object: { sha: A, type: 'tag' } }),
        ref('main'), { status: 200, body: [ref(A).body] }, { status: 200, body: 'not json' }, { status: 200, body: '' }]) {
        const r = await go(bad);
        assert.ok(r.status !== 0 && r.output === '', `${at}: ${JSON.stringify(bad)} decides nothing and fails the step`);
      }
    }
  } finally { api.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- the check at the published address ---------- */
test('the address check accepts only the verified bytes, retries a bounded number of times and never trusts a bare 200', async () => {
  const good = Buffer.from('<!doctype html><title>B</title>\n'), old = Buffer.from('<!doctype html><title>A</title>\n'), digest = require('node:crypto').createHash('sha256').update(good).digest('hex');
  let replies, seen;
  const server = http.createServer((req, res) => { seen.push(req.url); const [status, body] = replies.length > 1 ? replies.shift() : replies[0]; res.writeHead(status, { 'content-type': 'text/html' }).end(body); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/drylay/`;
  const check = (r, expected = digest) => new Promise((resolve) => {
    replies = r; seen = [];
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'release-check.js'), '--url', url, '--sha256', expected],
      { env: { ...process.env, RELEASE_CHECK_ATTEMPTS: '3', RELEASE_CHECK_DELAY_MS: '10' }, stdio: ['ignore', 'pipe', 'pipe'] }), out = { stdout: '', stderr: '' };
    child.stdout.on('data', (d) => { out.stdout += d; }); child.stderr.on('data', (d) => { out.stderr += d; });
    child.on('close', (status) => resolve({ status, requests: seen.length, ...out }));
  });
  try {
    const ok = await check([[200, good]]);
    assert.deepEqual([ok.status, ok.requests], [0, 1], ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { url, final_url: url, status: 200, sha256: digest, attempts: 1 });
    const late = await check([[404, 'not found'], [200, old], [200, good]]);
    assert.deepEqual([late.status, late.requests], [0, 3], 'publication delay: the right bytes on the third attempt');
    const stale = await check([[200, old]]);
    assert.deepEqual([stale.status, stale.requests], [1, 3], 'the old page with 200 fails after the bounded attempts');
    assert.match(stale.stderr, /SHA-256 [0-9a-f]{64}, expected [0-9a-f]{64}/);
    assert.equal((await check([[500, '']])).status, 1);
    // A hosting redirect (github.io to a custom domain, http to https): the bytes are read at the final address, which
    // the check reports and hands to the browser step as its output url.
    const canonical = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(good));
    await new Promise((resolve) => canonical.listen(0, '127.0.0.1', resolve));
    const final = `http://127.0.0.1:${canonical.address().port}/drylay/`, out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-out-')), 'output');
    try {
      const checkAt = (target) => new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'release-check.js'), '--url', target, '--sha256', digest],
          { env: { ...process.env, RELEASE_CHECK_ATTEMPTS: '1', GITHUB_OUTPUT: out }, stdio: ['ignore', 'pipe', 'pipe'] }), r = { stdout: '', stderr: '' };
        child.stdout.on('data', (d) => { r.stdout += d; }); child.stderr.on('data', (d) => { r.stderr += d; });
        child.on('close', (status) => resolve({ status, ...r }));
      });
      const moved = http.createServer((req, res) => res.writeHead(301, { location: final }).end());
      await new Promise((resolve) => moved.listen(0, '127.0.0.1', resolve));
      const from = `http://127.0.0.1:${moved.address().port}/drylay/`;
      fs.writeFileSync(out, '');
      const r = await checkAt(from);
      moved.close();
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { url: from, final_url: final, status: 200, sha256: digest, attempts: 1 });
      assert.equal(fs.readFileSync(out, 'utf8'), `url=${final}\n`);
      // Without a redirect the final address is the address itself.
      fs.writeFileSync(out, '');
      const direct = await checkAt(final);
      assert.equal(direct.status, 0, direct.stderr);
      assert.equal(JSON.parse(direct.stdout).final_url, final);
      assert.equal(fs.readFileSync(out, 'utf8'), `url=${final}\n`);
    } finally { canonical.close(); }
    for (const bad of [['--url', 'ftp://x/'], ['--sha256', 'abc']]) {
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'release-check.js'), '--url', url, '--sha256', digest, ...bad], { encoding: 'utf8' });
      assert.equal(r.status, 2, bad.join(' '));
    }
  } finally { server.close(); }
});

/* ---------- the verified release record ---------- */
test('only a record bound to its checked commit, attempt and successful record step of a main run of ci.yml is trusted', () => {
  const { verifyRecord } = require('../scripts/release-record.js');
  const repo = 'acme/drylay', digest = hash('a'), url = 'https://acme.example/drylay/';
  const deployment = (over = {}, payload = {}) => ({ id: 9, sha: A, environment: 'drylay-release', creator: { login: 'github-actions[bot]' },
    payload: { version: 1, sha256: digest, run_id: '101', run_attempt: '1', source_run_id: '101', page_url: url, mode: 'main', ...payload }, ...over });
  const record = (over, payload, statuses = ['success']) => ({ deployment: deployment(over, payload), statuses: statuses.map((state) => ({ state })) });
  const run = (over = {}) => ({ id: 101, path: '.github/workflows/ci.yml', head_branch: 'main', head_sha: A, event: 'push', status: 'completed', conclusion: 'success',
    repository: { full_name: repo }, head_repository: { full_name: repo }, ...over });
  // A run that published from main downloads its own site artifact; a rollback run restores the recorded release instead.
  const deploySteps = ({ download = 'success', restore = 'skipped' } = {}) => [{ name: 'Set up job', conclusion: 'success' },
    { name: 'Download the site artifact of this run', conclusion: download }, { name: 'Restore the recorded release', conclusion: restore },
    { name: 'Decide under the publish lock', conclusion: 'success' }];
  const jobs = ({ postcheck = 'success', record: rec = 'success', step = 'success', deploy = deploySteps() } = {}) => [{ name: 'browser', conclusion: 'success' },
    { name: 'publish / deploy', conclusion: 'success', steps: deploy },
    { name: 'publish / postcheck', conclusion: postcheck }, { name: 'publish / record', conclusion: rec, steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Record the verified release', conclusion: step }] }];
  const runs = (over = {}, attempts = { 1: jobs() }) => ({ 101: { run: run(over), jobs: attempts } });
  const at = (o = {}) => verifyRecord({ repo, sha: A, sha256: digest, runId: '101', records: [record()], runs: runs(), ...o });
  const ok = (extra = {}) => ({ ok: true, record: { verified: true, sha: A, sha256: digest, runId: '101', runAttempt: '1', sourceRunId: '101', pageUrl: url, mode: 'main', ...extra } });
  assert.deepEqual(at(), ok());
  assert.deepEqual(at({ runs: runs({ event: 'workflow_dispatch' }) }), ok(), 'a manual check of the tip of main is trusted too');
  // An older success stays a record when a later release of the same environment is marked success.
  assert.deepEqual(at({ records: [record(undefined, undefined, ['inactive', 'success'])] }).reason, 'no-record', 'a record whose latest state is not success does not count');
  const reasons = {
    'no-record': [{ records: [] }, { runId: '102' }, { records: [record({ environment: 'github-pages' })] }, { records: [record({ sha: B })] },
      { records: [record({ creator: { login: 'someone' } })] }, { records: [record(undefined, undefined, ['failure'])] }, { records: [record(undefined, undefined, [])] },
      // A payload that cannot be read does not even name its run.
      { records: [{ ...record(), deployment: { ...deployment(), payload: 'not json' } }] }],
    'record-hash-mismatch': [{ sha256: hash('b') }],
    'unsupported-record': [{ records: [record(undefined, { version: undefined })] }, { records: [record(undefined, { version: 2 })] }, { records: [record(undefined, { mode: 'restore' })] },
      { records: [record(undefined, { run_attempt: undefined })] }, { records: [record(undefined, { page_url: undefined })] },
      { records: [record(undefined, { source_run_id: '100' })] }],
    'untrusted-run': [{ runs: runs({ head_branch: 'topic' }) }, { runs: runs({ event: 'pull_request' }) }, { runs: runs({ path: '.github/workflows/other.yml' }) },
      { runs: runs({ head_repository: { full_name: 'fork/drylay' } }) }, { runs: runs({ conclusion: 'failure' }) }, { runs: runs({ status: 'in_progress', conclusion: null }) },
      { runs: runs({ id: 102 }) }, { runs: runs({ head_sha: B }) }, { runs: {} }],
    'postcheck-not-passed': [{ runs: runs({}, { 1: jobs({ postcheck: 'failure' }) }) }, { runs: runs({}, { 1: jobs({ postcheck: 'skipped' }) }) },
      { runs: runs({}, { 1: jobs().filter((j) => !/postcheck/.test(j.name)) }) }, { runs: runs({}, { 2: jobs() }) }],
    'record-step-not-passed': [{ runs: runs({}, { 1: jobs({ step: 'failure' }) }) }, { runs: runs({}, { 1: jobs({ record: 'failure' }) }) },
      { runs: runs({}, { 1: jobs().map((j) => (/record$/.test(j.name) ? { ...j, steps: [] } : j)) }) }],
    // A record from main whose run did not publish from main: the run restored a recorded release (a rollback run on this
    // commit), or its deploy job shows no downloaded artifact of its own.
    'record-mode-mismatch': [{ runs: runs({ event: 'workflow_dispatch' }, { 1: jobs({ deploy: deploySteps({ download: 'skipped', restore: 'success' }) }) }) },
      { runs: runs({}, { 1: jobs({ deploy: deploySteps({ download: 'skipped' }) }) }) },
      { runs: runs({}, { 1: jobs({ deploy: [] }) }) }, { runs: runs({}, { 1: jobs().filter((j) => !/deploy$/.test(j.name)) }) },
      // A deploy job whose steps carry other names, e.g. the download before it was named: the mode has no evidence.
      { runs: runs({}, { 1: jobs({ deploy: deploySteps().map((x) => (/^Download/.test(x.name) ? { ...x, name: 'Run actions/download-artifact@v8' } : x)) }) }) }],
  };
  for (const [reason, cases] of Object.entries(reasons)) for (const c of cases) assert.deepEqual(at(c), { ok: false, reason }, `${reason}: ${JSON.stringify(c).slice(0, 160)}`);
  // The record with the requested hash decides, with the jobs of its own attempt; another record of the same run does not.
  const two = [record({ id: 10 }, { sha256: hash('c'), run_attempt: '1' }), record({ id: 9 }, { run_attempt: '2' })];
  assert.deepEqual(at({ records: two, runs: runs({ run_attempt: 2 }, { 1: jobs({ postcheck: 'failure' }), 2: jobs() }) }), ok({ runAttempt: '2' }));
  assert.deepEqual(at({ records: two, runs: runs({ run_attempt: 2 }, { 1: jobs(), 2: jobs({ postcheck: 'failure' }) }) }).reason, 'postcheck-not-passed');
});

test('a record written by a rollback is trusted only through the verified record of the original main run', () => {
  const { verifyRecord } = require('../scripts/release-record.js');
  const repo = 'acme/drylay', digest = hash('a');
  const rec = (runId, mode, source, sha = A) => ({ deployment: { id: Number(runId), sha, environment: 'drylay-release', creator: { login: 'github-actions[bot]' },
    payload: { version: 1, sha256: digest, run_id: runId, run_attempt: '1', source_run_id: source, page_url: 'https://acme.example/drylay/', mode } }, statuses: [{ state: 'success' }] });
  // The deploy job of a run from main downloads its own artifact; the deploy job of a rollback run restores the recorded release.
  const deploy = (mode) => ({ name: 'publish / deploy', conclusion: 'success', steps: [
    { name: 'Download the site artifact of this run', conclusion: mode === 'main' ? 'success' : 'skipped' },
    { name: 'Restore the recorded release', conclusion: mode === 'rollback' ? 'success' : 'skipped' }, { name: 'Decide under the publish lock', conclusion: 'success' }] });
  const run = (id, event, headSha, over = {}, did = event === 'push' ? 'main' : 'rollback') => ({ run: { id: Number(id), path: '.github/workflows/ci.yml', head_branch: 'main', head_sha: headSha, event, status: 'completed', conclusion: 'success',
    repository: { full_name: repo }, head_repository: { full_name: repo }, ...over }, jobs: { 1: [deploy(did), { name: 'publish / postcheck', conclusion: 'success' },
      { name: 'publish / record', conclusion: 'success', steps: [{ name: 'Record the verified release', conclusion: 'success' }] }] } });
  // Run 101 published A from main; run 205 on a later main tip B rolled back to A.
  const records = [rec('205', 'rollback', '101'), rec('101', 'main', '101')], runs = { 101: run('101', 'push', A), 205: run('205', 'workflow_dispatch', B) };
  const at = (o = {}) => verifyRecord({ repo, sha: A, sha256: digest, runId: '205', records, runs, ...o });
  assert.deepEqual(at(), { ok: true, record: { verified: true, sha: A, sha256: digest, runId: '205', runAttempt: '1', sourceRunId: '101', pageUrl: 'https://acme.example/drylay/', mode: 'rollback' } });
  assert.equal(at({ runs: { ...runs, 205: run('205', 'push', B) } }).reason, 'untrusted-run', 'a rollback record comes from a manual run');
  assert.equal(at({ runs: { ...runs, 205: run('205', 'workflow_dispatch', B, {}, 'main') } }).reason, 'record-mode-mismatch', 'a rollback record of a run that published its own tip');
  // The same rollback run seen through a record that says main: the run restored A, it did not publish its tip B from main.
  const asMain = rec('205', 'main', '205', B);
  assert.deepEqual(verifyRecord({ repo, sha: B, sha256: digest, runId: '205', records: [asMain], runs }), { ok: false, reason: 'record-mode-mismatch' });
  // A manual run that published its tip from main is an ordinary record from main.
  assert.equal(verifyRecord({ repo, sha: B, sha256: digest, runId: '205', records: [asMain], runs: { 205: run('205', 'workflow_dispatch', B, {}, 'main') } }).ok, true);
  for (const [label, o] of [['the original run is gone', { runs: { 205: runs[205] } }], ['no original record', { records: [records[0]] }],
    ['the original run did not build A', { runs: { ...runs, 101: run('101', 'push', B) } }], ['the original is itself a rollback', { records: [records[0], rec('101', 'rollback', '101')] }],
    ['the original names another source', { records: [records[0], rec('101', 'main', '100')] }],
    ['the original run restored rather than published from main', { runs: { ...runs, 101: run('101', 'workflow_dispatch', A, {}, 'rollback') } }]]) {
    assert.deepEqual(at(o), { ok: false, reason: 'source-record-unverifiable' }, label);
  }
});

/* ---------- local rehearsal of releases and rollback ---------- */
const { rehearsal, variant, sha256: digestOf } = require('./release-rehearsal.js');
const page = fs.readFileSync(path.join(__dirname, '..', 'drylay.html'));
const pageA = variant(page, 'A'), pageB = variant(page, 'B');
async function rehearse(fn, opts = {}) {
  const browsed = [], r = await rehearsal({ workflows: { ci: ci.doc, pages: pages.doc }, env: { RELEASE_CHECK_ATTEMPTS: '2', RELEASE_CHECK_DELAY_MS: '10' }, host: opts.host, callerStatus: opts.callerStatus,
    browser: async ({ url, run }) => { browsed.push(url); assert.match(run, /--suite release --url "\$PAGE_URL"/); if (opts.browser) await opts.browser(url); } });
  try { r.commit(A, pageA); r.commit(B, pageB); await fn(r, browsed); } finally { await r.close(); }
}
const failedStep = (run) => Object.values(run.jobs).flatMap((j) => j.steps).filter((s) => s.result === 'failure').map((s) => s.step + ': ' + (s.stderr || '').trim().split('\n').at(-1));

test('rehearsal: A, then B, then a late A, then a manual rollback to A serve A, B, B, A, and every publication is checked and recorded', async () => {
  await rehearse(async (r, browsed) => {
    r.push(A); const a = await r.mainRun(A);
    // A run of A passes the filter before the queue; B lands on main and publishes while it waits for the lock.
    let b;
    const late = await r.mainRun(A, { whileQueued: async () => { r.push(B); b = await r.mainRun(B); } });
    const back = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id });
    assert.deepEqual([a, b, late, back].map((x) => x.served && digestOf(x.served)), [pageA, pageB, pageB, pageA].map(digestOf));
    assert.deepEqual([a, b, late, back].map((x) => x.conclusion), ['success', 'success', 'success', 'success'], failedStep(back).join('\n'));
    assert.deepEqual(Object.fromEntries(Object.entries(late.jobs).map(([n, j]) => [n, j.result])), { deploy: 'success', postcheck: 'skipped', record: 'skipped' });
    assert.equal(r.host.deployments, 3, 'the late A never reaches the host');
    assert.deepEqual(browsed, [r.host.url, r.host.url, r.host.url], 'Chromium checks the address Pages reported after each publication');
    assert.deepEqual(r.api.records().map((d) => [d.sha, d.payload.sha256, d.payload.run_id, d.payload.source_run_id, d.payload.mode, d.payload.page_url, d.statuses.map((x) => x.state)]), [
      [A, digestOf(pageA), String(a.id), String(a.id), 'main', r.host.url, ['success']],
      [B, digestOf(pageB), String(b.id), String(b.id), 'main', r.host.url, ['success']],
      [A, digestOf(pageA), String(back.id), String(a.id), 'rollback', r.host.url, ['success']]]);
    // A rollback of the rollback record finds the bytes through its source run and serves A again.
    r.push(B); await r.mainRun(B);
    const again = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: back.id });
    assert.equal(digestOf(again.served), digestOf(pageA), failedStep(again).join('\n'));
  });
});

test('rehearsal: a deployment that serves other bytes with 200 fails the check, writes no record and cannot be rolled back to', async () => {
  await rehearse(async (r, browsed) => {
    r.push(A); await r.mainRun(A);
    r.host.serve = (site) => (digestOf(site) === digestOf(pageB) ? pageA : site);   // the host keeps serving A after B "deployed"
    r.push(B); const b = await r.mainRun(B);
    assert.equal(b.conclusion, 'failure');
    assert.deepEqual(Object.fromEntries(Object.entries(b.jobs).map(([n, j]) => [n, j.result])), { deploy: 'success', postcheck: 'failure', record: 'skipped' });
    assert.match(failedStep(b).join('\n'), /SHA-256/);
    assert.deepEqual(browsed, [r.host.url], 'the browser step does not run after a byte mismatch');
    assert.deepEqual(r.api.records().map((d) => d.sha), [A]);
    // A failing browser check also leaves no record, even with the right bytes.
    r.host.serve = null;
    const failing = await new Promise((resolve, reject) => rehearse(async (r2) => { r2.push(B); resolve(await r2.mainRun(B)); }, { browser: async () => { throw new Error('known run differs'); } }).catch(reject));
    assert.deepEqual(Object.fromEntries(Object.entries(failing.jobs).map(([n, j]) => [n, j.result])), { deploy: 'success', postcheck: 'failure', record: 'skipped' });
  });
});

test('rehearsal: a rollback needs the verified record, its exact hash and bytes; anything else fails and leaves the site alone', async () => {
  await rehearse(async (r) => {
    r.push(A); const a = await r.mainRun(A);
    r.push(B); await r.mainRun(B);
    const refused = async (label, args, reason) => {
      const before = r.api.records().length, deployed = r.host.deployments, run = await r.rollback(args);
      assert.equal(run.conclusion, 'failure', label);
      assert.equal(digestOf(run.served), digestOf(pageB), `${label}: B stays`);
      assert.equal(r.host.deployments, deployed, `${label}: nothing deployed`);
      assert.equal(r.api.records().length, before, `${label}: no record`);
      assert.match(failedStep(run).join('\n'), reason, label);
    };
    await refused('wrong hash', { sha: A, sha256: digestOf(pageB), runId: a.id }, /record-hash-mismatch/);
    await refused('wrong commit', { sha: B, sha256: digestOf(pageA), runId: a.id }, /no-record/);
    await refused('unknown run', { sha: A, sha256: digestOf(pageA), runId: 999 }, /no-record/);
    // A correctly hashed record from a run outside main, as a branch workflow with deployments: write could write it.
    const topic = 990; r.api.addRun({ id: topic, sha: A, branch: 'topic' }); r.api.finish(topic, 'success', [{ name: 'publish / postcheck', conclusion: 'success' }]);
    r.api.addRecord({ sha: A, sha256: digestOf(pageA), runId: topic });
    await refused('record from a branch run', { sha: A, sha256: digestOf(pageA), runId: topic }, /untrusted-run/);
    // A correctly hashed record for a main run whose check did not pass.
    r.host.serve = () => pageB;
    r.push(A); const unchecked = await r.mainRun(A);
    r.host.serve = null; r.push(B); await r.mainRun(B);
    assert.equal(unchecked.conclusion, 'failure');
    r.api.addRecord({ sha: A, sha256: digestOf(pageA), runId: unchecked.id });
    await refused('record without a passed check', { sha: A, sha256: digestOf(pageA), runId: unchecked.id }, /untrusted-run|postcheck-not-passed/);
    // An artifact whose bytes differ from the record is never published, and no fallback hides it.
    const artifact = r.api.artifacts.find((x) => x.run === a.id);
    const { zip } = require('./release-rehearsal.js'), kept = artifact.zip;
    artifact.zip = zip({ 'index.html': pageB, 'release.json': artifact.files['release.json'] });
    await refused('tampered artifact', { sha: A, sha256: digestOf(pageA), runId: a.id }, /artifact-mismatch/);
    artifact.zip = kept;
    // A manual rollback from another branch is not a publication at all.
    const topicRun = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id, ref: 'refs/heads/topic' });
    assert.deepEqual([topicRun.jobs, digestOf(topicRun.served)], [{}, digestOf(pageB)]);
  });
});

test('rehearsal: after the artifact expires a rollback restores drylay.html of the recorded commit, and only with the recorded hash', async () => {
  await rehearse(async (r) => {
    r.push(A); const a = await r.mainRun(A);
    r.push(B); await r.mainRun(B);
    for (const x of r.api.artifacts.filter((x) => x.run === a.id)) x.expired = true;
    const back = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id });
    assert.equal(digestOf(back.served), digestOf(pageA), failedStep(back).join('\n'));
    assert.ok(r.api.requests.some((q) => q.path === `/repos/acme/drylay/contents/drylay.html?ref=${A}`), 'read from the recorded commit');
    assert.ok(!r.api.requests.some((q) => q.path.startsWith('/storage/') && q.auth), 'storage never receives the token');
    // The tracked file at the recorded commit does not match the recorded hash: the rollback fails instead of guessing.
    r.push(B); await r.mainRun(B);
    r.commit(A, variant(page, 'other'));
    const wrong = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id });
    assert.equal(wrong.conclusion, 'failure');
    assert.equal(digestOf(wrong.served), digestOf(pageB));
    assert.match(failedStep(wrong).join('\n'), /tracked-file-mismatch/);
  });
});

test('rehearsal: when the artifact listing of the run is gone the verified record still restores the tracked bytes, and a lost original run stops a rollback of a rollback', async () => {
  await rehearse(async (r) => {
    r.push(A); const a = await r.mainRun(A);
    r.push(B); await r.mainRun(B);
    const back = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id });
    r.push(B); await r.mainRun(B);
    for (const status of [410, 404]) {
      r.api.goneListings.set(a.id, status);
      const again = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: back.id });
      assert.equal(digestOf(again.served), digestOf(pageA), `${status}: ${failedStep(again).join('\n')}`);
      assert.ok(r.api.requests.some((q) => q.path === `/repos/acme/drylay/contents/drylay.html?ref=${A}`));
      r.push(B); await r.mainRun(B);
    }
    // GitHub no longer has the original run: the rollback record cannot be traced to a checked build of A.
    r.api.runs.delete(a.id);
    const lost = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: back.id });
    assert.equal(lost.conclusion, 'failure');
    assert.equal(digestOf(lost.served), digestOf(pageB));
    assert.match(failedStep(lost).join('\n'), /source-record-unverifiable/);
  });
});

test('rehearsal: while the tip of main is red, a complete rollback restores a verified release through the same checks; the red tip, an incomplete or a cancelled request publish nothing', async () => {
  const C = sha('c'), pageC = variant(page, 'C'), jobsOf = (run) => Object.fromEntries(Object.entries(run.jobs).map(([n, j]) => [n, j.result]));
  await rehearse(async (r, browsed) => {
    r.commit(C, pageC);
    r.push(A); const a = await r.mainRun(A);
    r.push(B); const b = await r.mainRun(B);
    // C lands on main with a failing test: it is not published, and B stays.
    r.push(C); const red = await r.mainRun(C, { checks: { test: 'failure' } });
    assert.deepEqual([red.conclusion, red.jobs, digestOf(red.served), r.host.deployments], ['failure', {}, digestOf(pageB), 2]);
    // The owner rolls back to A while C is still red: restored, checked at the address and recorded.
    const back = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id, checks: { test: 'failure' } });
    assert.equal(digestOf(back.served), digestOf(pageA), failedStep(back).join('\n'));
    assert.deepEqual(jobsOf(back), { deploy: 'success', postcheck: 'success', record: 'success' });
    // A red browser check of the tip does not block recovery either: back to B.
    const toB = await r.rollback({ sha: B, sha256: digestOf(pageB), runId: b.id, checks: { browser: 'failure' } });
    assert.equal(digestOf(toB.served), digestOf(pageB), failedStep(toB).join('\n'));
    assert.deepEqual(r.api.records().map((d) => [d.sha, d.payload.mode, d.payload.run_id, d.payload.source_run_id]),
      [[A, 'main', String(a.id), String(a.id)], [B, 'main', String(b.id), String(b.id)], [A, 'rollback', String(back.id), String(a.id)], [B, 'rollback', String(toB.id), String(b.id)]]);
    assert.deepEqual(browsed.length, 4, 'every publication was checked in the browser');
    // The run itself stays red because the checks of its tip failed. Its record is history: a later rollback names the
    // record of the original main run, which restores the same bytes.
    assert.deepEqual([back.conclusion, toB.conclusion], ['failure', 'failure']);
    const viaRed = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: back.id, checks: { test: 'failure' } });
    assert.match(failedStep(viaRed).join('\n'), /untrusted-run/);
    assert.equal(digestOf(viaRed.served), digestOf(pageB));
    // A wrong hash with a red tip is refused like any other: nothing deployed, no record.
    const deployed = r.host.deployments, recorded = r.api.records().length;
    const wrong = await r.rollback({ sha: A, sha256: digestOf(pageB), runId: a.id, checks: { test: 'failure' } });
    assert.match(failedStep(wrong).join('\n'), /record-hash-mismatch/);
    // An incomplete request, with a red or a green tip, publishes nothing and fails the run.
    r.push(B); await r.mainRun(B);
    const partials = [{ sha: A, runId: a.id }, { sha: A, sha256: digestOf(pageA) }, { sha256: digestOf(pageA), runId: a.id }, { sha: A }];
    for (const checks of [{ test: 'failure' }, {}]) for (const partial of partials) {
      const run = await r.rollback({ ...partial, checks });
      assert.deepEqual([run.conclusion, run.jobs, digestOf(run.served)], ['failure', {}, digestOf(pageB)], `incomplete ${JSON.stringify(partial)} ${JSON.stringify(checks)}`);
    }
    // A cancelled run publishes nothing, even with complete inputs.
    const cancelled = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id, checks: { test: 'cancelled' }, cancelled: true });
    assert.deepEqual([cancelled.conclusion, cancelled.jobs, digestOf(cancelled.served)], ['cancelled', {}, digestOf(pageB)]);
    assert.deepEqual([r.host.deployments, r.api.records().length], [deployed + 1, recorded + 1], 'only the green run of B deployed and recorded since');
  });
});

test('rehearsal: a tip whose evidence bundle failed is not published, and a complete rollback on that red main still verifies the original record, bytes, mode and live site', async () => {
  const C = sha('c'), pageC = variant(page, 'C');
  let liveSiteFails = false;
  await rehearse(async (r, browsed) => {
    r.commit(C, pageC);
    r.push(A); const a = await r.mainRun(A);
    r.push(B); const b = await r.mainRun(B);
    assert.deepEqual([a.conclusion, b.conclusion], ['success', 'success']);
    // C is current, its tests and browser check pass, only its evidence fails: an ordinary publication waits for all of them.
    r.push(C); const red = await r.mainRun(C, { checks: { evidence: 'failure' } });
    assert.equal(red.needs.browser.outputs.current, 'true', 'C is the tip and its browser check passed');
    assert.deepEqual([red.conclusion, red.jobs, digestOf(red.served), r.host.deployments, browsed.length], ['failure', {}, digestOf(pageB), 2, 2]);
    // The same red evidence does not block the owner's recovery to A: restored from the original record, checked at the address, recorded.
    const back = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id, checks: { evidence: 'failure' } });
    assert.equal(digestOf(back.served), digestOf(pageA), failedStep(back).join('\n'));
    assert.deepEqual(Object.fromEntries(Object.entries(back.jobs).map(([n, j]) => [n, j.result])), { deploy: 'success', postcheck: 'success', record: 'success' });
    assert.equal(back.conclusion, 'failure', 'the run stays red because the evidence of its tip failed');
    const restored = r.api.records().at(-1);
    assert.deepEqual([restored.sha, restored.payload.mode, restored.payload.sha256, restored.payload.source_run_id], [A, 'rollback', digestOf(pageA), String(a.id)]);
    assert.equal(browsed.length, 3, 'the restored page was opened in the browser at its address');
    // Recovery still checks everything: a wrong hash, a record of the red run itself, a page that fails at its address.
    const deployed = r.host.deployments, recorded = r.api.records().length;
    const wrong = await r.rollback({ sha: B, sha256: digestOf(pageA), runId: b.id, checks: { evidence: 'failure' } });
    assert.match(failedStep(wrong).join('\n'), /record-hash-mismatch/);
    const viaRed = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: back.id, checks: { evidence: 'failure' } });
    assert.match(failedStep(viaRed).join('\n'), /untrusted-run/);
    assert.deepEqual([r.host.deployments, r.api.records().length, digestOf(await r.host.served())], [deployed, recorded, digestOf(pageA)]);
    liveSiteFails = true;
    const unchecked = await r.rollback({ sha: B, sha256: digestOf(pageB), runId: b.id, checks: { evidence: 'failure' } });
    liveSiteFails = false;
    assert.deepEqual([unchecked.jobs.postcheck.result, unchecked.jobs.record.result, r.api.records().length], ['failure', 'skipped', recorded], 'a rollback the live site check rejects is not recorded');
    // An incomplete request or a cancelled run with red evidence publishes nothing.
    const served = digestOf(await r.host.served()), before = r.host.deployments;
    for (const partial of [{ sha: A, runId: a.id }, { sha: A, sha256: digestOf(pageA) }, { sha256: digestOf(pageA), runId: a.id }]) {
      const run = await r.rollback({ ...partial, checks: { evidence: 'failure' } });
      assert.deepEqual([run.conclusion, run.jobs, digestOf(run.served)], ['failure', {}, served], `incomplete ${JSON.stringify(partial)}`);
    }
    const cancelled = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id, checks: { evidence: 'cancelled' }, cancelled: true });
    assert.deepEqual([cancelled.conclusion, cancelled.jobs, digestOf(cancelled.served), r.host.deployments], ['cancelled', {}, served, before]);
  }, { browser: async () => { if (liveSiteFails) throw new Error('the published page does not run'); } });
});

// Whether a job inside a called workflow counts the caller's needs among its ancestors is GitHub's to decide; the jobs of
// pages.yml must behave the same under both readings. The other rehearsals use the stricter, inherited one.
test('rehearsal: under either reading of a nested success(), a rollback on a red tip deploys, checks and records, and a failure inside the call still stops what follows', async () => {
  for (const callerStatus of ['inherited', 'own']) {
    let liveSiteFails = false;
    await rehearse(async (r) => {
      r.push(A); const a = await r.mainRun(A);
      r.push(B); await r.mainRun(B, { checks: { test: 'failure' } });
      const jobsOf = (run) => Object.fromEntries(Object.entries(run.jobs).map(([n, j]) => [n, j.result]));
      const back = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id, checks: { test: 'failure' } });
      assert.deepEqual(jobsOf(back), { deploy: 'success', postcheck: 'success', record: 'success' }, `${callerStatus}: ${failedStep(back).join('\n')}`);
      const wrong = await r.rollback({ sha: A, sha256: digestOf(pageB), runId: a.id, checks: { test: 'failure' } });
      assert.deepEqual(jobsOf(wrong), { deploy: 'failure', postcheck: 'skipped', record: 'skipped' }, callerStatus);
      liveSiteFails = true;
      const unchecked = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id, checks: { evidence: 'failure' } });
      assert.deepEqual(jobsOf(unchecked), { deploy: 'success', postcheck: 'failure', record: 'skipped' }, callerStatus);
      assert.equal(r.api.records().length, 2, `${callerStatus}: only A from main and its checked rollback are recorded`);
    }, { callerStatus, browser: async () => { if (liveSiteFails) throw new Error('the published page does not run'); } });
  }
});

test('rehearsal: when the reported address redirects to another origin, the bytes and Chromium are checked at the same final address', async () => {
  await rehearse(async (r, browsed) => {
    assert.notEqual(new URL(r.host.url).origin, new URL(r.host.canonical).origin);
    r.push(A); const a = await r.mainRun(A);
    assert.equal(a.conclusion, 'success', failedStep(a).join('\n'));
    r.push(B); await r.mainRun(B);
    const back = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id });
    assert.equal(digestOf(back.served), digestOf(pageA), failedStep(back).join('\n'));
    assert.deepEqual(browsed, [r.host.canonical, r.host.canonical, r.host.canonical], 'Chromium opens the address whose bytes were checked');
  }, { host: { redirect: true } });
});

// The showreel the READMEs link to is served next to the page. Its bytes come from the published commit itself, so a
// rollback brings back that revision's video, never the one on main, and a revision from before the showreel has none.
test('rehearsal: each publication serves the showreel of its own commit under the same prefix; a rollback restores it from the recorded commit, a revision without one restores without it, and a stale, red or refused release changes nothing', async () => {
  const C = sha('c'), D = sha('d'), pageC = variant(page, 'C'), pageD = variant(page, 'D'), reel = (label) => Buffer.from(`showreel of ${label}`);
  await rehearse(async (r) => {
    r.commit(C, pageC);                                         // an older revision, from before the showreel
    r.commit(A, pageA, { 'docs/showreel.mp4': reel('A') });
    r.commit(B, pageB, { 'docs/showreel.mp4': reel('B') });
    r.commit(D, pageD, { 'docs/showreel.mp4': reel('D') });
    const live = async () => [digestOf(await r.host.served()), String(await r.host.served('showreel.mp4'))];
    r.push(C); const c = await r.mainRun(C);
    assert.equal(c.conclusion, 'success', failedStep(c).join('\n'));
    assert.deepEqual(await live(), [digestOf(pageC), 'null'], 'a revision without a showreel publishes without one');
    r.push(A); const a = await r.mainRun(A);
    assert.deepEqual(await live(), [digestOf(pageA), 'showreel of A'], failedStep(a).join('\n'));
    // A late run of A is stale: B and its showreel stay.
    let b;
    await r.mainRun(A, { whileQueued: async () => { r.push(B); b = await r.mainRun(B); } });
    assert.deepEqual(await live(), [digestOf(pageB), 'showreel of B']);
    // A red tip is not published, and neither is its showreel.
    r.push(D); await r.mainRun(D, { checks: { test: 'failure' } });
    assert.deepEqual(await live(), [digestOf(pageB), 'showreel of B']);
    // Rollbacks run on the red tip D: the showreel comes from the restored commit, not from main.
    const back = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id, checks: { test: 'failure' } });
    assert.deepEqual(back.jobs.record.result, 'success', failedStep(back).join('\n'));
    assert.deepEqual(await live(), [digestOf(pageA), 'showreel of A']);
    const old = await r.rollback({ sha: C, sha256: digestOf(pageC), runId: c.id, checks: { test: 'failure' } });
    assert.deepEqual(old.jobs.record.result, 'success', failedStep(old).join('\n'));
    assert.deepEqual(await live(), [digestOf(pageC), 'null'], 'the old revision is restored as it was, without a showreel');
    // A refused rollback deploys nothing: the old page stays without a showreel.
    const deployed = r.host.deployments;
    const wrong = await r.rollback({ sha: B, sha256: digestOf(pageA), runId: b.id, checks: { test: 'failure' } });
    assert.match(failedStep(wrong).join('\n'), /record-hash-mismatch/);
    assert.deepEqual([r.host.deployments, ...(await live())], [deployed, digestOf(pageC), 'null']);
    // With main green on B again, a rollback of a green rollback record brings the showreel of A back.
    r.push(B); await r.mainRun(B);
    const green = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: a.id });
    r.push(B); await r.mainRun(B);
    assert.deepEqual([green.conclusion, ...(await live())], ['success', digestOf(pageB), 'showreel of B']);
    const again = await r.rollback({ sha: A, sha256: digestOf(pageA), runId: green.id });
    assert.deepEqual(again.jobs.record.result, 'success', failedStep(again).join('\n'));
    assert.deepEqual(await live(), [digestOf(pageA), 'showreel of A']);
  });
});

test('the site artifact carries its manifest and the rollback path never rebuilds or tests a historical revision', async () => {
  await rehearse(async (r) => {
    r.push(A); const a = await r.mainRun(A);
    const artifact = r.api.artifacts.find((x) => x.run === a.id);
    assert.deepEqual(Object.keys(artifact.files).sort(), ['index.html', 'release.json']);
    assert.deepEqual(JSON.parse(artifact.files['release.json']), { sha: A, sha256: digestOf(pageA), run_id: String(a.id) });
  });
  const deploy = pages.doc.jobs.deploy.steps, record = pages.doc.jobs.record.steps;
  for (const s of [...deploy, ...record]) assert.doesNotMatch(String(s.run || ''), /build\.js|npm (ci|test|install)|git (checkout|show|fetch)/, s.name || s.uses);
  const restore = deploy.find((s) => s.id === 'restore');
  assert.equal(restore.if, "inputs.mode == 'rollback'");
  assert.equal(deploy.find((s) => String(s.uses).startsWith('actions/download-artifact@')).if, "inputs.mode == 'main'");
});
