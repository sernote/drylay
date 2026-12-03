'use strict';
// The measurement contract of test/scale.js, checked in memory and with a few short real processes. No revision is
// archived and nothing is timed for a verdict here: the slow comparison runs only when it is asked for.
//   node test/scale-contract.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const S = require('./scale.js');

const repo = path.join(__dirname, '..');
let passed = 0, failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✔ ${name}`); }
  catch (e) { failed++; console.log(`✖ ${name}\n  ${String(e.message).split('\n').join('\n  ')}`); }
};

test('the inputs are the same bytes on every call and change with the generator seed', () => {
  const a = S.inputs(), b = S.inputs(), other = S.inputs({ seed: 2 });
  assert.deepEqual([...a.keys()], [...b.keys()]);
  for (const [rel, bytes] of a) assert.ok(bytes.equals(b.get(rel)), `${rel} is generated identically`);
  const traces = [...a.keys()].filter((rel) => rel.endsWith('.jsonl'));
  assert.ok(traces.length >= 3, 'three trace sizes');
  for (const rel of traces) assert.ok(!a.get(rel).equals(other.get(rel)), `${rel} follows the seed`);
});

test('every trace length is a prefix of the next, covers the common window and sits in the same scenario', () => {
  const files = S.inputs(), traces = [...files.keys()].filter((rel) => rel.endsWith('.jsonl'));
  for (let i = 1; i < traces.length; i++) {
    const short = files.get(traces[i - 1]), long = files.get(traces[i]);
    assert.ok(long.length > short.length && long.subarray(0, short.length).equals(short), `${traces[i - 1]} is the first part of ${traces[i]}`);
  }
  // Sorted, the shortest trace reaches past the 120 s window, so every length replays the same requests in it.
  const times = String(files.get(traces[0])).trim().split('\n').map((l) => JSON.parse(l).t);
  assert.ok(Math.max(...times) > 120, `the shortest trace lasts past the window: ${Math.max(...times)} s`);
  assert.ok(times.some((t, i) => i && t < times[i - 1]), 'the rows are not in time order, so a reader sorts them');
  const scenarios = traces.map((rel) => JSON.parse(files.get(`replay-${/trace-(\d+)/.exec(rel)[1]}.json`)));
  for (const g of scenarios) g.nodes[0].trace = '<trace>';
  for (const g of scenarios.slice(1)) assert.deepEqual(g, scenarios[0], 'the scenarios differ only in the name of the trace file');
});

test('each configuration moves one axis from the reference of its own family and nothing else', () => {
  const configs = S.plan(), byId = new Map(configs.map((c) => [c.id, c]));
  // What each axis may change against its family reference; the command, the traffic model and every other key stay.
  const allowed = { graph: ['nodes', 'edges'], trace: ['traceRows', 'traceBytes'], seeds: ['seeds'], variants: ['variants'], duration: ['duration'] };
  const members = new Map();
  for (const c of configs) {
    const ref = byId.get(c.pairedWith);
    assert.ok(ref, `${c.id} names its family reference`);
    assert.equal(ref.pairedWith, ref.id, `${c.id}: the reference ${ref.id} is its own reference`);
    if (c.id === ref.id) continue;
    assert.ok(allowed[c.axis], `${c.id} has a known axis`);
    assert.equal(ref.axis === 'reference' || ref.axis === c.axis, true, `${c.id} is paired within its family`);
    const moved = Object.keys(c.shape).filter((k) => c.shape[k] !== ref.shape[k]);
    assert.ok(moved.length >= 1, `${c.id} differs from ${ref.id}`);
    assert.deepEqual(moved.filter((k) => !allowed[c.axis].includes(k)), [], `${c.id} moves only its ${c.axis} axis against ${ref.id}`);
    assert.deepEqual(Object.keys(c.shape).sort(), Object.keys(ref.shape).sort(), `${c.id} describes the same keys as ${ref.id}`);
    members.set(c.axis, (members.get(c.axis) || 0) + 1);
  }
  for (const axis of Object.keys(allowed)) assert.ok(members.get(axis) >= 2, `${axis} has at least two sizes beyond its reference`);
  // Every trace size runs the same graph with the same traffic model, window, seeds and variants: only the file grows.
  const traces = configs.filter((c) => c.shape.traffic === 'trace');
  assert.ok(traces.length >= 3, 'three trace sizes');
  for (const k of ['nodes', 'edges', 'command', 'traffic', 'seeds', 'variants', 'duration']) assert.equal(new Set(traces.map((c) => c.shape[k])).size, 1, `every trace size has the same ${k}`);
  assert.equal(new Set(traces.map((c) => c.shape.traceRows)).size, traces.length, 'each trace size has its own number of rows');
  assert.equal(new Set(configs.map((c) => c.id)).size, configs.length, 'configuration ids are unique');
});

test('every generated scenario passes check in the current CLI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-contract-'));
  try {
    S.writeInputs(dir, S.inputs());
    for (const rel of [...S.inputs().keys()].filter((r) => r.endsWith('.json'))) {
      const r = spawnSync(process.execPath, [path.join(repo, 'cli.js'), 'check', rel], { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 0, `check ${rel}: ${r.stdout}${r.stderr}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a statistic needs exactly five measured samples', () => {
  assert.deepEqual(S.stats([5, 1, 3, 2, 4]), { n: 5, median: 3, min: 1, max: 5, spread: 4 / 3 });
  assert.throws(() => S.stats([1, 2, 3, 4]), /five/);
  assert.throws(() => S.stats([1, 2, 3, 4, 5, 6]), /five/);
});

const side = (ms, hash = 'h1', rssKb = [100, 100, 100, 100, 100]) => ({ warmup: { ms: 1, rssKb: 100, sha256: hash }, ms, rssKb, sha256: Array(5).fill(hash) });
test('a candidate is slower only when its range lies above the base range', () => {
  const v = S.judge(side([100, 101, 102, 103, 104]), side([110, 111, 112, 113, 114]));
  assert.equal(v.time, 'slower');
  assert.equal(v.outcome, 'same');
  assert.equal(S.judge(side([110, 111, 112, 113, 114]), side([100, 101, 102, 103, 104])).time, 'faster');
  assert.equal(S.judge(side([100, 105, 110, 115, 120]), side([104, 108, 112, 116, 125])).time, 'within-noise');
});

test('a wide spread is labelled noisy', () => {
  assert.equal(S.judge(side([100, 101, 102, 103, 104]), side([110, 111, 112, 113, 114])).noisy, false);
  assert.equal(S.judge(side([60, 100, 101, 102, 160]), side([100, 101, 102, 103, 104])).noisy, true);
});

test('a different result hash is drift, a hash that changes within one revision is instability', () => {
  assert.equal(S.judge(side([1, 1, 1, 1, 1], 'h1'), side([1, 1, 1, 1, 1], 'h2')).outcome, 'differs');
  const shaky = side([1, 1, 1, 1, 1]);
  shaky.sha256 = ['h1', 'h1', 'h2', 'h1', 'h1'];
  assert.equal(S.judge(side([1, 1, 1, 1, 1]), shaky).outcome, 'unstable-candidate');
  const warm = side([1, 1, 1, 1, 1]);
  warm.warmup.sha256 = 'h0';
  assert.equal(S.judge(warm, side([1, 1, 1, 1, 1])).outcome, 'unstable-base');
});

test('an approval turns a difference into approved only for its result and both exact hashes', () => {
  const approved = [{ id: 'reference', base: 'h1', candidate: 'h2', reason: 'why' }];
  const differs = () => ({ outcome: 'differs' });
  let v = differs();
  assert.equal(S.approve(v, 'reference', 'h1', 'h2', approved), null);
  assert.deepEqual(v, { outcome: 'approved', approval: 'why' });
  for (const [id, base, candidate] of [['graph-2', 'h1', 'h2'], ['reference', 'h0', 'h2'], ['reference', 'h1', 'h3']]) {
    v = differs();
    assert.deepEqual(S.approve(v, id, base, candidate, approved), { id, base, candidate }, `${id} ${base} → ${candidate} stays drift`);
    assert.equal(v.outcome, 'differs');
  }
  for (const outcome of ['same', 'unstable-candidate', 'exit-base']) {
    v = { outcome };
    assert.equal(S.approve(v, 'reference', 'h1', 'h2', approved), null);
    assert.equal(v.outcome, outcome, `${outcome} is never approved`);
  }
});

test('a sample that exits with an error is reported as such, never compared', () => {
  const failing = side([1, 1, 1, 1, 1]);
  failing.exit = [0, 0, 2, 0, 0];
  assert.equal(S.judge(side([1, 1, 1, 1, 1]), failing).outcome, 'exit-candidate');
  const warm = side([1, 1, 1, 1, 1]);
  warm.warmup.exit = 1;
  assert.equal(S.judge(warm, side([1, 1, 1, 1, 1])).outcome, 'exit-base');
});

test('a process ended by a signal is a failed sample, never an empty success', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-contract-'));
  try {
    const killed = S.measure({ cwd: dir, probe: S.probe(dir), argv: ['-e', 'process.kill(process.pid, "SIGTERM")'] });
    assert.equal(killed.signal, 'SIGTERM');
    assert.notEqual(killed.exit, 0, 'a signal is not a zero exit');
    const ok = S.measure({ cwd: dir, probe: S.probe(dir), argv: ['-e', '0'] });
    assert.deepEqual([ok.exit, ok.signal], [0, null], 'a normal end keeps its zero exit');
    // Two killed samples with the same empty output must not compare as the same result.
    const sideOf = (r) => ({ warmup: r, ms: Array(5).fill(r.ms), rssKb: Array(5).fill(r.rssKb), sha256: Array(5).fill(r.sha256), exit: Array(5).fill(r.exit), signal: Array(5).fill(r.signal) });
    assert.equal(S.judge(sideOf(ok), sideOf(killed)).outcome, 'exit-candidate');
    assert.equal(S.judge(sideOf(killed), sideOf(ok)).outcome, 'exit-base');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a sample without a finite wall time or peak RSS is unmeasured, not compared', () => {
  const noRss = side([1, 1, 1, 1, 1]);
  noRss.rssKb = [100, 100, null, 100, 100];
  assert.equal(S.judge(side([1, 1, 1, 1, 1]), noRss).outcome, 'unmeasured-candidate');
  const noTime = side([1, 1, NaN, 1, 1]);
  assert.equal(S.judge(noTime, side([1, 1, 1, 1, 1])).outcome, 'unmeasured-base');
});

test('a report names no local path', () => {
  const tmp = fs.realpathSync(os.tmpdir());
  assert.deepEqual(S.leaks('{"node":"v22"}', [tmp, repo]), []);
  assert.deepEqual(S.leaks(`{"x":"${tmp}/drylay-scale-1/inputs"}`, [tmp, repo]), [tmp]);
  assert.deepEqual(S.leaks(`see ${repo}/cli.js`, [tmp, repo]), [repo]);
  assert.deepEqual(S.leaks(`see ${os.homedir()}/x`, []), [os.homedir()], 'the home directory is always a leak');
});

test('a measured process reports its wall time, peak RSS, exit code and output hash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-contract-'));
  try {
    const probe = S.probe(dir);
    const workload = `
      const fs = require('node:fs');
      globalThis.keep = Buffer.alloc(64 << 20, 1);
      if (process.platform === 'linux' && fs.existsSync('/proc/self/status')) {
        // Registered after the probe, so this final high-water mark bounds what the probe observed.
        process.on('exit', () => fs.writeFileSync('child-status', fs.readFileSync('/proc/self/status')));
      }
      process.stdout.write('ok');
    `;
    const sample = S.measure({ cwd: dir, probe, argv: ['-e', workload] });
    assert.equal(sample.exit, 0);
    assert.equal(sample.sha256, require('node:crypto').createHash('sha256').update('ok').digest('hex'));
    assert.ok(sample.ms > 0);
    assert.ok(sample.rssKb >= 64 * 1024, 'the resident allocation contributes at least 64 MiB');
    const status = path.join(dir, 'child-status');
    if (fs.existsSync(status)) {
      const peak = /^VmHWM:\s+(\d+) kB$/m.exec(fs.readFileSync(status, 'utf8'));
      if (peak) assert.ok(sample.rssKb <= Number(peak[1]), `reported ${sample.rssKb} KiB exceeds the child peak of ${peak[1]} KiB`);
    }
    assert.equal(S.measure({ cwd: dir, probe, argv: ['-e', 'process.exit(3)'] }).exit, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the result hash of a JSON answer leaves out only the name of its scenario file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-contract-'));
  try {
    const probe = S.probe(dir), answer = (o) => S.measure({ cwd: dir, probe, argv: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(o, null, 1))})`] });
    const a = answer({ command: 'run', scenario: 'replay-1000.json', mean: { arr: 1 } }), b = answer({ command: 'run', scenario: 'replay-10000.json', mean: { arr: 1 } });
    const c = answer({ command: 'run', scenario: 'replay-1000.json', mean: { arr: 2 } });
    assert.notEqual(a.sha256, b.sha256, 'the bytes name different files');
    assert.equal(a.resultSha256, b.resultSha256, 'the numbers are the same');
    assert.notEqual(a.resultSha256, c.resultSha256, 'another number is another result');
    assert.equal(S.measure({ cwd: dir, probe, argv: ['-e', 'process.stdout.write("text")'] }).resultSha256, null, 'text has no result hash');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('within each revision every trace length must give the numbers of the shortest one', () => {
  const row = (id, base, candidate) => ({ id, axis: 'trace', pairedWith: 'trace-1000', base: { resultSha256: Array(5).fill(base) }, candidate: { resultSha256: Array(5).fill(candidate) } });
  assert.deepEqual(S.sameAcrossTraces([row('trace-1000', 'x', 'y'), row('trace-10000', 'x', 'y'), { id: 'reference', axis: 'reference' }]), { base: true, candidate: true });
  assert.deepEqual(S.sameAcrossTraces([row('trace-1000', 'x', 'y'), row('trace-10000', 'x', 'z')]), { base: true, candidate: false });
  const shaky = row('trace-10000', 'x', 'y');
  shaky.base.resultSha256[3] = 'w';
  assert.deepEqual(S.sameAcrossTraces([row('trace-1000', 'x', 'y'), shaky]), { base: false, candidate: true });
});

test('a finding names a confirmed effect only, by its family, with the smallest input that shows it', () => {
  const shape = (nodes) => ({ command: 'run', traffic: 'rps 8', nodes, edges: nodes - 1, traceRows: 0, traceBytes: 0, seeds: 1, variants: 1, duration: 120 });
  const row = (id, nodes, verdict, repeat) => ({ id, axis: id === 'reference' ? 'reference' : 'graph', pairedWith: 'reference', argv: ['run', `${id}.json`], shape: shape(nodes),
    verdict: { outcome: 'same', time: 'within-noise', rss: 'within-noise', timeRatio: 1, rssRatio: 1, ...verdict }, ...(repeat ? { repeat: { verdict: { outcome: 'same', time: 'within-noise', rss: 'within-noise', ...repeat } } } : {}) });
  const rows = [
    row('reference', 6, { time: 'slower', timeRatio: 1.3 }, { time: 'within-noise', timeRatio: 1.1 }),
    row('graph-99', 99, { time: 'slower', timeRatio: 1.2 }, { time: 'slower', timeRatio: 1.25 }),
    row('graph-27', 27, { time: 'slower', timeRatio: 1.4 }, { time: 'slower', timeRatio: 1.35 }),
    row('graph-2', 2, { outcome: 'differs' }),
  ];
  for (const r of rows) if (r.repeat) r.confirmed = { time: r.repeat.verdict.time === r.verdict.time, rss: false };
  const found = S.findings(rows);
  const slower = found.find((f) => f.includes('slower wall time'));
  assert.ok(slower && slower.includes('graph-27 ×1.400, ×1.350') && slower.includes('graph-99'), slower);
  assert.ok(!slower.includes('reference ×'), 'an effect the repeat does not show is not confirmed');
  assert.ok(slower.includes('smallest input with the effect: graph-27'), slower);
  assert.ok(found.some((f) => f.startsWith('graph-2: differs')), 'drift is a finding of its own');
  assert.deepEqual(S.findings([row('reference', 6, {})]), [], 'nothing to report');
});

test('the readable report shows both revisions, the command and one row per configuration', () => {
  const report = {
    command: 'node test/scale.js --base v1 --candidate HEAD',
    revisions: { base: { ref: 'v1', sha: 'a'.repeat(40), archiveSha256: 'b'.repeat(64) }, candidate: { ref: 'HEAD', sha: 'c'.repeat(40), archiveSha256: 'd'.repeat(64) } },
    environment: { node: 'v22.0.0', platform: 'darwin', arch: 'arm64', cpu: 'X', cpus: 8, memoryGiB: 16, release: '24.3.0' },
    inputs: { generatorSeed: 1, files: { 'g.json': { bytes: 10, sha256: 'e'.repeat(64) } } },
    cold: [
      { id: 'reference', axis: 'reference', pairedWith: 'reference', argv: ['run', 'g.json'], shape: { nodes: 6 }, base: side([1, 2, 3, 4, 5]), candidate: side([2, 3, 4, 5, 6]), verdict: S.judge(side([1, 2, 3, 4, 5]), side([2, 3, 4, 5, 6])) },
      { id: 'graph-27', axis: 'graph', pairedWith: 'reference', argv: ['run', 'f.json'], shape: { nodes: 27 }, base: side([4, 6, 6, 6, 8]), candidate: side([8, 9, 12, 13, 14]), verdict: S.judge(side([4, 6, 6, 6, 8]), side([8, 9, 12, 13, 14])) },
    ],
    warm: [],
    browser: null,
  };
  const md = S.markdown(report);
  for (const want of ['node test/scale.js --base v1 --candidate HEAD', 'a'.repeat(40), 'c'.repeat(40), 'graph-27', 'run g.json', 'v22.0.0']) assert.ok(md.includes(want), `the report shows ${want}`);
  // Each row names its family reference and how far each revision grew from it: base 6/3, candidate 12/4.
  const row = md.split('\n').find((l) => l.startsWith('| graph-27 '));
  assert.ok(row.includes('| reference | ×2.000 / ×3.000 |'), `the row pairs with its reference: ${row}`);
});

test('the inputs are written only inside their folder', () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-contract-')), dir = path.join(outer, 'inputs');
  try {
    for (const rel of ['../escape.json', 'traces/../../escape.json', path.join(outer, 'absolute.json'), '', '.']) {
      assert.throws(() => S.writeInputs(dir, new Map([[rel, Buffer.from('x')]])), /inside/, `${JSON.stringify(rel)} is refused`);
    }
    assert.deepEqual(fs.readdirSync(outer).filter((n) => n !== 'inputs'), [], 'nothing was written beside the folder');
    S.writeInputs(dir, new Map([['traces/t.jsonl', Buffer.from('ok')]]));
    assert.equal(fs.readFileSync(path.join(dir, 'traces', 't.jsonl'), 'utf8'), 'ok');
  } finally { fs.rmSync(outer, { recursive: true, force: true }); }
});

test('an evidence folder is claimed once: a second claim of the same path fails and leaves it as it was', () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-contract-'));
  try {
    const out = path.join(outer, 'nested', 'evidence');
    S.claim(out);
    fs.writeFileSync(path.join(out, 'scale-report.json'), 'first');
    assert.throws(() => S.claim(out), /already exists/);
    assert.equal(fs.readFileSync(path.join(out, 'scale-report.json'), 'utf8'), 'first', 'the first report stays');
    fs.writeFileSync(path.join(outer, 'file'), 'x');
    assert.throws(() => S.claim(path.join(outer, 'file')), /already exists/, 'a file in its place is not claimed');
    fs.symlinkSync(out, path.join(outer, 'link'));
    assert.throws(() => S.claim(path.join(outer, 'link')), /already exists/, 'a link in its place is not claimed');
  } finally { fs.rmSync(outer, { recursive: true, force: true }); }
});

// Every file under dir by its relative path with forward slashes, sorted.
const walk = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
  const r = rel ? `${rel}/${e.name}` : e.name;
  return e.isDirectory() ? walk(dir, r) : [r];
}).sort();
test('--out keeps the measured inputs, the report, the recipe and a checksum list of every file; a second run cannot reuse the folder', () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-contract-')), out = path.join(outer, 'evidence');
  const argv = [path.join(repo, 'test', 'scale.js'), '--base', 'HEAD', '--candidate', 'HEAD', '--only', 'graph-2', '--out', out];
  try {
    const r = spawnSync(process.execPath, argv, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `scale.js --out: ${r.stderr.slice(-2000)}`);
    const report = JSON.parse(fs.readFileSync(path.join(out, 'scale-report.json'), 'utf8'));
    // Each declared input is in inputs/ with the declared length and digest, recomputed here from the file itself.
    const declared = report.inputs.files, inputsDir = path.join(out, report.inputs.dir);
    assert.equal(report.inputs.dir, 'inputs');
    assert.deepEqual(walk(inputsDir), Object.keys(declared).sort(), 'exactly the declared inputs are kept');
    for (const [rel, f] of Object.entries(declared)) {
      const bytes = fs.readFileSync(path.join(inputsDir, rel));
      assert.equal(bytes.length, f.bytes, `${rel}: declared length`);
      assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), f.sha256, `${rel}: declared SHA-256`);
    }
    // SHA256SUMS, in the format of sha256sum -c and shasum -a 256 -c, lists every other file of the folder.
    const sums = fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => {
      const m = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(l);
      assert.ok(m, `a checksum line: ${l}`);
      return [m[2], m[1]];
    });
    assert.deepEqual(sums.map(([rel]) => rel).sort(), walk(out).filter((rel) => rel !== 'SHA256SUMS'), 'every file is listed once');
    for (const [rel, hash] of sums) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(out, rel))).digest('hex'), hash, `${rel} matches its checksum`);
    // The recipe names the resolved commits, never a moving ref, and the digest of the measuring script.
    const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    assert.equal(report.recipe.command, `node test/scale.js --base ${head} --candidate ${head} --only graph-2 --out <new-directory>`);
    assert.equal(report.recipe.scaleJsSha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(repo, 'test', 'scale.js'))).digest('hex'));
    assert.ok(fs.readFileSync(path.join(out, 'scale-report.md'), 'utf8').includes(report.recipe.command), 'the readable report shows the recipe');
    // A second run into the same folder is refused and changes nothing; nothing is written beside the folder.
    const before = walk(out).map((rel) => [rel, crypto.createHash('sha256').update(fs.readFileSync(path.join(out, rel))).digest('hex')]);
    const again = spawnSync(process.execPath, argv, { cwd: repo, encoding: 'utf8' });
    assert.equal(again.status, 2, 'a second run into the same folder is a usage error');
    assert.deepEqual(walk(out).map((rel) => [rel, crypto.createHash('sha256').update(fs.readFileSync(path.join(out, rel))).digest('hex')]), before, 'the first bundle is unchanged');
    assert.deepEqual(fs.readdirSync(outer), ['evidence'], 'nothing beside the folder');
  } finally { fs.rmSync(outer, { recursive: true, force: true }); }
});

console.log(failed ? `FAILED: ${failed} of ${failed + passed} scale contract checks.` : `OK: ${passed} scale contract checks.`);
process.exitCode = failed ? 1 : 0;
