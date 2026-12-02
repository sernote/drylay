/* Unit test of the CLI compatibility meter (test/compat-cli.js): node test/compat.js
   Every negative probe runs in memory or in a temporary folder. */
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const C = require('./compat-cli.js');

let n = 0; const failed = [];
const report = (name, e) => { if (e) { failed.push(name); console.log('FAIL ' + name + '\n' + String(e.stack || e).split('\n').slice(0, 12).join('\n')); } else { n++; console.log('ok  ' + name); } };
const ok = (name, f) => { try { f(); report(name); } catch (e) { report(name, e); } };
const pending = [];
const okAsync = (name, f) => pending.push(async () => { try { await f(); report(name); } catch (e) { report(name, e); } });

const ARGV = ['run', 'scenarios/gateway.json', '--seed', '1', '--seeds', '3', '--duration', '120', '--warmup', '0', '--json'];
const RUN = { id: 'run:gateway', argv: ARGV, input: 'scenarios/gateway.json' };
const result = (over = {}) => ({
  exit: 0, stderr: '', files: {},
  stdout: JSON.stringify({ command: 'run', warnings: [], runs: [{ arr: 891, ttft95: 0.304 }, { arr: 932, ttft95: 0.31 }], errors: null }, null, 1) + '\n',
  ...over,
});
const withTtft = (v) => result({ stdout: result().stdout.replace('"ttft95": 0.304', `"ttft95": ${v}`) });
const none = () => null;
const targets = (d) => d.map((x) => x.target);

ok('identical results give no discrepancy', () => {
  assert.deepStrictEqual(C.compareCase(RUN, result(), result(), none), []);
});

ok('a changed ttft95 is reported at its JSON Pointer with both values', () => {
  const d = C.compareCase(RUN, result(), withTtft(0.4), none);
  assert.deepStrictEqual(d, [{ id: 'run:gateway', argv: ARGV, input: 'scenarios/gateway.json', target: 'stdout#/runs/0/ttft95', old: 0.304, new: 0.4 }]);
});

ok('JSON comparison keeps null and error fields', () => {
  const b = result({ stdout: JSON.stringify({ errors: null, x: 1 }) }), c = result({ stdout: JSON.stringify({ errors: 0, x: 1 }) });
  assert.deepStrictEqual(targets(C.compareCase(RUN, b, c, none)), ['stdout#/errors']);
});

const jsonDiff = (a, b) => C.compareCase(RUN, result({ stdout: JSON.stringify(a) }), result({ stdout: JSON.stringify(b) }), none).map((x) => [x.target, x.old, x.new]);

ok('an added field keeps the leaf change of a shared key next to it', () => {
  assert.deepStrictEqual(jsonDiff({ report: { a: 1 } }, { report: { a: 2, b: 3 } }), [['stdout#/report/a', 1, 2], ['stdout#/report/b', C.ABSENT, 3]]);
  assert.deepStrictEqual(jsonDiff({ report: { a: 1, b: 3 } }, { report: { a: 2 } }), [['stdout#/report/a', 1, 2], ['stdout#/report/b', 3, C.ABSENT]]);
});

ok('a longer or shorter array keeps the leaf changes of shared indices', () => {
  assert.deepStrictEqual(jsonDiff({ r: [1, 2] }, { r: [1, 3, 4] }), [['stdout#/r/1', 2, 3], ['stdout#/r/2', C.ABSENT, 4]]);
  assert.deepStrictEqual(jsonDiff({ r: [5, 2, 4] }, { r: [1, 2] }), [['stdout#/r/0', 5, 1], ['stdout#/r/2', 4, C.ABSENT]]);
});

ok('an absent field differs from null', () => {
  assert.deepStrictEqual(jsonDiff({ a: null }, {}), [['stdout#/a', null, C.ABSENT]]);
  assert.deepStrictEqual(jsonDiff({}, { a: null }), [['stdout#/a', C.ABSENT, null]]);
  assert.deepStrictEqual(jsonDiff({ a: { x: 1 } }, { a: [1] }), [['stdout#/a', { x: 1 }, [1]]], 'a type change is reported at its own place');
});

ok('JSON Pointer escapes ~ and /', () => {
  const b = result({ stdout: JSON.stringify({ 'a/b~c': 1 }) }), c = result({ stdout: JSON.stringify({ 'a/b~c': 2 }) });
  assert.deepStrictEqual(targets(C.compareCase(RUN, b, c, none)), ['stdout#/a~1b~0c']);
});

ok('text stdout, stderr and exit code are compared as exact values', () => {
  const text = { id: 'schema', argv: ['schema'], input: null };
  assert.deepStrictEqual(C.compareCase(text, result({ stdout: '# a\n' }), result({ stdout: '# a \n' }), none).map((x) => [x.target, x.old, x.new]), [['stdout', '# a\n', '# a \n']]);
  assert.deepStrictEqual(targets(C.compareCase(RUN, result(), result({ stderr: 'warn\n' }), none)), ['stderr']);
  assert.deepStrictEqual(C.compareCase(RUN, result(), result({ exit: 2 }), none).filter((x) => x.target === 'exit').map((x) => [x.old, x.new]), [[0, 2]]);
});

ok('an extra written file is reported by relative path, absence is null', () => {
  const d = C.compareCase(RUN, result(), result({ files: { 'out.json': '{}\n' } }), none);
  assert.deepStrictEqual(d.map((x) => [x.target, x.old, x.new]), [['out.json', null, '{}\n']]);
  const pre = (p) => (p === 'scenarios/gateway.json' ? 'old\n' : null);
  const e = C.compareCase(RUN, result({ files: { 'scenarios/gateway.json': 'new\n' } }), result(), pre);
  assert.deepStrictEqual(e.map((x) => [x.target, x.old, x.new]), [['scenarios/gateway.json', 'new\n', 'old\n']], 'an unchanged side keeps the fixture content');
});

ok('the date in basisNote and golden.recorded is normalized only in that field after a format check', () => {
  const scen = '{\n "basis": "calibrated",\n "basisNote": "Calibrated on 2026-12-01 using observed-node.json"\n}';
  assert.strictEqual(C.normalizeDates(scen), scen.replace('2026-12-01', '<date>'));
  const kase = JSON.stringify({ golden: { recorded: '2026-12-02', a: { ttft95: 1 } } }, null, 1);
  assert.strictEqual(C.normalizeDates(kase), kase.replace('2026-12-02', '<date>'));
  const elsewhere = JSON.stringify({ basisNote: 'Calibrated on 2026-12-01 using x', title: 'since 2026-12-01' });
  assert.strictEqual(C.normalizeDates(elsewhere), elsewhere, 'the same date outside the approved field keeps the file untouched');
  const bad = JSON.stringify({ golden: { recorded: 'yesterday' } });
  assert.strictEqual(C.normalizeDates(bad), bad, 'an unexpected format is not normalized');
  const other = JSON.stringify({ when: '2026-12-01' });
  assert.strictEqual(C.normalizeDates(other), other);
});

ok('only the known temporary prefix of a case path is replaced, keeping the tail and order', () => {
  const root = path.join(os.tmpdir(), 'drylay-compat-x', 'tree');
  const out = JSON.stringify({ ok: true, cases: [{ case: path.join(root, 'cases', 'b') }, { case: path.join(root, 'cases', 'a') }, { case: '/elsewhere/cases/c' }] });
  const j = JSON.parse(C.normalizeCasePaths(out, root));
  assert.deepStrictEqual(j.cases.map((x) => x.case), ['<drylay>/cases/b', '<drylay>/cases/a', '/elsewhere/cases/c']);
});

/* ---------- exceptions list ---------- */
const entry = (over = {}) => ({ id: 'gw-ttft', against: 'snapshot', argv: ARGV, input: 'scenarios/gateway.json', target: 'stdout#/runs/0/ttft95', old: 0.304, new: 0.4, pr: '#1', reason: 'intentional', ...over });
const loadErr = (list) => { try { C.loadExceptions(JSON.stringify(list), 'list'); } catch (e) { return e; } return null; };

ok('the loader accepts an empty list and an exact entry', () => {
  assert.deepStrictEqual(C.loadExceptions('[]', 'list'), []);
  assert.strictEqual(C.loadExceptions(JSON.stringify([entry()]), 'list').length, 1);
});

ok('the loader rejects loose entries with code 2', () => {
  const { old, ...noOld } = entry();
  const { against, ...noScope } = entry();
  for (const [why, list] of [['not an array', {}], ['no old', [noOld]], ['no against', [noScope]], ['unknown scope', [entry({ against: 'main' })]],
    ['pattern target', [entry({ target: 'stdout#/runs/*/ttft95' })]], ['regex field', [{ ...entry(), regex: 'ttft.*' }]], ['ignore field', [{ ...entry(), ignore: true }]],
    ['duplicate id', [entry(), entry({ target: 'stdout#/runs/1/ttft95' })]], ['old equals new', [entry({ new: 0.304 })]], ['argv not strings', [entry({ argv: 'run' })]],
    ['absolute input', [entry({ input: '/tmp/x.json' })]], ['empty reason', [entry({ reason: '' })]], ['bad target', [entry({ target: 'stdout/runs' })]]]) {
    const e = loadErr(list);
    assert(e && e.code === 2, why);
  }
  assert.throws(() => C.loadExceptions('{', 'list'), (e) => e.code === 2, 'invalid JSON');
});

const disc = (over = {}) => ({ id: 'run:gateway', argv: ARGV, input: 'scenarios/gateway.json', target: 'stdout#/runs/0/ttft95', old: 0.304, new: 0.4, ...over });

ok('an exact entry clears exactly one discrepancy', () => {
  const r = C.applyExceptions([disc(), disc({ target: 'stdout#/runs/1/ttft95', old: 0.31, new: 0.5 })], [entry()], { against: 'snapshot', baseEntries: [] });
  assert.deepStrictEqual(r.remaining.map((x) => x.target), ['stdout#/runs/1/ttft95']);
  assert.deepStrictEqual(r.applied.map((x) => x.id), ['gw-ttft']);
  assert.deepStrictEqual(r.stale, []);
});

ok('an entry with another old value, a parent pointer or another scope does not clear it', () => {
  for (const e of [entry({ old: 0.3 }), entry({ target: 'stdout#/runs/0' }), entry({ against: 'pr-base' })]) {
    const r = C.applyExceptions([disc()], [e], { against: 'snapshot', baseEntries: [] });
    assert.strictEqual(r.remaining.length, 1, JSON.stringify(e));
  }
  const parent = C.applyExceptions([disc()], [entry({ target: 'stdout#/runs/0', old: { arr: 891, ttft95: 0.304 }, new: { arr: 891, ttft95: 0.4 } })], { against: 'snapshot', baseEntries: [] });
  assert.strictEqual(parent.remaining.length, 1);
  assert.strictEqual(parent.stale.length, 1, 'the unmatched parent entry is itself an error');
  assert.match(parent.stale[0].why, /descendant/);
});

ok('a container entry cannot waive an unrelated change next to an added field', () => {
  const ext = { id: 'json', argv: ['json', '--json'], input: null };
  const d = C.compareCase(ext, result({ stdout: '{"report":{"a":1}}' }), result({ stdout: '{"report":{"a":2,"b":3}}' }), none);
  const container = { ...entry({ argv: ext.argv, input: null, target: 'stdout#/report', old: { a: 1 }, new: { a: 2, b: 3 } }) };
  const r = C.applyExceptions(d, [container], { against: 'snapshot', baseEntries: [] });
  assert.deepStrictEqual(r.remaining.map((x) => x.target), ['stdout#/report/a', 'stdout#/report/b']);
  assert.match(r.stale[0].why, /descendant/);
  const added = entry({ id: 'b', argv: ext.argv, input: null, target: 'stdout#/report/b', old: C.ABSENT_JSON, new: 3 });
  const only = C.applyExceptions(d, C.loadExceptions(JSON.stringify([added]), 'list'), { against: 'snapshot', baseEntries: [] });
  assert.deepStrictEqual([only.remaining.map((x) => x.target), only.applied.map((x) => x.id)], [['stdout#/report/a'], ['b']], 'an exact added-field entry waives only that field');
  const asNull = C.loadExceptions(JSON.stringify([{ ...added, old: null }]), 'list');
  assert.strictEqual(C.applyExceptions(d, asNull, { against: 'snapshot', baseEntries: [] }).remaining.length, 2, 'null does not stand for absent');
});

ok('bytes that are not valid UTF-8 stay distinct and their difference cannot be waived', () => {
  const b80 = result({ stdout: Buffer.from([0x61, 0x80, 0x0a]) }), b81 = result({ stdout: Buffer.from([0x61, 0x81, 0x0a]) });
  assert.deepStrictEqual(C.compareCase(RUN, b80, result({ stdout: Buffer.from([0x61, 0x80, 0x0a]) }), none), [], 'identical bytes are equal');
  const d = C.compareCase(RUN, b80, b81, none);
  assert.deepStrictEqual(d.map((x) => [x.target, x.malformed]), [['stdout', true]]);
  const f = C.compareCase(RUN, result({ files: { 'x.bin': Buffer.from([0x80]) } }), result({ files: { 'x.bin': Buffer.from([0x81]) } }), none);
  assert.deepStrictEqual(f.map((x) => [x.target, x.malformed]), [['x.bin', true]]);
  const e = C.compareCase(RUN, result({ stderr: Buffer.from([0x80]) }), result({ stderr: Buffer.from([0x81]) }), none);
  assert.deepStrictEqual(e.map((x) => [x.target, x.malformed]), [['stderr', true]]);
  const lossy = Buffer.from([0x80]).toString('utf8');
  const tries = [entry({ target: 'stdout', old: lossy, new: lossy + ' ' }), entry({ target: 'stdout', old: 'a' + lossy + '\n', new: 'a' + lossy + '\n ' })];
  for (const t of tries) assert.strictEqual(C.applyExceptions(d, [t], { against: 'snapshot', baseEntries: [] }).remaining.length, 1);
  const exact = entry({ target: 'x.bin', input: 'scenarios/gateway.json', old: f[0].old, new: f[0].new });
  assert.deepStrictEqual([exact.old, exact.new], [{ base64: 'gA==' }, { base64: 'gQ==' }]);
  assert.strictEqual(C.applyExceptions(f, [exact], { against: 'snapshot', baseEntries: [] }).remaining.length, 1, 'even an exact entry cannot waive it');
  assert.throws(() => C.loadExceptions(JSON.stringify([exact]), 'list'), (e) => e.code === 2, 'the loader rejects non-text file values');
});

/* Two successive intentional versions of one target: v0 (snapshot) → v1 (PR X) → v2 (PR Y). */
ok('v0→v1→v2: both mandatory comparisons pass, inherited pr-base entries are ignored', () => {
  const v = [0.304, 0.4, 0.5], d = (a, b) => [disc({ old: v[a], new: v[b] })];
  const snapX = entry({ id: 'snap', old: v[0], new: v[1], pr: 'X' }), prX = entry({ id: 'x', against: 'pr-base', old: v[0], new: v[1], pr: 'X' });
  const listX = [snapX, prX];
  // PR X: its base coincides with the snapshot; both runs are still separate and explicit.
  const xs = C.applyExceptions(d(0, 1), listX, { against: 'snapshot', baseEntries: [] });
  const xp = C.applyExceptions(d(0, 1), listX, { against: 'pr-base', baseEntries: [] });
  for (const r of [xs, xp]) assert.deepStrictEqual([r.remaining.length, r.stale.length], [0, 0]);
  // PR Y updates the accumulated snapshot entry and adds its own pr-base entry.
  const listY = [{ ...snapX, new: v[2], pr: 'Y' }, prX, entry({ id: 'y', against: 'pr-base', old: v[1], new: v[2], pr: 'Y' })];
  const ys = C.applyExceptions(d(0, 2), listY, { against: 'snapshot', baseEntries: [] });
  const yp = C.applyExceptions(d(1, 2), listY, { against: 'pr-base', baseEntries: listX });
  for (const r of [ys, yp]) assert.deepStrictEqual([r.remaining.length, r.stale.length], [0, 0]);
  assert.deepStrictEqual(yp.applied.map((x) => x.id), ['y']);
});

ok('stale entries fail: a snapshot entry not updated to v2, and a pr-base entry with no change', () => {
  const v = [0.304, 0.4, 0.5];
  const snapX = entry({ id: 'snap', old: v[0], new: v[1] });
  const ys = C.applyExceptions([disc({ old: v[0], new: v[2] })], [snapX], { against: 'snapshot', baseEntries: [] });
  assert.deepStrictEqual([ys.remaining.length, ys.stale.map((x) => x.id)], [1, ['snap']]);
  const back = C.applyExceptions([], [snapX], { against: 'snapshot', baseEntries: [] });
  assert.deepStrictEqual(back.stale.map((x) => x.id), ['snap'], 'a value back at v0 makes the snapshot entry stale');
  const added = entry({ id: 'new', against: 'pr-base' });
  assert.deepStrictEqual(C.applyExceptions([], [added], { against: 'pr-base', baseEntries: [] }).stale.map((x) => x.id), ['new']);
  const changed = { ...added, reason: 'edited' };
  assert.deepStrictEqual(C.applyExceptions([], [changed], { against: 'pr-base', baseEntries: [added] }).stale.map((x) => x.id), ['new'], 'an edited inherited entry is active again');
});

ok('the report shows the exceptions diff relative to the base', () => {
  const a = entry({ id: 'a' }), b = entry({ id: 'b', target: 'stderr', old: '', new: 'x' });
  assert.deepStrictEqual(C.diffExceptionLists([a], [{ ...a, reason: 'r2' }, b]), { added: ['b'], removed: [], changed: ['a'] });
});

ok('the arguments require an explicit --against', () => {
  assert.deepStrictEqual(C.parseArgs(['--base', 'v1', '--candidate', 'HEAD', '--against', 'pr-base']), { base: 'v1', candidate: 'HEAD', against: 'pr-base' });
  for (const argv of [['--base', 'a', '--candidate', 'b'], ['--base', 'a', '--candidate', 'b', '--against', 'main'], ['--base', 'a', '--against', 'snapshot'], ['--base', 'a', '--candidate', 'b', '--against', 'snapshot', '--x', '1']])
    assert.throws(() => C.parseArgs(argv), (e) => e.code === 2, argv.join(' '));
});

const BASE_SCENARIOS = ['agent', 'day', 'gateway', 'rag', 'replay'];
const BASE_CASES = ['agent-session-affinity', 'agent-tight-cache', 'classifier-frees-capacity', 'percentiles-keep-outcomes', 'replica-prefix-cache', 'stream-speed-limit', 'timestamp-in-prompt'];

ok('the matrix covers the five base scenarios, the seven base cases and the listed commands', () => {
  const m = C.buildMatrix(path.join(__dirname, '..')), ids = m.map((x) => x.id);
  assert.strictEqual(new Set(ids).size, ids.length, 'unique ids');
  for (const s of BASE_SCENARIOS) assert(ids.includes('run:' + s), s);
  for (const c of BASE_CASES) assert(ids.includes('case-run:' + c), c);
  const argvs = m.flatMap((x) => (x.steps || [x]).map((s) => s.argv.join(' ')));
  for (const need of ['run scenarios/gateway.json --seed 1 --seeds 3 --duration 120 --warmup 0 --json', 'case check', 'case check --json', 'schema', 'init gateway -o', 'check scenarios/gateway.json',
    'compare ', 'sweep ', '--csv', 'capacity ', 'calibrate ', '--apply', 'backtest ', '--mark', 'case record', 'case new', '--bogus', ' -o result.json'])
    assert(argvs.some((a) => a.includes(need)), need);
  assert(m.some((x) => x.cwd === 'away' && x.normalize === 'casePaths'), 'case check from a foreign cwd');
  assert(m.some((x) => x.lang === 'ru' && x.argv && x.argv[0] === 'schema'), 'schema RU');
  assert(m.some((x) => x.kind === 'exports'), 'facade exports');
  assert(m.some((x) => x.expectExit === 1), 'a failing case');
  for (const id of ['run-unknown-type', 'check-unknown-type', 'calibrate-apply-unknown-type']) assert(ids.includes(id), id);
  for (const x of m) for (const s of x.steps || [x]) for (const a of s.argv) assert(!path.isAbsolute(a), `${x.id}: no absolute paths in argv`);
});

ok('a contributor fixture is discovered in the matrix and as a candidate-only input', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-compat-matrix-'));
  try {
    const src = path.join(__dirname, '..'), base = path.join(root, 'base'), cand = path.join(root, 'cand');
    for (const t of [base, cand]) for (const d of ['scenarios', 'cases']) fs.cpSync(path.join(src, d), path.join(t, d), { recursive: true });
    fs.copyFileSync(path.join(src, 'scenarios', 'gateway.json'), path.join(cand, 'scenarios', 'zz-extra.json'));
    fs.cpSync(path.join(src, 'cases', 'replica-prefix-cache'), path.join(cand, 'cases', 'zz-extra-case'), { recursive: true });
    const ids = C.buildMatrix(cand).map((x) => x.id);
    assert(ids.includes('run:zz-extra') && ids.includes('case-run:zz-extra-case'));
    assert.deepStrictEqual(C.buildAdded(base, cand).map((x) => x.id), ['added:run:zz-extra', 'added:case-run:zz-extra-case']);
    assert.deepStrictEqual(C.buildAdded(base, base), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* End-to-end negative control in a temporary folder on a tiny synthetic CLI, independent of the Drylay layout and wording. */
const FAKE_CLI = (variant) => `const fs = require('fs'), a = process.argv.slice(2), V = ${variant};
if (a[0] === 'text') console.log('hello');
else if (a[0] === 'json') console.log(JSON.stringify({ report: V ? { a: 2, b: 3 } : { a: 1 }, list: V ? [1, 3, 4] : [1, 2] }, null, 1));
else if (a[0] === 'write') fs.writeFileSync(a[2], 'out ' + V + '\\n');
else if (a[0] === 'bytes') process.stdout.write(Buffer.from([0x61, V ? 0x81 : 0x80, 0x0a]));
else { console.error('Error: unknown ' + a[0]); process.exit(2); }
`;
okAsync('runSide on synthetic trees passes identical copies and reports every injected drift exactly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-compat-test-'));
  try {
    const make = (name, variant) => { const d = path.join(root, name); fs.mkdirSync(path.join(d, 'scenarios'), { recursive: true }); fs.writeFileSync(path.join(d, 'cli.js'), FAKE_CLI(variant)); fs.writeFileSync(path.join(d, 'scenarios', 'in.json'), '{}\n'); return d; };
    const a = make('a', 0), b = make('b', 0), c = make('c', 1);
    const matrix = [{ id: 'text', argv: ['text'], input: null }, { id: 'json', argv: ['json', '--json'], input: null }, { id: 'write', argv: ['write', '-o', 'out.txt'], input: null },
      { id: 'bytes', argv: ['bytes'], input: null }, { id: 'bad', argv: ['nope'], input: null }];
    const inputs = path.join(root, 'inputs'); C.copyInputs(a, inputs);
    const run = (tree) => C.runSide(tree, matrix, { inputs, work: path.join(root, 'work-' + path.basename(tree)) });
    const [ra, rb, rc] = [await run(a), await run(b), await run(c)];
    const pre = C.fixtureReader(inputs);
    assert.deepStrictEqual(C.compareSides(matrix, ra, rb, pre), []);
    const d = C.compareSides(matrix, ra, rc, pre);
    assert.deepStrictEqual(d.map((x) => [x.id, x.target, x.old, x.new]).filter((x) => x[0] !== 'bytes'), [
      ['json', 'stdout#/list/1', 2, 3], ['json', 'stdout#/list/2', C.ABSENT, 4], ['json', 'stdout#/report/a', 1, 2], ['json', 'stdout#/report/b', C.ABSENT, 3],
      ['write', 'out.txt', 'out 0\n', 'out 1\n']]);
    assert.deepStrictEqual(d.filter((x) => x.id === 'bytes').map((x) => [x.target, x.malformed]), [['stdout', true]]);
    assert(ra.get('write')[0].files['out.txt'], 'a written file is recorded');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

(async () => {
  for (const f of pending) await f();
  console.log(`\n${n} compatibility meter tests passed` + (failed.length ? `, ${failed.length} failed: ${failed.join('; ')}` : ''));
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exit(1); });
