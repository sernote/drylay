#!/usr/bin/env node
/* CLI compatibility meter: node test/compat-cli.js --base <commit-ish> --candidate <commit-ish> --against snapshot|pr-base
   Runs the same command matrix on `git archive` snapshots of both revisions with one Node, one locale and an identical
   layout of relative paths. Compares exit codes, stdout, stderr and written files. Exit 0: no unexplained difference.
   Exit 1: differences or stale exceptions. Exit 2: usage, harness or exceptions-list errors.
   Allowed differences live only in the candidate's test/compat-exceptions.json with the exact command, expected difference and rationale. */
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync, spawn } = require('child_process');
const { isDeepStrictEqual } = require('util');

class CompatError extends Error { constructor(message, code = 2) { super(message); this.code = code; } }
const fail = (message) => { throw new CompatError(message, 2); };

const SCOPES = ['snapshot', 'pr-base'];
// A JSON field or array element present on one side only. In the exceptions list it is written as {"$absent": true},
// which therefore cannot stand for a literal value; null always means a real null.
const ABSENT = Symbol('absent'), ABSENT_JSON = Object.freeze({ $absent: true });
const isAbsentJSON = (v) => isDeepStrictEqual(v, ABSENT_JSON);
// Streams and files are compared as bytes. Text is decoded only when it is valid UTF-8, so distinct bytes never merge.
const asBuf = (x) => (x == null ? null : Buffer.isBuffer(x) ? x : Buffer.from(String(x), 'utf8'));
const utf8 = (b) => { const s = b.toString('utf8'); return Buffer.from(s, 'utf8').equals(b) ? s : undefined; };
const sameBytes = (a, b) => (a === null || b === null ? a === b : a.equals(b));
const SNAPSHOT_ANCHORS = { 'run:gateway': [891, 932, 1013], 'run:replay': [313, 313, 313] };
const EXCEPTIONS_FILE = 'test/compat-exceptions.json';
const INPUT_DIRS = ['scenarios', 'cases', 'examples'];

/* ---------- arguments ---------- */
function parseArgs(argv) {
  const o = {}, allowed = { '--base': 'base', '--candidate': 'candidate', '--against': 'against' };
  for (let i = 0; i < argv.length; i++) {
    const key = allowed[argv[i]];
    if (!key) fail(`Unknown argument ${argv[i]}`);
    if (argv[i + 1] == null || argv[i + 1].startsWith('--')) fail(`${argv[i]} needs a value`);
    o[key] = argv[++i];
  }
  if (!o.base || !o.candidate || !o.against) fail('Usage: node test/compat-cli.js --base <commit-ish> --candidate <commit-ish> --against snapshot|pr-base');
  if (!SCOPES.includes(o.against)) fail(`--against must be one of ${SCOPES.join(', ')}`);
  return { base: o.base, candidate: o.candidate, against: o.against };
}

/* ---------- normalization of approved volatile fields ---------- */
const DAY = /\d{4}-\d{2}-\d{2}/g;
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z')) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;

// The date written by calibrate --apply / backtest --mark (basisNote) and by case record (golden.recorded).
// Replaced only when the field has the expected format and the date occurs nowhere else in the file.
function normalizeDates(text) {
  if (Buffer.isBuffer(text)) { const s = utf8(text); return s === undefined ? text : Buffer.from(normalizeDates(s), 'utf8'); }
  let j; try { j = JSON.parse(text); } catch { return text; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return text;
  const found = [];
  if (typeof j.basisNote === 'string') { const m = j.basisNote.match(DAY) || []; if (m.length === 1 && isDay(m[0])) found.push(m[0]); }
  if (j.golden && typeof j.golden === 'object' && typeof j.golden.recorded === 'string' && isDay(j.golden.recorded)) found.push(j.golden.recorded);
  let out = text;
  for (const d of new Set(found)) if (text.split(d).length - 1 === found.filter((x) => x === d).length) out = out.split(d).join('<date>');
  return out;
}

// case check from a foreign cwd reports bundled cases by absolute path. Replace only the known temporary tree prefix in /cases/*/case.
function normalizeCasePaths(stdout, tree) {
  if (Buffer.isBuffer(stdout)) { const s = utf8(stdout); return s === undefined ? stdout : Buffer.from(normalizeCasePaths(s, tree), 'utf8'); }
  let j; try { j = JSON.parse(stdout); } catch { return stdout; }
  if (!j || !Array.isArray(j.cases)) return stdout;
  const prefix = tree.endsWith(path.sep) ? tree : tree + path.sep;
  for (const c of j.cases) if (c && typeof c.case === 'string' && c.case.startsWith(prefix)) c.case = '<drylay>/' + c.case.slice(prefix.length).split(path.sep).join('/');
  return JSON.stringify(j, null, 1) + (stdout.endsWith('\n') ? '\n' : '');
}

/* ---------- comparison ---------- */
const esc = (k) => String(k).replace(/~/g, '~0').replace(/\//g, '~1');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => (a === ABSENT || b === ABSENT ? a === b : isDeepStrictEqual(a, b));
// Differences are reported at the deepest place: shared keys and indices are compared one by one, an added or removed
// key or element is reported at its own pointer with ABSENT on the missing side. Only a type change stays at its container.
function diffJSON(a, b, ptr, emit) {
  if (same(a, b)) return;
  const at = (o, k) => (Object.hasOwn(o, k) ? o[k] : ABSENT);
  if (isObj(a) && isObj(b)) { for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) diffJSON(at(a, k), at(b, k), ptr + '/' + esc(k), emit); return; }
  if (Array.isArray(a) && Array.isArray(b)) { for (let i = 0; i < Math.max(a.length, b.length); i++) diffJSON(i < a.length ? a[i] : ABSENT, i < b.length ? b[i] : ABSENT, ptr + '/' + i, emit); return; }
  emit(ptr, a, b);
}
const parse = (x) => { const s = Buffer.isBuffer(x) ? utf8(x) : x; if (s === undefined) return { ok: false }; try { return { ok: true, v: JSON.parse(s) }; } catch { return { ok: false }; } };

// One step of one case. b/k: {exit, stdout, stderr, files: {rel: content|null}, before?: {rel: content|null}}.
// pre(rel) gives the fixture content for a file neither result recorded.
// Streams and files are strings or Buffers; a file value null means the file is absent.
function compareCase(c, b, k, pre) {
  const out = [], push = (target, o, n, extra) => out.push({ id: c.id, argv: c.argv, input: c.input, target, old: o, new: n, ...extra });
  // Byte-exact comparison. A difference involving invalid UTF-8 is reported with base64 values and can never be waived.
  const bytes = (target, ob, nb) => {
    if (sameBytes(ob, nb)) return;
    const os = ob === null ? null : utf8(ob), ns = nb === null ? null : utf8(nb);
    if (os === undefined || ns === undefined) push(target, ob && { base64: ob.toString('base64') }, nb && { base64: nb.toString('base64') }, { malformed: true });
    else push(target, os, ns);
  };
  if (b.exit !== k.exit) push('exit', b.exit, k.exit);
  const asJson = c.json != null ? c.json : c.argv.includes('--json');
  const sb = asBuf(b.stdout), sk = asBuf(k.stdout);
  const jb = asJson ? parse(sb) : { ok: false }, jk = asJson ? parse(sk) : { ok: false };
  if (jb.ok && jk.ok) diffJSON(jb.v, jk.v, '', (p, o, n) => push('stdout#' + p, o, n));
  else bytes('stdout', sb, sk);
  bytes('stderr', asBuf(b.stderr), asBuf(k.stderr));
  const paths = [...new Set([...Object.keys(b.files || {}), ...Object.keys(k.files || {})])].sort();
  const valueOf = (side, other, p) => asBuf(p in (side.files || {}) ? side.files[p] : other.before && p in other.before ? other.before[p] : pre(p));
  for (const p of paths) bytes(p, valueOf(b, k, p), valueOf(k, b, p));
  return out;
}

function compareSides(matrix, rb, rc, pre) {
  const out = [];
  for (const c of matrix) {
    const steps = c.steps || [c], b = rb.get(c.id), k = rc.get(c.id);
    steps.forEach((s, i) => out.push(...compareCase({ id: c.steps ? `${c.id}#${i + 1}` : c.id, argv: s.argv, input: c.input, json: s.json }, b[i], k[i], pre)));
  }
  return out;
}

/* ---------- exceptions list ---------- */
const KEYS = ['id', 'against', 'argv', 'input', 'target', 'old', 'new', 'pr', 'reason'];
const RESERVED = /^(exit|stdout|stderr)(\/|$)/;
function validTarget(t) {
  if (typeof t !== 'string' || !t || /[*?[\]]/.test(t)) return false;
  if (t === 'exit' || t === 'stdout' || t === 'stderr') return true;
  if (t.startsWith('stdout#')) return /^stdout#(\/([^~/]|~[01])*)*$/.test(t);
  return !t.includes('#') && !t.includes('\\') && !path.posix.isAbsolute(t) && !RESERVED.test(t) && t.split('/').every((s) => s && s !== '.' && s !== '..');
}
function loadExceptions(text, label) {
  let list; try { list = JSON.parse(text); } catch (e) { fail(`${label}: invalid JSON (${e.message})`); }
  if (!Array.isArray(list)) fail(`${label}: expected an array of entries`);
  const ids = new Set();
  list.forEach((e, i) => {
    const where = `${label}[${i}]`;
    if (!isObj(e)) fail(`${where}: an entry must be an object`);
    const keys = Object.keys(e), extra = keys.filter((x) => !KEYS.includes(x)), missing = KEYS.filter((x) => !keys.includes(x));
    if (extra.length) fail(`${where}: unsupported fields ${extra.join(', ')}`);
    if (missing.length) fail(`${where}: missing fields ${missing.join(', ')}`);
    if (typeof e.id !== 'string' || !e.id) fail(`${where}: id must be a non-empty string`);
    if (ids.has(e.id)) fail(`${where}: duplicate id ${e.id}`); ids.add(e.id);
    if (!SCOPES.includes(e.against)) fail(`${where}: against must be one of ${SCOPES.join(', ')}`);
    if (!Array.isArray(e.argv) || !e.argv.length || !e.argv.every((a) => typeof a === 'string')) fail(`${where}: argv must be the exact array of CLI arguments`);
    if (e.input !== null && (typeof e.input !== 'string' || !e.input || path.isAbsolute(e.input) || e.input.split('/').includes('..'))) fail(`${where}: input must be a relative path or null`);
    if (!validTarget(e.target)) fail(`${where}: target must name one place: exit, stdout, stderr, stdout#<JSON Pointer> or a relative file path; patterns are not allowed`);
    if (isDeepStrictEqual(e.old, e.new)) fail(`${where}: old and new are equal`);
    const kind = e.target === 'exit' ? 'exit' : e.target === 'stdout' || e.target === 'stderr' ? 'text' : e.target.startsWith('stdout#') ? 'json' : 'file';
    for (const side of ['old', 'new']) {
      const v = e[side];
      if (kind !== 'json' && isAbsentJSON(v)) fail(`${where}: {"$absent": true} applies only to a JSON Pointer; an absent file is null`);
      if (kind === 'exit' && !Number.isInteger(v)) fail(`${where}: ${side} of exit must be an integer`);
      if (kind === 'text' && typeof v !== 'string') fail(`${where}: ${side} of ${e.target} must be the full text`);
      if (kind === 'file' && v !== null && typeof v !== 'string') fail(`${where}: ${side} of a file must be its content or null`);
    }
    for (const f of ['pr', 'reason']) if (typeof e[f] !== 'string' || !e[f].trim()) fail(`${where}: ${f} must be a non-empty string`);
  });
  return list;
}
const decode = (v) => (isAbsentJSON(v) ? ABSENT : v);
const matches = (e, d) => !d.malformed && isDeepStrictEqual(e.argv, d.argv) && e.input === d.input && e.target === d.target && same(decode(e.old), d.old) && same(decode(e.new), d.new);
// Entries of the run's scope clear exactly matching discrepancies. pr-base entries inherited unchanged from the base list
// describe earlier PRs and are ignored. Any active entry that matches nothing is stale.
function applyExceptions(discrepancies, entries, { against, baseEntries }) {
  const scoped = entries.filter((e) => e.against === against);
  const active = against === 'pr-base' ? scoped.filter((e) => !baseEntries.some((b) => isDeepStrictEqual(b, e))) : scoped;
  const used = new Set(), remaining = [];
  for (const d of discrepancies) { const e = active.find((x) => matches(x, d)); if (e) used.add(e); else remaining.push(d); }
  // A container entry never matches while its descendants changed; name that case explicitly.
  const why = (e) => {
    const below = discrepancies.filter((d) => isDeepStrictEqual(d.argv, e.argv) && d.target.startsWith(e.target + '/')).map((d) => d.target);
    return below.length ? `container of changed descendants ${below.join(', ')}; list each descendant` : `no matching ${against} difference`;
  };
  return { remaining, applied: active.filter((e) => used.has(e)), stale: active.filter((e) => !used.has(e)).map((e) => ({ ...e, why: why(e) })) };
}
function diffExceptionLists(base, cand) {
  const B = new Map(base.map((e) => [e.id, e])), K = new Map(cand.map((e) => [e.id, e]));
  return { added: [...K.keys()].filter((id) => !B.has(id)).sort(), removed: [...B.keys()].filter((id) => !K.has(id)).sort(),
    changed: [...K.keys()].filter((id) => B.has(id) && !isDeepStrictEqual(B.get(id), K.get(id))).sort() };
}

/* ---------- command matrix ---------- */
const listScenarios = (tree) => (fs.existsSync(path.join(tree, 'scenarios')) ? fs.readdirSync(path.join(tree, 'scenarios')).filter((f) => f.endsWith('.json')).sort() : []);
const listCases = (tree) => (fs.existsSync(path.join(tree, 'cases')) ? fs.readdirSync(path.join(tree, 'cases')).filter((d) => fs.existsSync(path.join(tree, 'cases', d, 'case.json'))).sort() : []);
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJSON = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 1) + '\n');

const RUN = ['--seed', '1', '--seeds', '3', '--duration', '120', '--warmup', '0', '--json'];
const SHORT = ['--seeds', '1', '--duration', '60'];
const SLO = 'ttft95<=1.5,okShare>=99.5';
const GW = 'scenarios/gateway.json';
const EXPORTS_PROBE = `const out = {};
for (const f of ['sim.js', 'types.js', 'cli.js']) {
  const m = require('./' + f), kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
  out[f] = Object.fromEntries(Object.keys(m).sort().map((k) => [k, kind(m[k]) === 'object' ? { object: Object.keys(m[k]).sort() } : kind(m[k])]));
}
console.log(JSON.stringify(out, null, 1));`;

// The input set comes from the base tree and is fixed before the candidate runs.
function buildMatrix(tree) {
  const scen = listScenarios(tree), cases = listCases(tree), m = [];
  for (const f of scen) m.push({ id: 'run:' + f.replace(/\.json$/, ''), argv: ['run', 'scenarios/' + f, ...RUN], input: 'scenarios/' + f });
  for (const slug of cases) m.push({ id: 'case-run:' + slug, argv: ['case', 'run', 'cases/' + slug, '--json'], input: 'cases/' + slug, expectExit: 0 });
  const has = (slug) => cases.includes(slug);
  const traceCase = has('replica-prefix-cache') ? 'replica-prefix-cache' : cases[0];
  const failCase = has('stream-speed-limit') ? 'stream-speed-limit' : cases[0];
  const breakClaims = (dir) => { const f = path.join(dir, 'cases', failCase, 'case.json'), c = readJSON(f); c.claims = (c.claims || []).map((q) => ({ ...q, min: 1e12, max: null })); writeJSON(f, c); };
  const brokenEdge = (dir) => { const g = readJSON(path.join(dir, GW)); g.edges.push({ from: g.nodes[0].id, to: 'missing-node' }); writeJSON(path.join(dir, 'broken.json'), g); };
  // Model metrics of the calibrated gateway at seed 7, 120 s: backtest --mark reaches its write path.
  const markObs = (dir) => writeJSON(path.join(dir, 'obs-mark.json'), { duration: 120, metrics: { ttft50: 0.085, ttft95: 0.149, e2e95: 15.2, tpot50: 22.1, tpot95: 27, hit: 70, tokPerSec: 2385, okShare: 100 } });
  const calibrate = ['calibrate', '--obs', 'examples/observed-node.json', '--apply', GW, '--node', '@llm'];
  // The stock gateway with a seventh node of a type the stock build lacks: loaded with a warning before W1b, refused by
  // the commands that run or rewrite a scenario since.
  const privateNode = (dir) => { const g = readJSON(path.join(dir, GW)); g.nodes.push({ id: 'private-7', type: 'company.private', name: 'Private', x: 760, y: 30, p: {} }); writeJSON(path.join(dir, 'private.json'), g); };
  m.push(
    { id: 'case-check', argv: ['case', 'check'], input: 'cases' },
    { id: 'case-check-away-json', argv: ['case', 'check', '--json'], input: null, cwd: 'away', normalize: 'casePaths' },
    { id: 'case-run-bundled-away', argv: ['case', 'run', traceCase, '--json'], input: null, cwd: 'away' },
    { id: 'case-failed', argv: ['case', 'run', 'cases/' + failCase, '--json'], input: 'cases/' + failCase, setup: breakClaims, expectExit: 1 },
    { id: 'case-failed-text', argv: ['case', 'run', 'cases/' + failCase], input: 'cases/' + failCase, setup: breakClaims, expectExit: 1 },
    { id: 'case-record', argv: ['case', 'record', 'cases/' + traceCase], input: 'cases/' + traceCase },
    { id: 'case-new', argv: ['case', 'new', 'cases/my-case', '--from', GW], input: GW },
    { id: 'run-trace-away', argv: ['run', `../cases/${traceCase}/scenario.json`, ...SHORT, '--json'], input: `cases/${traceCase}/scenario.json`, cwd: 'away' },
    { id: 'run-replay-away', argv: ['run', '../scenarios/replay.json', ...SHORT, '--json'], input: 'scenarios/replay.json', cwd: 'away' },
    { id: 'run-text', argv: ['run', GW, ...SHORT], input: GW },
    { id: 'run-text-ru', argv: ['run', GW, ...SHORT], input: GW, lang: 'ru' },
    { id: 'run-event', argv: ['run', GW, '--event', '30:kill:LLM-2', ...SHORT, '--json'], input: GW },
    { id: 'out', argv: ['run', GW, ...SHORT, '--json', '-o', 'result.json'], input: GW },
    { id: 'compare-json', argv: ['compare', GW, '--set-b', '@router.strategy=rr', '--slo', SLO, '--seeds', '2', '--duration', '120', '--json'], input: GW },
    { id: 'compare-text', argv: ['compare', GW, '--set-b', '@router.strategy=rr', '--slo', SLO, '--seeds', '2', '--duration', '120'], input: GW },
    { id: 'sweep-json', argv: ['sweep', GW, '--vary', 'traffic=1,1.5', '--slo', SLO, ...SHORT, '--json'], input: GW },
    { id: 'sweep-csv', argv: ['sweep', GW, '--vary', 'traffic=1,1.5', '--slo', SLO, ...SHORT, '--csv'], input: GW },
    { id: 'capacity-traffic', argv: ['capacity', GW, '--slo', SLO, '--seeds', '1', '--duration', '120', '--json'], input: GW },
    { id: 'capacity-nodes', argv: ['capacity', GW, '--slo', SLO, '--find', 'nodes', '--pool', '@llm', '--traffic', '2', '--seeds', '1', '--duration', '120', '--json'], input: GW },
    { id: 'calibrate-json', argv: ['calibrate', '--obs', 'examples/observed-node.json', '--json'], input: 'examples/observed-node.json' },
    { id: 'calibrate-apply', argv: calibrate, input: GW },
    { id: 'calibrate-apply-out', argv: ['calibrate', '--obs', 'examples/observed-node.json', '--apply', GW, '-o', 'calibrated.json'], input: GW },
    { id: 'backtest-json', argv: ['backtest', GW, '--obs', 'examples/observed-window.json', '--seeds', '1', '--json'], input: GW },
    { id: 'backtest-replicas', argv: ['backtest', GW, '--obs', 'examples/observed-replicas.json', '--seeds', '1', '--json'], input: GW },
    { id: 'backtest-mark-skipped', argv: ['backtest', GW, '--obs', 'examples/observed-window.json', '--seeds', '1', '--mark'], input: GW },
    { id: 'backtest-mark', input: GW, setup: markObs, steps: [{ argv: calibrate }, { argv: ['backtest', GW, '--obs', 'obs-mark.json', '--seeds', '1', '--mark'] }], marks: true },
    { id: 'schema', argv: ['schema'], input: null },
    { id: 'schema-ru', argv: ['schema'], input: null, lang: 'ru' },
    { id: 'help', argv: ['help'], input: null },
    { id: 'help-ru', argv: ['--help'], input: null, lang: 'ru' },
    { id: 'init', argv: ['init', 'gateway', '-o', 'new.json'], input: null },
    { id: 'check', argv: ['check', GW], input: GW },
    { id: 'check-warnings', argv: ['check', 'broken.json'], input: 'broken.json', setup: brokenEdge },
    { id: 'run-warnings', argv: ['run', 'broken.json', ...SHORT, '--json'], input: 'broken.json', setup: brokenEdge },
    { id: 'run-unknown-type', argv: ['run', 'private.json', ...SHORT, '--json'], input: 'private.json', setup: privateNode, expectExit: 2 },
    { id: 'check-unknown-type', argv: ['check', 'private.json'], input: 'private.json', setup: privateNode },
    { id: 'calibrate-apply-unknown-type', argv: ['calibrate', '--obs', 'examples/observed-node.json', '--apply', 'private.json'], input: 'private.json', setup: privateNode, expectExit: 2 },
    { id: 'unknown-flag', argv: ['run', GW, '--bogus'], input: GW, expectExit: 2 },
    { id: 'inapplicable-flag', argv: ['run', GW, '--slo', SLO], input: GW, expectExit: 2 },
    { id: 'unknown-command', argv: ['frobnicate'], input: null, expectExit: 2 },
    { id: 'bad-set', argv: ['run', GW, '--set', '@llm.nope=1'], input: GW, expectExit: 2 },
    { id: 'exports', kind: 'exports', argv: ['(facade exports)', 'sim.js', 'types.js', 'cli.js'], json: true, input: null },
  );
  return m;
}
// Inputs present only in the candidate are checked separately: they must run and print JSON.
function buildAdded(baseTree, candTree) {
  const s0 = new Set(listScenarios(baseTree)), c0 = new Set(listCases(baseTree));
  return [...listScenarios(candTree).filter((f) => !s0.has(f)).map((f) => ({ id: 'added:run:' + f.replace(/\.json$/, ''), argv: ['run', 'scenarios/' + f, ...RUN], input: 'scenarios/' + f })),
    ...listCases(candTree).filter((d) => !c0.has(d)).map((d) => ({ id: 'added:case-run:' + d, argv: ['case', 'run', 'cases/' + d, '--json'], input: 'cases/' + d }))];
}

/* ---------- running one side ---------- */
function copyInputs(tree, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const d of INPUT_DIRS) if (fs.existsSync(path.join(tree, d))) fs.cpSync(path.join(tree, d), path.join(dest, d), { recursive: true });
}
const fixtureReader = (inputs) => (rel) => { const f = path.join(inputs, rel); return fs.existsSync(f) && fs.statSync(f).isFile() ? fs.readFileSync(f) : null; };
function snapshot(dir) {
  const out = new Map();
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.set(path.relative(dir, p).split(path.sep).join('/'), fs.readFileSync(p));
    }
  })(dir);
  return out;
}
const childEnv = (lang) => ({ PATH: process.env.PATH || '', LANG: 'C', LC_ALL: 'C', TZ: 'UTC', ...(lang ? { DRYLAY_LANG: lang } : {}) });
function spawnNode(args, cwd, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [], timer = setTimeout(() => p.kill('SIGKILL'), 300000);
    p.stdout.on('data', (b) => out.push(b)); p.stderr.on('data', (b) => err.push(b));
    p.on('error', reject);
    p.on('close', (code, signal) => { clearTimeout(timer); resolve({ exit: signal ? 'signal:' + signal : code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }); });
  });
}
const safe = (id) => id.replace(/[^a-zA-Z0-9.-]+/g, '_');
async function runCase(tree, c, { inputs, work }) {
  if (c.kind === 'exports') { const r = await spawnNode(['-e', EXPORTS_PROBE], tree, childEnv(c.lang)); return [{ ...r, files: {}, before: {} }]; }
  const dir = path.join(work, safe(c.id)); fs.rmSync(dir, { recursive: true, force: true });
  copyInputs(inputs, dir); if (c.setup) c.setup(dir);
  const cwd = c.cwd === 'away' ? path.join(dir, 'away') : dir; fs.mkdirSync(cwd, { recursive: true });
  const results = [];
  for (const s of c.steps || [c]) {
    const pre = snapshot(dir), r = await spawnNode([path.join(tree, 'cli.js'), ...s.argv], cwd, childEnv(c.lang)), post = snapshot(dir);
    const files = {}, before = {};
    for (const p of new Set([...pre.keys(), ...post.keys()])) {
      if (sameBytes(pre.has(p) ? pre.get(p) : null, post.has(p) ? post.get(p) : null)) continue;
      before[p] = pre.has(p) ? pre.get(p) : null;
      files[p] = post.has(p) ? (p.endsWith('.json') ? normalizeDates(post.get(p)) : post.get(p)) : null;
    }
    if (c.normalize === 'casePaths') r.stdout = normalizeCasePaths(r.stdout, tree);
    results.push({ ...r, files, before });
  }
  return results;
}
async function runSide(tree, matrix, { inputs, work, concurrency }) {
  const limit = concurrency || Math.max(1, Math.min(8, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length));
  const out = new Map(), queue = [...matrix];
  fs.mkdirSync(work, { recursive: true });
  await Promise.all(Array.from({ length: limit }, async () => { while (queue.length) { const c = queue.shift(); out.set(c.id, await runCase(tree, c, { inputs, work })); } }));
  return out;
}

/* ---------- snapshot guards ---------- */
// Under --against snapshot the base must reproduce the recorded arrivals and every case's expected exit code.
function snapshotProblems(matrix, rb) {
  const problems = [];
  for (const [id, want] of Object.entries(SNAPSHOT_ANCHORS)) {
    const r = rb.get(id), j = r && parse(r[0].stdout), got = j && j.ok && Array.isArray(j.v.runs) ? j.v.runs.map((x) => x.arr) : null;
    if (!isDeepStrictEqual(got, want)) problems.push(`${id}: arrivals ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  }
  for (const c of matrix) {
    const want = c.expectExit != null ? c.expectExit : 0;
    rb.get(c.id).forEach((r, i) => { if (r.exit !== want) problems.push(`${c.id}${c.steps ? '#' + (i + 1) : ''}: exit ${r.exit}, expected ${want}`); });
    if (c.marks && !Object.keys(rb.get(c.id)[1].files).length) problems.push(`${c.id}: backtest --mark wrote nothing`);
  }
  return problems;
}

/* ---------- entry point ---------- */
const repo = path.join(__dirname, '..');
const toolEnv = { ...process.env, LC_ALL: 'C' };
const git = (args) => execFileSync('git', args, { cwd: repo, env: toolEnv, maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'] });
function resolve(rev) { try { return git(['rev-parse', '--verify', '--quiet', rev + '^{commit}']).toString().trim(); } catch { return fail(`Unknown revision ${rev}`); } }
function extract(sha, dir) { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); execFileSync('tar', ['-x', '-C', dir], { env: toolEnv, input: git(['archive', '--format=tar', sha]) }); }
function readList(tree, label) { const f = path.join(tree, EXCEPTIONS_FILE); return fs.existsSync(f) ? loadExceptions(fs.readFileSync(f, 'utf8'), label) : []; }
const show = (v) => { const s = v === ABSENT ? 'absent' : Buffer.isBuffer(v) ? (utf8(v) === undefined ? `<invalid UTF-8 base64 ${v.toString('base64')}>` : JSON.stringify(utf8(v))) : JSON.stringify(v); return s.length > 400 ? s.slice(0, 400) + `… (${s.length} chars)` : s; };
const seedOf = (argv) => { const i = argv.indexOf('--seed'); return i >= 0 ? argv[i + 1] : null; };

async function main(argv) {
  const t0 = Date.now(), o = parseArgs(argv), base = resolve(o.base), cand = resolve(o.candidate);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-compat-'));
  // Both sides run one after another under the same absolute paths, so any path a command prints is identical.
  const tree = path.join(root, 'drylay'), work = path.join(root, 'work'), inputs = path.join(root, 'inputs'), added = path.join(root, 'added');
  try {
    extract(base, tree);
    const matrix = buildMatrix(tree), baseList = readList(tree, `base ${EXCEPTIONS_FILE}`), baseTree = path.join(root, 'base-listing');
    copyInputs(tree, inputs); copyInputs(tree, baseTree);
    const rb = await runSide(tree, matrix, { inputs, work });
    if (o.against === 'snapshot') { const p = snapshotProblems(matrix, rb); if (p.length) fail(`The base does not reproduce the snapshot behavior:\n  ${p.join('\n  ')}`); }
    fs.rmSync(work, { recursive: true, force: true });
    extract(cand, tree);
    const candList = readList(tree, `candidate ${EXCEPTIONS_FILE}`);
    const rc = await runSide(tree, matrix, { inputs, work });
    const extra = buildAdded(baseTree, tree); copyInputs(tree, added);
    const rx = await runSide(tree, extra, { inputs: added, work: path.join(root, 'work-added') });
    const addedBad = extra.filter((c) => { const r = rx.get(c.id)[0]; return r.exit !== 0 || !parse(r.stdout).ok; });
    const discrepancies = compareSides(matrix, rb, rc, fixtureReader(inputs));
    const { remaining, applied, stale } = applyExceptions(discrepancies, candList, { against: o.against, baseEntries: baseList });
    const listDiff = diffExceptionLists(baseList, candList), steps = matrix.reduce((s, c) => s + (c.steps ? c.steps.length : 1), 0);
    const L = [`CLI compatibility: base ${base.slice(0, 12)} (${o.base}) → candidate ${cand.slice(0, 12)} (${o.candidate}), against ${o.against}`,
      `Node ${process.version}, LANG=C, TZ=UTC. Matrix: ${matrix.length} cases, ${steps} commands from the base inputs; ${extra.length} candidate-only inputs.`,
      `Exceptions: ${candList.length} in the candidate list, ${candList.filter((e) => e.against === o.against).length} in scope ${o.against}; relative to the base list added [${listDiff.added.join(', ')}], removed [${listDiff.removed.join(', ')}], changed [${listDiff.changed.join(', ')}].`];
    for (const e of applied) L.push(`  applied ${e.id} (${e.pr}): ${e.target} — ${e.reason}`);
    for (const d of remaining) L.push('', `✗ ${d.id}: drylay ${d.argv.join(' ')}${seedOf(d.argv) ? ` (seed ${seedOf(d.argv)})` : ''}`, `  target: ${d.target}${d.malformed ? ' (invalid UTF-8, cannot be waived)' : ''}`, `  base:      ${show(d.old)}`, `  candidate: ${show(d.new)}`);
    for (const e of stale) L.push('', `✗ stale exception ${e.id}: ${e.why} for ${e.target} of drylay ${e.argv.join(' ')}`);
    for (const c of addedBad) { const r = rx.get(c.id)[0]; L.push('', `✗ ${c.id}: drylay ${c.argv.join(' ')} exited ${r.exit} or printed no JSON`, `  stderr: ${show(r.stderr)}`); }
    const failed = remaining.length + stale.length + addedBad.length;
    L.push('', failed ? `FAILED: ${remaining.length} unexplained differences, ${stale.length} stale exceptions, ${addedBad.length} failing candidate-only inputs.` : 'OK: no unexplained differences.',
      `Elapsed ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
    console.log(L.join('\n'));
    return failed ? 1 : 0;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

module.exports = { CompatError, ABSENT, ABSENT_JSON, parseArgs, normalizeDates, normalizeCasePaths, compareCase, compareSides, loadExceptions, applyExceptions, diffExceptionLists,
  buildMatrix, buildAdded, copyInputs, fixtureReader, runSide, snapshotProblems };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; },
    (e) => { console.error(e instanceof CompatError ? 'compat-cli: ' + e.message : e); process.exitCode = e instanceof CompatError ? e.code : 2; });
}
