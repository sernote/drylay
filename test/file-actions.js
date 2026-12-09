'use strict';
// Files the CLI writes on request: calibrate --apply/-o, backtest --mark, case record, case new and -o. Every probe runs
// the real command line in its own process, from a working directory away from the files. Run: node test/file-actions.js
// A fault is injected with a preload module that wraps the fs functions the command uses, so the product carries no hook.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const cliFile = path.join(repo, 'cli.js');
const OBS_NODE = path.join(repo, 'examples', 'observed-node.json');
const temp = (t) => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-files-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const mkdir = (...parts) => { const dir = path.join(...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };
const bytes = (file) => fs.readFileSync(file);
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const mode = (file) => fs.statSync(file).mode & 0o777;
const tree = (dir) => Object.fromEntries(fs.readdirSync(dir).sort().map((name) => [name, bytes(path.join(dir, name))]));

/* ---------- the command line in a child process ---------- */

// Fault plan for the preload: {op: 'write' | 'rename' | 'link', match, nth, intrude?: {name: text}, watch?}. The nth write
// (or rename or hard link onto a path) whose base name contains match fails: a write leaves half of its bytes and throws
// ENOSPC, a rename throws EIO, a link throws EPERM as on a file system without hard links. intrude writes foreign files beside the failing path first, a foreign file replacing an existing name
// with a new inode. watch names a directory: the first moment case.json exists there, the preload logs every file in it.
// noOwnerIds removes process.getuid and process.getgid, as on a platform without POSIX user and group ids.
// modes names a log file: at exit the preload writes [base name, permissions right after open] for every file opened.
const PRELOAD = `'use strict';
const fs = require('fs'), path = require('path');
const plan = JSON.parse(process.env.DRYLAY_TEST_FS || '{}');
if (plan.noOwnerIds) for (const name of ['getuid', 'getgid']) Object.defineProperty(process, name, { value: undefined, configurable: true, writable: true });
const raw = { open: fs.openSync, write: fs.writeSync, writeFile: fs.writeFileSync, rename: fs.renameSync, link: fs.linkSync, close: fs.closeSync };
const fds = new Map(), opened = [];
if (plan.modes) process.on('exit', () => raw.writeFile(plan.modes, JSON.stringify(opened)));
let count = 0, watched = false;
const nameOf = (target) => (typeof target === 'number' ? fds.get(target) : target == null ? undefined : String(target));
const hits = (op, target) => { const name = nameOf(target); return plan.op === op && name !== undefined && path.basename(name).includes(plan.match || '') && ++count === (plan.nth || 1); };
function intrude(target) {
  const dir = path.dirname(nameOf(target));
  for (const [name, text] of Object.entries(plan.intrude || {})) {
    const foreign = path.join(dir, '.foreign-' + name);
    raw.writeFile(foreign, text); raw.rename(foreign, path.join(dir, name));
  }
}
function observe() {
  if (!plan.watch || watched || !fs.existsSync(path.join(plan.watch, 'case.json'))) return;
  watched = true;
  const files = Object.fromEntries(fs.readdirSync(plan.watch).sort().map((n) => [n, fs.readFileSync(path.join(plan.watch, n), 'base64')]));
  raw.writeFile(plan.log, JSON.stringify(files));
}
const fault = (code) => Object.assign(new Error(code + ': injected by the test'), { code });
function half(write, target, data) { const b = Buffer.from(data); write(target, b.subarray(0, b.length >> 1)); }
fs.openSync = function (file, ...rest) {
  const fd = raw.open.call(fs, file, ...rest); fds.set(fd, String(file));
  if (plan.modes) opened.push([path.basename(String(file)), fs.fstatSync(fd).mode & 0o7777]);
  observe(); return fd;
};
fs.closeSync = function (fd) { try { return raw.close.call(fs, fd); } finally { fds.delete(fd); observe(); } };
fs.writeSync = function (fd, data, ...rest) {
  if (hits('write', fd)) { intrude(fd); half((f, b) => raw.write.call(fs, f, b), fd, data); throw fault('ENOSPC'); }
  const r = raw.write.call(fs, fd, data, ...rest); observe(); return r;
};
fs.writeFileSync = function (file, data, ...rest) {
  if (hits('write', file)) { intrude(file); half((f, b) => raw.writeFile.call(fs, f, b, ...rest), file, data); throw fault('ENOSPC'); }
  const r = raw.writeFile.call(fs, file, data, ...rest); observe(); return r;
};
fs.renameSync = function (from, to) {
  if (hits('rename', to)) { intrude(to); throw fault('EIO'); }
  const r = raw.rename.call(fs, from, to); observe(); return r;
};
fs.linkSync = function (from, to) {
  if (hits('link', to)) throw fault('EPERM');
  const r = raw.link.call(fs, from, to); observe(); return r;
};
`;
let preloadFile;
function preload() {
  if (!preloadFile) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-preload-'));
    process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    preloadFile = path.join(dir, 'fault.js'); fs.writeFileSync(preloadFile, PRELOAD);
  }
  return preloadFile;
}

// One CLI run from cwd in English with an explicit umask; fault is the preload plan or null.
function argvFor(args, umask, fault) {
  const node = [...(fault ? ['-r', preload()] : []), cliFile, ...args.map(String)];
  return ['/bin/sh', ['-c', `umask ${umask} && exec "$0" "$@"`, process.execPath, ...node]];
}
const env = (fault) => ({ ...process.env, DRYLAY_LANG: 'en', DRYLAY_TEST_FS: fault ? JSON.stringify(fault) : '' });
function cli(cwd, args, { umask = '022', fault = null } = {}) {
  const [cmd, argv] = argvFor(args, umask, fault);
  const r = spawnSync(cmd, argv, { cwd, encoding: 'utf8', env: env(fault) });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
function cliAsync(cwd, args, { umask = '022' } = {}) {
  const [cmd, argv] = argvFor(args, umask, null);
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { cwd, env: env(null), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.on('close', (status) => resolve({ status, out, err }));
  });
}
const ok = (r, label) => assert.equal(r.status, 0, `${label}: ${r.out}${r.err}`);
const failed = (r, label) => assert.notEqual(r.status, 0, `${label} should fail: ${r.out}`);

/* ---------- inputs ---------- */

const EMBEDDED = [{ t: 0, prompt: 900, out: 40, prefix: 0 }, { t: 2, prompt: 1200, out: 80, prefix: 0 }];
// The replay scenario with its trace path relative to the file, plus a second client whose requests are embedded.
function tracedScenario(dir, trace = '../traces/trace.jsonl') {
  const g = json(path.join(repo, 'scenarios', 'replay.json'));
  g.nodes[0].trace = trace;
  g.nodes.push({ id: 'inline', type: 'source', name: 'Inline', x: 0, y: 200, p: {}, trace: EMBEDDED });
  g.edges.push({ from: 'inline', to: 'n2' });
  mkdir(dir, 'traces'); fs.copyFileSync(path.join(repo, 'examples', 'trace.jsonl'), path.join(dir, 'traces', 'trace.jsonl'));
  const file = path.join(mkdir(dir, 'plans'), 'scenario.json');
  fs.writeFileSync(file, JSON.stringify(g, null, 2) + '\n');
  return file;
}
function gateway(dir, name = 'model.json') {
  const file = path.join(dir, name); fs.copyFileSync(path.join(repo, 'scenarios', 'gateway.json'), file); return file;
}
// A small case whose scenario is the stock gateway, quick enough to record.
function quickCase(dir) {
  const caseDir = mkdir(dir, 'case');
  gateway(caseDir, 'scenario.json');
  fs.writeFileSync(path.join(caseDir, 'case.json'), JSON.stringify({ title: 'T', question: 'Q?', scenario: 'scenario.json', run: { duration: '30', warmup: '0', seeds: 1 },
    variants: { a: { label: 'A', set: [] }, b: { label: 'B', set: ['@router.strategy=rr'] } }, claims: [] }, null, 1) + '\n');
  return caseDir;
}

/* ---------- the document a command writes ---------- */

test('calibrate --apply in place changes only the fitted fields, keeps the trace path and embedded rows, and runs from another cwd', (t) => {
  const dir = temp(t), away = mkdir(dir, 'away'), file = tracedScenario(dir), before = json(file);
  const traceBytes = bytes(path.join(dir, 'traces', 'trace.jsonl'));
  const r = cli(away, ['calibrate', '--obs', OBS_NODE, '--apply', file, '--json']); ok(r, 'calibrate');
  const fitted = JSON.parse(r.out).fitted, after = json(file);
  assert.equal(after.basis, 'calibrated');
  assert.match(after.basisNote, /^Calibrated on \d{4}-\d{2}-\d{2} using observed-node\.json$/);
  assert.equal(after.nodes[0].trace, '../traces/trace.jsonl', 'the trace path is kept as written');
  assert.deepEqual(after.nodes.find((n) => n.id === 'inline').trace, EMBEDDED, 'embedded requests stay in the document');
  for (const [i, node] of after.nodes.entries()) {
    const old = before.nodes[i];
    assert.deepEqual({ ...node, p: {} }, { ...old, p: {} }, node.id);
    for (const key of Object.keys(node.p)) {
      if (node.type === 'llm' && ['decodeTps', 'batchPenalty', 'maxBatchedTokens', 'prefillTps'].includes(key)) assert.equal(node.p[key], fitted[key], `${node.id}.${key}`);
      else if (key in old.p) assert.deepEqual(node.p[key], old.p[key], `${node.id}.${key}`);
    }
  }
  assert.deepEqual(after.edges, before.edges);
  assert.deepEqual(bytes(path.join(dir, 'traces', 'trace.jsonl')), traceBytes);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['scenario.json'], 'no leftover beside the document');
  ok(cli(mkdir(dir, 'elsewhere'), ['run', file, '--seeds', '1', '--json']), 'the calibrated document runs from another cwd');
});

// v0.1 writes the trace path as the source document had it. Read from the new file, the same relative path names a trace
// beside the new file, so a copy runs only where that path leads to the trace. Rewriting the path on export would be a
// separate change of the exchange format or of the CLI.
test('calibrate -o into another directory keeps the trace path verbatim, also for a missing private trace, and leaves the source', (t) => {
  const dir = temp(t), away = mkdir(dir, 'away'), file = tracedScenario(dir), source = bytes(file);
  const out = path.join(mkdir(dir, 'deep', 'er'), 'fitted.json');
  ok(cli(away, ['calibrate', '--obs', OBS_NODE, '--apply', file, '-o', out]), 'calibrate -o');
  assert.deepEqual(bytes(file), source);
  const doc = json(out);
  assert.equal(doc.nodes[0].trace, '../traces/trace.jsonl');
  assert.deepEqual(doc.nodes.find((n) => n.id === 'inline').trace, EMBEDDED);
  failed(cli(away, ['run', out, '--seeds', '1']), 'the copy reads ../traces beside itself, which does not exist');
  mkdir(dir, 'deep', 'traces'); fs.copyFileSync(path.join(dir, 'traces', 'trace.jsonl'), path.join(dir, 'deep', 'traces', 'trace.jsonl'));
  ok(cli(away, ['run', out, '--seeds', '1', '--json']), 'with the same relative path to the trace the copy runs');

  const secret = tracedScenario(mkdir(dir, 'secret'), '../private/missing.jsonl'), secretBytes = bytes(secret), copy = path.join(away, 'copy.json');
  ok(cli(away, ['calibrate', '--obs', OBS_NODE, '--apply', secret, '-o', copy, '--json']), 'calibrate with an unreadable private trace');
  const node = json(copy).nodes[0];
  assert.equal(node.trace, '../private/missing.jsonl');
  assert.equal('traceFile' in node, false);
  assert.deepEqual(bytes(secret), secretBytes);
});

test('backtest --mark that is refused leaves the scenario bytes as they were', (t) => {
  const dir = temp(t), file = gateway(dir), obs = path.join(dir, 'bad.json');
  ok(cli(dir, ['calibrate', '--obs', OBS_NODE, '--apply', file]), 'calibrate');
  fs.writeFileSync(obs, JSON.stringify({ metrics: { ttft95: 0.00000001 } }));
  const before = bytes(file);
  const r = cli(mkdir(dir, 'away'), ['backtest', file, '--obs', obs, '--mark', '--duration', '30', '--warmup', '0', '--seeds', '1', '--json']); ok(r, 'backtest');
  assert.match(JSON.parse(r.out).mark, /^Validation skipped/);
  assert.deepEqual(bytes(file), before);
});

/* ---------- a failed write leaves the previous document; the same command then succeeds ---------- */

// Each writing command against an existing document: the probe makes the write or the final rename fail.
const WRITERS = [
  { name: 'calibrate --apply', setup: (dir) => gateway(dir), argv: (file) => ['calibrate', '--obs', OBS_NODE, '--apply', file],
    done: (file) => json(file).basis === 'calibrated' },
  { name: 'calibrate --apply -o onto an existing file', setup: (dir) => { gateway(dir, 'source.json'); return gateway(dir, 'out.json'); },
    argv: (file) => ['calibrate', '--obs', OBS_NODE, '--apply', path.join(path.dirname(file), 'source.json'), '-o', file], done: (file) => json(file).basis === 'calibrated' },
  { name: 'backtest --mark', setup: (dir) => { const f = gateway(dir); fs.writeFileSync(path.join(dir, 'obs.json'), JSON.stringify({ metrics: { ttft95: 0.149, okShare: 100 } })); ok(cli(dir, ['calibrate', '--obs', OBS_NODE, '--apply', f]), 'calibrate'); return f; },
    argv: (file) => ['backtest', file, '--obs', path.join(path.dirname(file), 'obs.json'), '--seeds', '1', '--duration', '120', '--mark'], done: (file) => json(file).basis === 'validated' },
  { name: 'case record', setup: (dir) => path.join(quickCase(dir), 'case.json'), argv: (file) => ['case', 'record', path.dirname(file)],
    done: (file) => Boolean(json(file).golden) },
  { name: '-o onto an existing file', setup: (dir) => { const f = path.join(dir, 'report.txt'); fs.writeFileSync(f, 'previous report\n'); return f; },
    argv: (file) => ['check', path.join(repo, 'scenarios', 'gateway.json'), '-o', file], done: (file) => /^# Check: /.test(fs.readFileSync(file, 'utf8')) },
];

for (const w of WRITERS) {
  test(`${w.name}: a failed write or rename keeps the previous bytes, leaves no temporary file, and a repeat succeeds`, (t) => {
    const dir = temp(t), file = w.setup(dir), away = mkdir(dir, 'away');
    const before = bytes(file), beside = fs.readdirSync(path.dirname(file)).sort();
    for (const op of ['write', 'rename']) {
      const r = cli(away, w.argv(file), { fault: { op, match: path.basename(file) } });
      failed(r, `${w.name} with a failing ${op}`);
      assert.deepEqual(bytes(file), before, `${op}: the document is unchanged`);
      assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), beside, `${op}: nothing left beside the document`);
    }
    ok(cli(away, w.argv(file)), `${w.name} repeated`);
    assert.ok(w.done(file), `${w.name} wrote its result`);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), beside);
  });
}

/* ---------- which file is written and with which permissions ---------- */

test('a symbolic link is followed: the target is rewritten in its own directory and the link stays', (t) => {
  const dir = temp(t), models = mkdir(dir, 'models'), links = mkdir(dir, 'links'), target = gateway(models);
  const link = path.join(links, 'linked.json'); fs.symlinkSync(path.join('..', 'models', 'model.json'), link);
  fs.chmodSync(target, 0o640);
  const r = cli(links, ['calibrate', '--obs', OBS_NODE, '--apply', link, '--json'], { fault: { op: 'rename', match: 'model.json' } });
  failed(r, 'a failing rename of the target');
  assert.deepEqual(fs.readdirSync(models), ['model.json'], 'the temporary file was beside the target and is gone');
  assert.deepEqual(fs.readdirSync(links), ['linked.json']);
  ok(cli(links, ['calibrate', '--obs', OBS_NODE, '--apply', link, '--json'], { umask: '077' }), 'calibrate through the link');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readlinkSync(link), path.join('..', 'models', 'model.json'));
  assert.equal(json(target).basis, 'calibrated');
  assert.equal(mode(target), 0o640, 'the existing permissions, not the umask');
  assert.deepEqual(fs.readdirSync(models), ['model.json']);
});

test('a document with two hard links is rewritten through its inode: both names show the new content', (t) => {
  const dir = temp(t), target = gateway(dir), other = path.join(mkdir(dir, 'other'), 'another-name.json');
  fs.linkSync(target, other); fs.chmodSync(target, 0o600);
  const inode = fs.statSync(target).ino;
  ok(cli(mkdir(dir, 'away'), ['calibrate', '--obs', OBS_NODE, '--apply', other, '--json'], { umask: '077' }), 'calibrate');
  assert.equal(fs.statSync(target).ino, inode);
  assert.equal(fs.statSync(other).ino, inode);
  assert.equal(json(target).basis, 'calibrated');
  assert.deepEqual(bytes(target), bytes(other));
  assert.equal(mode(target), 0o600);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['away', 'model.json', 'other']);
});

test('an existing 0600 document keeps 0600; a new output file gets the permissions the umask allows', (t) => {
  const dir = temp(t), away = mkdir(dir, 'away'), file = gateway(dir); fs.chmodSync(file, 0o600);
  ok(cli(away, ['calibrate', '--obs', OBS_NODE, '--apply', file], { umask: '022' }), 'calibrate');
  assert.equal(mode(file), 0o600);
  for (const [umask, want] of [['077', 0o600], ['022', 0o644], ['027', 0o640]]) {
    const out = path.join(away, `fit-${umask}.json`), report = path.join(away, `report-${umask}.txt`);
    ok(cli(away, ['calibrate', '--obs', OBS_NODE, '--apply', file, '-o', out], { umask }), `calibrate -o with umask ${umask}`);
    ok(cli(away, ['check', file, '-o', report], { umask }), `-o with umask ${umask}`);
    assert.equal(mode(out), want, out); assert.equal(mode(report), want, report);
  }
});

test('a temporary file for an existing private document has the private permissions from the moment it is opened', (t) => {
  const dir = temp(t), away = mkdir(dir, 'away'), file = gateway(dir), report = path.join(dir, 'report.txt'), log = path.join(away, 'modes.json');
  fs.writeFileSync(report, 'previous report\n');
  for (const f of [file, report]) fs.chmodSync(f, 0o600);
  for (const [target, argv] of [[file, ['calibrate', '--obs', OBS_NODE, '--apply', file]], [report, ['check', file, '-o', report]]]) {
    ok(cli(away, argv, { umask: '022', fault: { modes: log } }), argv[0]);
    const temporary = json(log).filter(([name]) => name.startsWith(`.${path.basename(target)}.`) && name.endsWith('.tmp'));
    assert.equal(temporary.length, 1, `one temporary file for ${target}: ${JSON.stringify(json(log))}`);
    assert.equal(temporary[0][1], 0o600, 'no wider permissions before fchmod');
    assert.equal(mode(target), 0o600);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['away', 'model.json', 'report.txt']);
});

test('a document the owner may write but not read (0200) is still replaced', (t) => {
  const dir = temp(t), report = path.join(dir, 'report.txt');
  fs.writeFileSync(report, 'previous report\n'); fs.chmodSync(report, 0o200);
  ok(cli(dir, ['check', path.join(repo, 'scenarios', 'gateway.json'), '-o', 'report.txt']), '-o onto a write-only file');
  assert.equal(mode(report), 0o200);
  fs.chmodSync(report, 0o600);
  assert.match(fs.readFileSync(report, 'utf8'), /^# Check: /);
  assert.deepEqual(fs.readdirSync(dir), ['report.txt']);
});

// The superuser writes a read-only file, and a platform without POSIX permissions has no such file: the probe needs both.
const READ_ONLY = { skip: typeof process.getuid !== 'function' || process.getuid() === 0 ? 'needs an ordinary user on a POSIX system' : false };
test('a read-only document, directly or through a link, is refused like a direct write: EACCES, exit 1, nothing changes', READ_ONLY, (t) => {
  const dir = temp(t), reports = mkdir(dir, 'reports'), models = mkdir(dir, 'models'), links = mkdir(dir, 'links'), away = mkdir(dir, 'away');
  const report = path.join(reports, 'protected.txt'); fs.writeFileSync(report, 'original report\n');
  const model = gateway(models), link = path.join(links, 'linked.json'); fs.symlinkSync(path.join('..', 'models', 'model.json'), link);
  const linked = gateway(models, 'shared.json'), other = path.join(links, 'another-name.json'); fs.linkSync(linked, other);
  for (const f of [report, model, linked]) fs.chmodSync(f, 0o444);
  const RUNS = [
    { cwd: reports, named: 'protected.txt', file: report, argv: ['check', path.join(repo, 'scenarios', 'gateway.json'), '-o', 'protected.txt'] },
    { cwd: away, named: model, file: model, argv: ['calibrate', '--obs', OBS_NODE, '--apply', model] },
    { cwd: away, named: link, file: model, argv: ['calibrate', '--obs', OBS_NODE, '--apply', link] },
    { cwd: away, named: other, file: linked, argv: ['calibrate', '--obs', OBS_NODE, '--apply', other] },
  ];
  for (const run of RUNS) {
    const dirs = [reports, models, links], snapshot = () => ({
      file: fs.statSync(run.file), dirs: dirs.map((d) => [fs.readdirSync(d).sort(), fs.statSync(d).mtimeMs]) });
    const before = snapshot(), content = bytes(run.file);
    const r = cli(run.cwd, run.argv);
    assert.equal(r.status, 1, `${run.named}: ${r.out}${r.err}`);
    assert.equal(r.out, '');
    assert.ok(r.err.includes(`Error: EACCES: permission denied, open '${run.named}'`), r.err);
    const after = snapshot();
    assert.deepEqual(bytes(run.file), content, `${run.named}: the bytes stay`);
    for (const key of ['ino', 'mode', 'mtimeMs', 'nlink']) assert.equal(after.file[key], before.file[key], `${run.named}: ${key}`);
    assert.deepEqual(after.dirs, before.dirs, `${run.named}: no entry and no change in the directories`);
  }
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('without POSIX user and group ids an existing document is still replaced and keeps its permissions', (t) => {
  const dir = temp(t), away = mkdir(dir, 'away'), file = gateway(dir), report = path.join(dir, 'report.txt');
  fs.chmodSync(file, 0o640); fs.writeFileSync(report, 'previous report\n'); fs.chmodSync(report, 0o600);
  const plan = { noOwnerIds: true };
  ok(cli(away, ['calibrate', '--obs', OBS_NODE, '--apply', file], { fault: plan, umask: '077' }), 'calibrate --apply');
  assert.equal(json(file).basis, 'calibrated');
  assert.equal(mode(file), 0o640);
  ok(cli(away, ['check', file, '-o', report], { fault: plan }), '-o onto an existing file');
  assert.match(fs.readFileSync(report, 'utf8'), /^# Check: /);
  assert.equal(mode(report), 0o600);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['away', 'model.json', 'report.txt']);
});

test('concurrent replacements of one document leave one complete document and no temporary file', async (t) => {
  const dir = temp(t), file = gateway(dir), away = mkdir(dir, 'away');
  const runs = await Promise.all(Array.from({ length: 6 }, () => cliAsync(away, ['calibrate', '--obs', OBS_NODE, '--apply', file])));
  for (const r of runs) ok(r, 'calibrate');
  assert.equal(json(file).basis, 'calibrated');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['away', 'model.json']);
});

/* ---------- case new publishes a complete case or nothing ---------- */

const CASE_FILES = ['README.md', 'case.json', 'scenario.json'];

test('case new from another cwd writes three files from the installed template; an occupied path is refused untouched', (t) => {
  const dir = temp(t), away = mkdir(dir, 'away'), target = path.join(dir, 'fresh');
  const r = cli(away, ['case', 'new', target], { umask: '077' }); ok(r, 'case new');
  assert.equal(r.out, `Created ${target} with scenario.json, case.json and README.md. Edit the question, variants and claims. Then run case run and case record.\n`);
  assert.deepEqual(fs.readdirSync(target).sort(), CASE_FILES);
  assert.deepEqual(json(path.join(target, 'scenario.json')).nodes.map((n) => n.id), json(path.join(repo, 'scenarios', 'gateway.json')).nodes.map((n) => n.id));
  assert.equal(json(path.join(target, 'case.json')).scenario, 'scenario.json');
  // The README is a document: it names the CLI as from the root of a checkout, never by the path this run used.
  assert.ok(fs.readFileSync(path.join(target, 'README.md'), 'utf8').endsWith(`Run: \`node cli.js case run ${target}\`\n`));
  for (const name of CASE_FILES) assert.equal(mode(path.join(target, name)), 0o600, name);
  ok(cli(away, ['case', 'run', target, '--json']), 'the new case runs');

  const files = tree(target);
  const again = cli(away, ['case', 'new', target]);
  assert.equal(again.status, 2);
  assert.equal(again.err, `Error: Directory ${target} already exists\n`);
  assert.deepEqual(tree(target), files, 'a repeat changes no byte');
  const occupied = path.join(dir, 'occupied'); fs.writeFileSync(occupied, 'mine');
  assert.equal(cli(away, ['case', 'new', occupied]).status, 2);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'mine');
});

test('simultaneous case new for one directory: exactly one succeeds and the case is complete', async (t) => {
  const dir = temp(t), target = path.join(dir, 'race');
  const runs = await Promise.all(Array.from({ length: 8 }, () => cliAsync(dir, ['case', 'new', target], { umask: '077' })));
  assert.deepEqual(runs.map((r) => r.status).sort(), [0, 2, 2, 2, 2, 2, 2, 2], runs.map((r) => r.err).join(''));
  for (const r of runs.filter((x) => x.status)) assert.equal(r.err, `Error: Directory ${target} already exists\n`);
  assert.deepEqual(fs.readdirSync(target).sort(), CASE_FILES);
  assert.equal(json(path.join(target, 'case.json')).scenario, 'scenario.json');
  json(path.join(target, 'scenario.json'));
});

test('case.json appears last, when the other two files are complete', (t) => {
  const dir = temp(t), target = path.join(dir, 'watched'), log = path.join(dir, 'seen.json');
  ok(cli(dir, ['case', 'new', target], { fault: { watch: target, log } }), 'case new');
  const seen = Object.fromEntries(Object.entries(json(log)).map(([n, b64]) => [n, Buffer.from(b64, 'base64')]));
  assert.deepEqual(seen, tree(target), 'at the moment case.json exists the directory holds the final three files');
});

test('case new that fails on any write removes what it created, including new parents, and a repeat succeeds', (t) => {
  const dir = temp(t), away = mkdir(dir, 'away'), target = path.join(dir, 'new', 'parents', 'case');
  for (const nth of [1, 2, 3]) {
    failed(cli(away, ['case', 'new', target], { fault: { op: 'write', match: '', nth } }), `failing write ${nth}`);
    assert.deepEqual(fs.readdirSync(dir), ['away'], `write ${nth}: no partial case and no new parent`);
  }
  failed(cli(away, ['case', 'new', target], { fault: { op: 'rename', match: 'case.json' } }), 'failing publication of case.json');
  assert.deepEqual(fs.readdirSync(dir), ['away']);
  ok(cli(away, ['case', 'new', target]), 'case new repeated');
  assert.deepEqual(fs.readdirSync(target).sort(), CASE_FILES);
});

test('a failed case new removes only its own files: a foreign file in the directory, or one put in place of its own, stays', (t) => {
  const dir = temp(t), target = path.join(dir, 'case');
  failed(cli(dir, ['case', 'new', target], { fault: { op: 'write', match: '', nth: 2, intrude: { 'notes.txt': 'theirs' } } }), 'failing write');
  assert.deepEqual(tree(target), { 'notes.txt': Buffer.from('theirs') }, 'the foreign file and its directory stay; our file is gone');
  fs.rmSync(target, { recursive: true });
  failed(cli(dir, ['case', 'new', target], { fault: { op: 'write', match: '', nth: 2, intrude: { 'scenario.json': 'theirs' } } }), 'failing write after a swap');
  assert.deepEqual(Object.keys(tree(target)), ['scenario.json']);
  assert.equal(fs.readFileSync(path.join(target, 'scenario.json'), 'utf8'), 'theirs', 'a file with our name but not our inode stays');
});

/* ---------- init -o creates a new file and replaces one only with --force ---------- */

const TEMPLATE = spawnSync(process.execPath, [cliFile, 'init', 'gateway'], { encoding: 'utf8' }).stdout;
const EDITED = '{"my": "edited platform"}\n';

test('init -o writes the template to a new file from another cwd and refuses an existing one untouched, in both languages', (t) => {
  const dir = temp(t), away = mkdir(dir, 'away'), file = path.join(dir, 'platform.json');
  const r = cli(away, ['init', 'gateway', '-o', file]); ok(r, 'init');
  assert.equal(r.out, `Wrote ${file}\n`);
  assert.equal(fs.readFileSync(file, 'utf8'), TEMPLATE, 'the file holds what init prints');
  fs.writeFileSync(file, EDITED);
  const again = cli(away, ['init', 'gateway', '-o', file]);
  assert.deepEqual([again.status, again.out], [2, '']);
  assert.equal(again.err, `Error: ${file} already exists. Choose another file name, or add --force to replace it with the template.\n`);
  const ru = spawnSync(process.execPath, [cliFile, 'init', 'rag', '--out', file], { cwd: away, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'ru' } });
  assert.equal(ru.status, 2);
  assert.match(ru.stderr, /^Ошибка: .*уже есть.*--force/);
  assert.equal(fs.readFileSync(file, 'utf8'), EDITED, 'an edited scenario survives a repeated init');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['away', 'platform.json'], 'and no temporary file stays');
});

test('init -o refuses a link, a dangling link and a directory at the path, and changes none of them', (t) => {
  const dir = temp(t), target = path.join(dir, 'target.json'), link = path.join(dir, 'link.json'), dangling = path.join(dir, 'dangling.json'), folder = mkdir(dir, 'folder');
  fs.writeFileSync(target, EDITED); fs.symlinkSync(target, link); fs.symlinkSync(path.join(dir, 'missing.json'), dangling);
  for (const out of [link, dangling, folder]) {
    const r = cli(dir, ['init', 'gateway', '-o', out]);
    assert.equal(r.status, 2, out);
    assert.match(r.err, /already exists/, out);
  }
  assert.equal(fs.readFileSync(target, 'utf8'), EDITED);
  assert.equal(fs.readlinkSync(dangling), path.join(dir, 'missing.json'));
  assert.equal(fs.existsSync(path.join(dir, 'missing.json')), false, 'a dangling link is not followed to create its target');
  assert.deepEqual(fs.readdirSync(folder), []);
});

test('init -o --force replaces an existing file with the template, keeping its permissions; --force needs -o and belongs to init', (t) => {
  const dir = temp(t), file = path.join(dir, 'platform.json');
  fs.writeFileSync(file, EDITED); fs.chmodSync(file, 0o600);
  const r = cli(dir, ['init', 'agent', '-o', file, '--force']); ok(r, 'init --force');
  assert.equal(fs.readFileSync(file, 'utf8'), spawnSync(process.execPath, [cliFile, 'init', 'agent'], { encoding: 'utf8' }).stdout);
  assert.equal(mode(file), 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['platform.json']);
  const alone = cli(dir, ['init', 'agent', '--force']);
  assert.deepEqual([alone.status, alone.out, alone.err], [2, '', 'Error: --force replaces the file named by -o. Add -o <file>, or drop --force to print the template.\n']);
  const other = cli(dir, ['run', file, '--force', '-o', path.join(dir, 'x.json')]);
  assert.deepEqual([other.status, other.err], [2, 'Error: Flag --force does not apply to run. Supported commands: init, skill install\n']);
});

test('simultaneous init -o for one new file: exactly one writes it, completely', async (t) => {
  const dir = temp(t), file = path.join(dir, 'race.json');
  const runs = await Promise.all(Array.from({ length: 8 }, () => cliAsync(dir, ['init', 'day', '-o', file])));
  assert.deepEqual(runs.map((r) => r.status).sort(), [0, 2, 2, 2, 2, 2, 2, 2], runs.map((r) => r.err).join(''));
  assert.equal(fs.readFileSync(file, 'utf8'), spawnSync(process.execPath, [cliFile, 'init', 'day'], { encoding: 'utf8' }).stdout);
  assert.deepEqual(fs.readdirSync(dir), ['race.json']);
});

test('init -o that fails while writing leaves neither the file nor a temporary one, and a repeat succeeds', (t) => {
  const dir = temp(t), file = path.join(dir, 'platform.json');
  failed(cli(dir, ['init', 'gateway', '-o', file], { fault: { op: 'write', match: 'platform.json' } }), 'failing write');
  assert.deepEqual(fs.readdirSync(dir), []);
  ok(cli(dir, ['init', 'gateway', '-o', file]), 'init repeated');
  assert.equal(fs.readFileSync(file, 'utf8'), TEMPLATE);
});

test('init -o on a file system without hard links still creates the file once, and still refuses a taken path', (t) => {
  const dir = temp(t), file = path.join(dir, 'platform.json'), noLinks = { op: 'link', match: 'platform.json' };
  ok(cli(dir, ['init', 'gateway', '-o', file], { fault: noLinks }), 'init without links');
  assert.equal(fs.readFileSync(file, 'utf8'), TEMPLATE);
  assert.deepEqual(fs.readdirSync(dir), ['platform.json'], 'no temporary file stays');
  fs.writeFileSync(file, EDITED);
  assert.equal(cli(dir, ['init', 'gateway', '-o', file], { fault: noLinks }).status, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), EDITED);
});

test('the file actions module ships in the package and the suite runs with npm test', () => {
  const pkg = json(path.join(repo, 'package.json'));
  assert.ok(pkg.files.includes('cli/'));
  assert.ok(fs.existsSync(path.join(repo, 'cli', 'file-actions.js')));
  assert.equal(pkg.scripts.test, 'node test/run.js');
  const suites = require('node:child_process').execFileSync(process.execPath, [path.join(repo, 'test', 'run.js'), '--list'], { encoding: 'utf8' });
  assert.ok(suites.split('\n').includes('file-actions'), 'npm test runs this suite');
});

test('GuideLLM observations survive output path aliases and allow in-place scenario calibration', (t) => {
  const dir = temp(t), scenario = gateway(dir), observations = path.join(dir, 'benchmarks.json');
  const bytes = JSON.stringify({ benchmarks: [{ metrics: { request_concurrency: { total: { mean: 1, max: 1 } },
    inter_token_latency_ms: { successful: { mean: 20, count: 40 } } } }] });
  fs.writeFileSync(observations, bytes);
  const hard = path.join(dir, 'hard.json'), soft = path.join(dir, 'soft.json');
  fs.linkSync(observations, hard); fs.symlinkSync(observations, soft);
  for (const args of [['-o', observations], ['--apply', scenario, '-o', soft], ['--apply', scenario, '-o', hard], ['--apply', hard]]) {
    const r = cli(dir, ['calibrate', '--obs', observations, ...args]);
    assert.equal(r.status, 2, r.err); assert.match(r.err, /output.*input/i);
    assert.equal(fs.readFileSync(observations, 'utf8'), bytes);
    assert.equal(fs.readFileSync(hard, 'utf8'), bytes);
  }
  ok(cli(dir, ['calibrate', '--obs', observations, '--apply', scenario, '-o', scenario]), 'in-place calibration');
  assert.equal(json(scenario).basis, 'calibrated');
});

test('vLLM output collisions fail before marking a scenario or replacing source measurements', (t) => {
  const dir = temp(t), scenario = gateway(dir), observations = path.join(dir, 'window.json');
  ok(cli(dir, ['calibrate', '--obs', OBS_NODE, '--apply', scenario]), 'calibrate');
  const original = fs.readFileSync(scenario), hard = path.join(dir, 'hard.json'), soft = path.join(dir, 'soft.json');
  const rate = JSON.parse(cli(dir, ['run', scenario, '--duration', '60', '--seeds', '1', '--json']).out).mean.tokPerSec;
  const bytes = JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [{
    metric: { __name__: 'vllm:generation_tokens_total' }, values: [[1000, '0'], [1060, String(Math.round(60 * rate))]],
  }] } });
  fs.writeFileSync(observations, bytes);
  fs.linkSync(observations, hard); fs.symlinkSync(scenario, soft);
  for (const [file, args] of [[scenario, ['-o', observations]], [scenario, ['--mark', '-o', hard]],
    [scenario, ['--mark', '-o', soft]], [hard, ['--mark']]]) {
    const r = cli(dir, ['backtest', file, '--obs', observations, '--seeds', '1', ...args]);
    assert.equal(r.status, 2, r.err); assert.match(r.err, /output.*input/i);
    assert.deepEqual(fs.readFileSync(scenario), original);
    assert.equal(fs.readFileSync(observations, 'utf8'), bytes);
  }
  const report = path.join(dir, 'comparison.json');
  ok(cli(dir, ['backtest', scenario, '--obs', observations, '--seeds', '1', '--mark', '--json', '-o', report]), 'mark and report');
  assert.equal(json(scenario).basis, 'validated');
  assert.equal(json(report).command, 'backtest');
});
