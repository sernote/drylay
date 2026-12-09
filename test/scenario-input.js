'use strict';
// Scenario and trace input: what the CLI loader reads, keeps, warns about and refuses. Run: node test/scenario-input.js
// Each language runs in its own process, as a user would start the CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const cliFile = path.join(repo, 'cli.js');
const temp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-input-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const write = (dir, rel, value) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 1));
  return file;
};
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';

// loadScenario in a fresh process: {g, warn} with edge IDs replaced by their order, or {error, fail}.
const PROBE = `const { loadScenario } = require(process.argv[1]);
try { const r = loadScenario(process.argv[2], JSON.parse(process.argv[3])); r.g.edges = r.g.edges.map((e, i) => ({ ...e, id: 'e' + i })); console.log(JSON.stringify(r)); }
catch (e) { console.log(JSON.stringify({ error: e.message, fail: e.constructor.name })); }`;
function load(lang, file, options = {}) {
  const r = spawnSync(process.execPath, ['-e', PROBE, cliFile, file, JSON.stringify(options)], { encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function cli(lang, cwd, ...args) {
  return spawnSync(process.execPath, [cliFile, ...args], { cwd, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
}

const LLM = { id: 'l', type: 'llm', name: 'LLM', x: 300, y: 0, p: {} };
const source = (id, trace, extra = {}) => ({ id, type: 'source', name: id.toUpperCase(), x: 0, y: 0, p: {}, ...(trace === undefined ? {} : { trace }), ...extra });
const scenario = (nodes, cfg = {}, extra = {}) => ({ cfg: { thr: 75, ...cfg }, nodes: [...nodes, LLM], edges: nodes.map((n) => ({ from: n.id, to: 'l' })), ...extra });

/* ---------- characterization of the v0.1 loader ---------- */

// Two files with unsorted rows whose first requests are 10 s apart, plus an embedded trace in scenario time.
function twoClocks(t, clock) {
  const dir = temp(t);
  write(dir, 'traces/a.json', [
    { ts: 1_000_000_030_000, prompt_tokens: 30, completion_tokens: 3, prefix_id: 'pa', session_id: 's1' },
    { t: 1_000_000_000, input_tokens: 10, output_tokens: 1, system_hash: 'h', shared_tokens: 4, conversation_id: 7 },
    { time: '2001-09-09T01:47:00.000Z', prompt: 20, out: 2 },
  ]);
  write(dir, 'b.jsonl', jsonl([{ timestamp: 1_000_000_025, prompt: 5, out: 5, prefix: 'pb', session: 'x', shared: 1 }, { t: 1_000_000_010, prompt: 4, out: 4 }]));
  const cfg = clock === undefined ? {} : { traceClock: clock };
  const file = write(dir, 'scenario.json', scenario([source('a', 'traces/a.json'), source('b', 'b.jsonl'), source('c', [{ t: 37, prompt: 9, out: 9, tag: 'kept' }, { t: '2', prompt: '3', out: 1 }])], cfg));
  return { dir, file };
}
const starts = (g) => g.nodes.filter((n) => n.type === 'source').map((n) => n.trace[0].t);

test('per-file clocks start every file at zero; shared keeps the 10 s offset; an embedded trace keeps its own time', (t) => {
  for (const clock of [undefined, 'per-file']) assert.deepEqual(starts(load('en', twoClocks(t, clock).file).g), [0, 0, 2], String(clock));
  const { g, warn } = load('en', twoClocks(t, 'shared').file);
  assert.deepEqual(starts(g), [0, 10, 2]);
  assert.deepEqual(warn, []);
  assert.deepEqual(g.nodes.map((n) => n.trace && n.trace.map((r) => r.t)), [[0, 20, 30], [10, 25], [2, 37], undefined]);
});

test('file rows keep the aliased fields they name, and an embedded row keeps every field', (t) => {
  const { g } = load('en', twoClocks(t, 'per-file').file);
  const [a, b, c] = g.nodes;
  assert.deepEqual(a, { id: 'a', type: 'source', name: 'A', x: 0, y: 0, p: a.p, traceFile: 'traces/a.json', trace: [
    { t: 0, prompt: 10, out: 1, prefix: 'h', session: 7, shared: 4 },
    { t: 20, prompt: 20, out: 2 },
    { t: 30, prompt: 30, out: 3, prefix: 'pa', session: 's1' },
  ] });
  assert.deepEqual(b.trace, [{ t: 0, prompt: 4, out: 4 }, { t: 15, prompt: 5, out: 5, prefix: 'pb', session: 'x', shared: 1 }]);
  assert.equal(b.traceFile, 'b.jsonl');
  assert.deepEqual(c.trace, [{ t: 2, prompt: 3, out: 1 }, { t: 37, prompt: 9, out: 9, tag: 'kept' }]);
  assert.equal('traceFile' in c, false);
});

test('export returns the trace path, the embedded rows and an explicit clock; noTraces keeps the path without reading', (t) => {
  const { file } = twoClocks(t, 'shared');
  const { exportScenario } = require('../types.js');
  for (const options of [{}, { noTraces: true }]) {
    const { g } = load('en', file, options);
    const out = exportScenario(g);
    assert.deepEqual(out.nodes.map((n) => n.trace), ['traces/a.json', 'b.jsonl', [{ t: 2, prompt: 3, out: 1 }, { t: 37, prompt: 9, out: 9, tag: 'kept' }], undefined]);
    assert.equal(out.cfg.traceClock, 'shared');
    if (options.noTraces) assert.deepEqual(g.nodes.slice(0, 2).map((n) => n.trace), [null, null]);
  }
});

test('a timestamp before the epoch is valid in a file and rejected in the scenario, in both languages', (t) => {
  const dir = temp(t);
  write(dir, 'neg.jsonl', jsonl([{ t: -5, prompt: 1, out: 1 }, { t: -2, prompt: 1, out: 1 }]));
  assert.deepEqual(load('en', write(dir, 'file.json', scenario([source('a', 'neg.jsonl')]))).g.nodes[0].trace.map((r) => r.t), [0, 3]);
  const embedded = write(dir, 'embedded.json', scenario([source('a', [{ t: 1, prompt: 1, out: 1 }, { t: -1, prompt: 1, out: 1 }])]));
  assert.deepEqual(load('en', embedded), { error: `${embedded}: Node "A", trace row 2: t must be at least zero seconds from scenario start`, fail: 'Fail' });
  assert.deepEqual(load('ru', embedded), { error: `${embedded}: Узел «A», строка trace № 2: t должно быть не меньше нуля секунд от начала сценария`, fail: 'Fail' });
  const kind = write(dir, 'kind.json', scenario([source('a', 5)]));
  assert.deepEqual(load('en', kind), { error: `${kind}: Node "A": trace must be a file path or an array of requests`, fail: 'Fail' });
});

test('invalid file rows are skipped with one warning naming the first problem; valid rows stay', (t) => {
  const dir = temp(t);
  write(dir, 'mixed.jsonl', jsonl([{ t: 1, prompt: 1, out: 1 }, { t: 2, prompt: 0, out: 1 }, { t: 'x', prompt: 1, out: 1 }, { t: 3, prompt: 1, out: 1, session: {} }]));
  const file = write(dir, 's.json', scenario([source('a', 'mixed.jsonl')]));
  const en = load('en', file), ru = load('ru', file);
  assert.deepEqual(en.g.nodes[0].trace, [{ t: 0, prompt: 1, out: 1 }]);
  assert.deepEqual(ru.g.nodes[0].trace, en.g.nodes[0].trace);
  assert.deepEqual(en.warn, ['mixed.jsonl: skipped 3 invalid rows. First problem at row 2: prompt must be a positive token count']);
  assert.deepEqual(ru.warn, ['mixed.jsonl: пропущено некорректных строк: 3. Первая ошибка — строка 2: prompt должно задавать положительное число токенов']);
});

test('an empty file is an error, an empty JSON array is an empty trace, and a file of invalid rows names the first one', (t) => {
  const dir = temp(t);
  write(dir, 'empty.jsonl', '');
  write(dir, 'none.json', '  []\n');
  write(dir, 'bad.json', [{ t: 1, prompt: 1 }]);
  const empty = write(dir, 'empty.json', scenario([source('a', 'empty.jsonl')]));
  assert.deepEqual(load('en', empty), { error: `${path.join(dir, 'empty.jsonl')}: no usable rows. Required fields are t (or ts), prompt_tokens and completion_tokens`, fail: 'Fail' });
  const none = load('en', write(dir, 'none-s.json', scenario([source('a', 'none.json')])));
  assert.deepEqual([none.g.nodes[0].trace, none.g.nodes[0].traceFile, none.warn], [[], 'none.json', []]);
  const bad = write(dir, 'bad-s.json', scenario([source('a', 'bad.json')]));
  assert.deepEqual(load('en', bad).error, `${path.join(dir, 'bad.json')}: no usable rows. Required fields are t (or ts), prompt_tokens and completion_tokens. row 1: out must be a positive token count`);
  assert.deepEqual(load('ru', bad).error, `${path.join(dir, 'bad.json')}: ни одной годной строки. Нужны поля t (или ts), prompt_tokens, completion_tokens. строка 1: out должно задавать положительное число токенов`);
});

test('a JSONL parse error names the file line, counting blank lines; a broken array and a missing file are errors', (t) => {
  const dir = temp(t);
  write(dir, 'lines.jsonl', '{"t":1,"prompt":1,"out":1}\n\n  \n{"t":2,\n');
  write(dir, 'array.json', '[{"t":1,"prompt":1,"out":1},]');
  const lines = write(dir, 'l.json', scenario([source('a', 'lines.jsonl')]));
  assert.equal(load('en', lines).error, `${path.join(dir, 'lines.jsonl')}, line 4: invalid JSON`);
  assert.equal(load('ru', lines).error, `${path.join(dir, 'lines.jsonl')}, строка 4: не JSON`);
  const array = write(dir, 'a.json', scenario([source('a', 'array.json')]));
  assert.equal(load('en', array).error, `${path.join(dir, 'array.json')}: invalid JSON array in traffic trace`);
  assert.equal(load('ru', array).error, `${path.join(dir, 'array.json')}: в файле трафика некорректный массив JSON`);
  const missing = write(dir, 'm.json', scenario([source('a', 'missing.jsonl')]));
  assert.equal(load('en', missing).error, `Could not read traffic trace ${path.join(dir, 'missing.jsonl')}`);
  assert.equal(load('ru', missing).error, `Не могу прочитать запись трафика ${path.join(dir, 'missing.jsonl')}`);
});

test('normalization warnings keep their order and wording: clock, parameters, events, dropped nodes and edges', (t) => {
  const dir = temp(t);
  const raw = {
    cfg: { thr: 75, traceClock: 'shard' },
    events: [{ t: 5, do: 'flush', node: 'S' }, { t: 1, do: 'nope', node: 'S' }],
    nodes: [
      { id: 's', type: 'source', name: 'S', p: { rps: 'fast', bogus: 1 } },
      { id: 'x', type: 'company.private', name: 'Private' },
      { id: 's', type: 'gateway', name: 'Twin', p: { ms: -1 } },
      null,
      { id: 'l', type: 'llm', name: 'L', p: { strategy: 1 } },
    ],
    edges: [{ from: 's', to: 'l' }, { from: 's', to: 'x' }, { from: 'l', to: 's' }],
  };
  const file = write(dir, 'w.json', raw);
  const en = load('en', file), ru = load('ru', file);
  assert.deepEqual(en.g.nodes.map((n) => n.id), ['s', 'l']);
  assert.deepEqual(en.g.edges, [{ id: 'e0', from: 's', to: 'l' }]);
  assert.deepEqual(en.g.events, [{ t: 5, do: 'flush', node: 'S' }]);
  assert.deepEqual(en.warn, [
    'cfg.traceClock: expected shared | per-file, got "shard". Using per-file, with a separate time origin for each trace.',
    '"S" (source).rps: expected a number, got "fast". Using the default, 8',
    '"S" (source): ignoring unknown parameter bogus. Available parameters: rps, prompt, sharedPct, prefixes, out, profile, nightPct, klass, timeout, deadline',
    '"Twin" (gateway).ms: -1 is out of range. Using 0',
    '"L" (llm): ignoring unknown parameter strategy. Available parameters: ' + Object.keys(require('../types.js').defaults('llm')).join(', '),
    'Event flush at 5 s has no effect on "S" (source).',
    'Dropped 3 nodes with unknown types or duplicate IDs',
    'Dropped 2 edges due to missing nodes, cycles or disallowed connections',
  ]);
  assert.equal(ru.warn.length, en.warn.length);
  assert.equal(ru.warn[0], 'cfg.traceClock: допустимо shared | per-file, а не "shard" — взято per-file, у каждой записи свой ноль');
  assert.equal(ru.warn[6], 'Отброшено узлов: 3 (неизвестный тип или повтор id)');
  assert.equal(ru.warn[7], 'Отброшено вызовов: 2 (нет узла, цикл или запрещённая связь)');
  const check = cli('en', dir, 'check', 'w.json');
  assert.equal(check.status, 0, check.stderr);
  assert(check.stdout.includes('- Dropped 3 nodes with unknown types or duplicate IDs\n'), check.stdout);
});

test('the CLI reads a scenario and its relative trace from an unrelated directory', (t) => {
  const away = temp(t);
  const args = ['run', path.join(repo, 'scenarios/replay.json'), '--seed', '1', '--seeds', '1', '--duration', '120', '--warmup', '0', '--json'];
  const en = cli('en', away, ...args);
  assert.equal(en.status, 0, en.stderr);
  assert.equal(JSON.parse(en.stdout).mean.arr, 313);
  const check = cli('ru', away, 'check', path.join(repo, 'scenarios/replay.json'));
  assert.equal(check.status, 0, check.stderr);
  assert(check.stdout.includes('../examples/trace.jsonl'), check.stdout);
  const broken = cli('ru', away, 'check', write(away, 's.json', scenario([source('a', 'nowhere.jsonl')])));
  assert.equal(broken.status, 2);
  assert.equal(broken.stderr, `Ошибка: Не могу прочитать запись трафика ${path.join(away, 'nowhere.jsonl')}\n`);
});

/* ---------- the document and trace owners ---------- */

const doc = require('../scenario/document.js');
const stock = require('../nodes/index.js');
const T = require('../types.js');
// The stock six-node gateway as a saved document, with extra nodes appended.
const gatewayWith = (extra) => { const g = JSON.parse(JSON.stringify(T.exportScenario(T.template('gateway', 'h')))); g.nodes.push(...extra); return g; };

test('inspectDocument keeps the graph sanitize builds and names a node of an unknown type before dropping it', () => {
  const raw = gatewayWith([{ id: 'n7', type: 'company.private', name: 'Private', x: 0, y: 0, p: {} }]);
  raw.edges.push({ from: 'n3', to: 'n7' });
  const { graph, diagnostics } = doc.inspectDocument(raw, stock.registry);
  const plain = (g) => ({ ...g, edges: g.edges.map(({ from, to }) => ({ from, to })) });
  assert.deepEqual(plain(graph), plain(T.sanitize(raw)));
  assert.equal(graph.nodes.length, 6);
  assert.deepEqual(diagnostics, [
    { code: 'unknown-type', severity: 'warning', path: '/nodes/6/type', nodeId: 'n7', type: 'company.private' },
    { code: 'dropped-edge', severity: 'warning', path: '/edges/5' },
  ]);
});

test('inspectDocument reports every normalization in source order with its field path; lint keeps its messages', () => {
  const raw = {
    cfg: { traceClock: 'shard' },
    events: [{ t: 5, do: 'flush', node: 'S' }, { t: 1, do: 'nope', node: 'S' }],
    nodes: [
      { id: 's', type: 'source', name: 'S', p: { rps: 'fast', bogus: 1 } },
      { id: 4, type: 'company.private' },
      { id: 's', type: 'gateway', name: 'Twin', p: { ms: -1, limit: 'x' } },
      null,
      { type: 'llm' },
      { id: 'l', type: 'llm', name: 'L', p: { strategy: 1 } },
    ],
    edges: [{ from: 's', to: 'l' }, { from: 'l', to: 's' }],
  };
  const { diagnostics } = doc.inspectDocument(raw, stock.registry);
  const messages = T.lint(raw);
  assert.deepEqual(diagnostics.map(({ message, ...d }) => d), [
    { code: 'trace-clock', severity: 'warning', path: '/cfg/traceClock' },
    { code: 'invalid-value', severity: 'warning', path: '/nodes/0/p/rps', nodeId: 's', type: 'source' },
    { code: 'unknown-parameter', severity: 'warning', path: '/nodes/0/p/bogus', nodeId: 's', type: 'source' },
    { code: 'unknown-type', severity: 'warning', path: '/nodes/1/type', nodeId: 4, type: 'company.private' },
    { code: 'out-of-range', severity: 'warning', path: '/nodes/2/p/ms', nodeId: 's', type: 'gateway' },
    { code: 'invalid-value', severity: 'warning', path: '/nodes/2/p/limit', nodeId: 's', type: 'gateway' },
    { code: 'duplicate-id', severity: 'warning', path: '/nodes/2/id', nodeId: 's', type: 'gateway' },
    { code: 'invalid-node', severity: 'warning', path: '/nodes/3' },
    { code: 'missing-id', severity: 'warning', path: '/nodes/4/id', type: 'llm' },
    { code: 'unknown-parameter', severity: 'warning', path: '/nodes/5/p/strategy', nodeId: 'l', type: 'llm' },
    { code: 'dropped-edge', severity: 'warning', path: '/edges/1' },
    { code: 'event', severity: 'warning', path: '/events/0' },
    { code: 'dropped-event', severity: 'warning', path: '/events/1' },
  ]);
  assert.deepEqual(diagnostics.filter((d) => d.code !== 'event' && d.message).map((d) => d.message), messages);
  assert.equal(diagnostics.find((d) => d.code === 'event').message, 'Event flush at 5 s has no effect on "S" (source)');
  assert.throws(() => doc.inspectDocument({}, stock.registry), { message: 'The JSON must contain a nodes array' });
});

// RFC 6901: split on /, then decode ~1 before ~0.
const resolvePointer = (doc, pointer) => pointer.split('/').slice(1).map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~')).reduce((at, key) => at[key], doc);

test('a diagnostic path is a JSON Pointer that reaches the raw value, even for a key with / and ~', () => {
  const raw = JSON.parse('{"nodes":[{"id":"g","type":"gateway","p":{"quota/old~v2":1,"~1":2}}]}');
  const { diagnostics } = doc.inspectDocument(raw, stock.registry);
  assert.deepEqual(diagnostics.map((d) => d.path), ['/nodes/0/p/quota~1old~0v2', '/nodes/0/p/~01']);
  assert.deepEqual(diagnostics.map((d) => resolvePointer(raw, d.path)), [1, 2]);
  assert.match(diagnostics[0].message, /ignoring unknown parameter quota\/old~v2\./, 'the text names the key as written');
});

test('inspectDocument subscribes to no language change and answers in the language of the call', (t) => {
  const i18n = require('../i18n.js'), was = i18n.lang;
  t.after(() => i18n.set(was));
  let reads = 0;
  const counted = { ids: stock.registry.ids, has: stock.registry.has, get: (id) => { reads++; return stock.registry.get(id); } };
  const raw = { cfg: { traceClock: 1 }, nodes: [] };
  i18n.set('en');
  assert.match(doc.inspectDocument(raw, counted).diagnostics[0].message, /^cfg.traceClock: expected/);
  reads = 0;
  i18n.set('ru');
  assert.equal(reads, 0);
  assert.match(doc.inspectDocument(raw, counted).diagnostics[0].message, /^cfg.traceClock: допустимо/);
});

test('parseTrace reads JSON and JSONL text with the field aliases and reports what it skipped', () => {
  const { parseTrace } = require('../scenario/trace.js');
  const text = jsonl([{ ts: 2_000_000_000_000, prompt_tokens: 2, completion_tokens: 2 }, { t: 1, prompt: 0, out: 1 }, { time: 1_000_000_000, input_tokens: 1, output_tokens: 1, conversation_id: 's' }]);
  assert.deepEqual(parseTrace(text, 'x.jsonl'), {
    rows: [{ t: 1_000_000_000, prompt: 1, out: 1, session: 's' }, { t: 2_000_000_000, prompt: 2, out: 2 }],
    skipped: 1, firstProblem: { row: 2, reason: 'prompt must be a positive token count' },
  });
  assert.deepEqual(parseTrace(' []', 'none.json'), { rows: [], skipped: 0, firstProblem: undefined });
  const problem = (text) => { try { parseTrace(text, 'f'); } catch (e) { return { ...e, message: e.message }; } assert.fail('expected a problem'); };
  assert.deepEqual(problem(''), { code: 'no-usable-rows', source: 'f', message: 'f: no usable rows' });
  assert.deepEqual(problem('{"t":1}\n\n{'), { code: 'invalid-line', source: 'f', line: 3, message: 'f, line 3: invalid JSON' });
  assert.deepEqual(problem('[1,'), { code: 'invalid-array', source: 'f', message: 'f: invalid JSON array' });
  assert.deepEqual(problem('[{"t":1}]'), { code: 'no-usable-rows', source: 'f', firstProblem: { row: 1, reason: 'prompt must be a positive token count' }, message: 'f: no usable rows' });
});

test('alignTraceClock moves only rows read from files', () => {
  const { alignTraceClock } = require('../scenario/trace.js');
  const graph = (clock) => ({ cfg: clock ? { traceClock: clock } : {}, nodes: [
    { traceFile: 'b', trace: [{ t: 110 }, { t: 130 }] }, { traceFile: 'a', trace: [{ t: 100 }] }, { trace: [{ t: 37 }] }, { traceFile: 'c', trace: [] }, { traceFile: 'd', trace: null },
  ] });
  const times = (g) => g.nodes.map((n) => n.trace && n.trace.map((r) => r.t));
  for (const [clock, want] of [[undefined, [[0, 20], [0], [37], [], null]], ['shared', [[10, 30], [0], [37], [], null]]]) {
    const g = graph(clock); alignTraceClock(g); assert.deepEqual(times(g), want, String(clock));
  }
});

test('the CLI facade exports the loader that cli/load-scenario.js owns', () => {
  assert.equal(require('../cli.js').loadScenario, require('../cli/load-scenario.js').loadScenario);
});

/* ---------- user inputs: a node type this build lacks stops a measurement before any result or write ---------- */

const PRIVATE = { id: 'private-7', type: 'company.private', name: 'Private', x: 760, y: 30, p: {} };
// The stock gateway file with a seventh node of a type the stock build does not have.
function privateGateway(dir, rel = 'private.json') {
  const raw = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios/gateway.json'), 'utf8'));
  raw.nodes.push(PRIVATE);
  return write(dir, rel, raw);
}
const PRIVATE_EN = /node "private-7" at \/nodes\/6\/type has type "company\.private", which this build does not include/;

test('loadMeasured refuses a node type this build lacks, naming it; loadScenario still drops it with a warning', (t) => {
  const dir = temp(t), file = privateGateway(dir);
  const MEASURED = `const { loadMeasured } = require(process.argv[1]);
try { const r = loadMeasured(process.argv[2]); console.log(JSON.stringify({ nodes: r.g.nodes.length, warn: r.warn })); }
catch (e) { console.log(JSON.stringify({ error: e.message, fail: e.constructor.name })); }`;
  const measured = (lang, f) => {
    const r = spawnSync(process.execPath, ['-e', MEASURED, path.join(repo, 'cli/load-scenario.js'), f], { encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const en = measured('en', file);
  assert.equal(en.fail, 'Fail');
  assert.match(en.error, PRIVATE_EN);
  assert.ok(en.error.startsWith(file + ': '), en.error);
  assert.match(measured('ru', file).error, /узел «private-7» в \/nodes\/6\/type имеет тип «company\.private», которого нет в этой сборке/);
  assert.deepEqual(measured('en', path.join(repo, 'scenarios/gateway.json')), { nodes: 6, warn: [] }, 'a valid file loads as before');
  const old = load('en', file);
  assert.equal(old.g.nodes.length, 6);
  assert.deepEqual(old.warn, ['Dropped 1 nodes with unknown types or duplicate IDs']);
});

test('userInputErrors picks only an unknown type from the diagnostics and marks it as an error', () => {
  const raw = gatewayWith([{ id: 'n7', type: 'company.private', name: 'Private', x: 0, y: 0, p: { bogus: 1 } }, { id: 'n1', type: 'gateway' }, null]);
  const { diagnostics } = doc.inspectDocument(raw, stock.registry);
  assert.deepEqual(diagnostics.map((d) => d.code), ['unknown-type', 'duplicate-id', 'invalid-node']);
  assert.deepEqual(doc.userInputErrors(diagnostics), [{ code: 'unknown-type', severity: 'error', path: '/nodes/6/type', nodeId: 'n7', type: 'company.private' }]);
  assert.equal(diagnostics[0].severity, 'warning', 'the diagnostics themselves are unchanged');
  assert.deepEqual(doc.userInputErrors(doc.inspectDocument(gatewayWith([]), stock.registry).diagnostics), []);
});

test('unresolvedTraceSources names the sources whose requests are only a file path', () => {
  const { unresolvedTraceSources } = require('../scenario/trace.js');
  const graph = { cfg: {}, nodes: [
    { id: 'f', type: 'source', trace: 'traces/a.jsonl' },
    { id: 'rows', type: 'source', trace: [{ t: 0, prompt: 1, out: 1 }] },
    { id: 'prepared', type: 'source', traceFile: 'b.jsonl', trace: [{ t: 0, prompt: 1, out: 1 }] },
    { id: 'skipped', type: 'source', traceFile: 'c.jsonl', trace: null },
    { id: 'synthetic', type: 'source' },
    { id: 'l', type: 'llm' },
  ] };
  assert.deepEqual(unresolvedTraceSources(graph), [{ nodeId: 'f', path: 'traces/a.jsonl' }, { nodeId: 'skipped', path: 'c.jsonl' }]);
  assert.deepEqual(unresolvedTraceSources(T.template('gateway', 'h')), []);
});

// The commands that measure a scenario: each stops with code 2 and prints no number.
function privateCase(dir) {
  const caseDir = path.join(dir, 'case');
  privateGateway(caseDir, 'scenario.json');
  write(caseDir, 'case.json', { title: 'T', question: 'Q?', scenario: 'scenario.json', run: { duration: '10', seeds: 1 }, variants: { a: { label: 'A', set: [] } }, claims: [] });
  return caseDir;
}

test('measured CLI commands stop with code 2 before any number when a node type is missing from this build', (t) => {
  const dir = temp(t);
  privateGateway(dir); privateCase(dir);
  const gw = path.join(repo, 'scenarios/gateway.json'), short = ['--seeds', '1', '--duration', '10'];
  const commands = [
    ['run', 'private.json', ...short, '--json'],
    ['run', 'private.json', ...short],
    ['compare', 'private.json', '--set-b', '@router.strategy=rr', ...short],
    ['compare', gw, 'private.json', ...short, '--json'],
    ['sweep', 'private.json', '--vary', 'traffic=1,2', ...short, '--csv'],
    ['capacity', 'private.json', '--slo', 'ttft95<=1.5', ...short, '--json'],
    ['backtest', 'private.json', '--obs', path.join(repo, 'examples/observed-window.json'), ...short, '--json'],
    ['case', 'run', 'case', '--json'],
    ['case', 'check', '.'],
  ];
  for (const args of commands) {
    const r = cli('en', dir, ...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', args.join(' '));
    assert.match(r.stderr, /^Error: \S*(private|scenario)\.json: node "private-7" at \/nodes\/6\/type has type "company\.private", which this build does not include/, args.join(' '));
  }
  const ru = cli('ru', dir, 'run', 'private.json', ...short);
  assert.equal(ru.status, 2);
  assert.match(ru.stderr, /^Ошибка: private\.json: узел «private-7» в \/nodes\/6\/type имеет тип «company\.private», которого нет в этой сборке/);
});

test('writing CLI commands refuse a missing node type before writing anything', (t) => {
  const dir = temp(t), file = privateGateway(dir), caseDir = privateCase(dir);
  const before = (f) => fs.readFileSync(f);
  const scenarioBytes = before(file), caseBytes = before(path.join(caseDir, 'case.json'));
  const runs = [
    ['calibrate', '--obs', path.join(repo, 'examples/observed-node.json'), '--apply', 'private.json'],
    ['calibrate', '--obs', path.join(repo, 'examples/observed-node.json'), '--apply', 'private.json', '-o', 'out.json'],
    ['backtest', 'private.json', '--obs', path.join(repo, 'examples/observed-window.json'), '--seeds', '1', '--mark'],
    ['case', 'record', 'case'],
    ['case', 'new', 'fresh', '--from', 'private.json'],
  ];
  for (const args of runs) {
    const r = cli('en', dir, ...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, PRIVATE_EN, args.join(' '));
  }
  assert.deepEqual(before(file), scenarioBytes);
  assert.deepEqual(before(path.join(caseDir, 'case.json')), caseBytes);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['case', 'private.json'], 'no output file and no case directory');
  assert.deepEqual(fs.readdirSync(caseDir).sort(), ['case.json', 'scenario.json']);
});

// The case directory reader is shared by every case command; a Russian user gets the same refusal and no write.
test('case commands refuse a missing node type in Russian too, leaving the case untouched', (t) => {
  const dir = temp(t), caseDir = privateCase(dir), caseFile = path.join(caseDir, 'case.json'), caseBytes = fs.readFileSync(caseFile);
  for (const args of [['case', 'run', 'case', '--json'], ['case', 'check', '.'], ['case', 'record', 'case'], ['case', 'new', 'fresh', '--from', 'case/scenario.json']]) {
    const r = cli('ru', dir, ...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', args.join(' '));
    assert.match(r.stderr, /^Ошибка: \S*scenario\.json: узел «private-7» в \/nodes\/6\/type имеет тип «company\.private», которого нет в этой сборке/, args.join(' '));
  }
  assert.deepEqual(fs.readFileSync(caseFile), caseBytes);
  assert.deepEqual(fs.readdirSync(dir), ['case'], 'no case directory');
});

test('check still reports a file with a missing node type, and names the type and node', (t) => {
  const dir = temp(t);
  privateGateway(dir);
  for (const [lang, line] of [['en', '- Node "private-7" at /nodes/6/type has type "company.private", which this build does not include. Commands that run or rewrite the scenario refuse this file.\n'],
    ['ru', '- Узел «private-7» в /nodes/6/type имеет тип «company.private», которого нет в этой сборке. Команды, которые прогоняют или переписывают сценарий, не примут этот файл.\n']]) {
    const r = cli(lang, dir, 'check', 'private.json');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(line), r.stdout);
  }
  const plain = cli('en', dir, 'check', path.join(repo, 'scenarios/gateway.json'));
  assert.equal(plain.status, 0);
  assert.ok(plain.stdout.endsWith('No issues found.\n'), plain.stdout);
});

test('case new copies a scenario of known types with its trace path when the author has no local trace', (t) => {
  const dir = temp(t);
  const src = write(dir, 'src/s.json', scenario([source('a', 'traces/private.jsonl')]));
  const r = cli('en', dir, 'case', 'new', 'fresh', '--from', src);
  assert.equal(r.status, 0, r.stderr);
  const copy = JSON.parse(fs.readFileSync(path.join(dir, 'fresh/scenario.json'), 'utf8'));
  assert.equal(copy.nodes[0].trace, 'traces/private.jsonl');
  assert.equal(fs.existsSync(path.join(dir, 'src/traces')), false);
});

// A client that replays a recording starts the rows the file holds and reads no rate, so tripling its rate changes
// nothing. The warning names the source and says why; a client without a trace still takes the event.
test('spike on a client that replays a trace is reported as a no-op, in both languages and in both forms of trace', (t) => {
  const dir = temp(t);
  const rows = [{ t: 0, prompt: 100, out: 20 }, { t: 1, prompt: 100, out: 20 }];
  write(dir, 'traffic.jsonl', jsonl(rows));
  const spike = { t: 5, do: 'spike', node: 'a', sec: 10 };
  const files = {
    embedded: write(dir, 'embedded.json', scenario([source('a', rows)], {}, { events: [spike] })),
    file: write(dir, 'file.json', scenario([source('a', 'traffic.jsonl')], {}, { events: [spike] })),
    plain: write(dir, 'plain.json', scenario([source('a')], {}, { events: [spike] })),
  };
  const en = 'Event spike at 5 s has no effect on "A" because it replays a traffic trace';
  const ru = 'Событие spike на 5 с ничего не меняет у «A»: источник воспроизводит запись трафика';
  for (const kind of ['embedded', 'file']) {
    assert.deepEqual(load('en', files[kind]).warn, [en + '.'], kind);
    assert.deepEqual(load('ru', files[kind]).warn, [ru + '.'], kind);
    const r = cli('en', dir, 'check', files[kind]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('- ' + en + '.\n'), r.stdout);
  }
  assert.deepEqual(load('en', files.plain).warn, [], 'a client that generates its own traffic still obeys spike');
  // The event stays in the scenario: it is a warning, not a dropped event.
  const kept = load('en', files.embedded);
  assert.deepEqual(kept.g.events, [{ t: 5, do: 'spike', node: 'a', sec: 10 }]);
});

test('a trace without prefix or shared gets zero cache hit and spreads across replicas under affinity', () => {
  const { Sim, STEP } = require('../sim.js');
  const { sanitize } = require('../types.js');
  const rows = Array.from({ length: 20 }, (_, i) => ({ t: i * 0.5, prompt: 1000, out: 50 }));
  const g = sanitize({
    dir: 'h', cfg: { thr: 75 },
    nodes: [
      { id: 's', type: 'source', name: 'S', x: 0, y: 0, p: { sharedPct: 70, timeout: 60 }, trace: rows },
      { id: 'r', type: 'router', name: 'R', x: 200, y: 0, p: { strategy: 'affinity', spill: false } },
      { id: 'l1', type: 'llm', name: 'LLM-1', x: 400, y: 0, p: { cacheK: 400 } },
      { id: 'l2', type: 'llm', name: 'LLM-2', x: 400, y: 120, p: { cacheK: 400 } },
    ],
    edges: [{ from: 's', to: 'r' }, { from: 'r', to: 'l1' }, { from: 'r', to: 'l2' }],
  });
  const sim = new Sim(g, 7);
  for (let i = 0; i < 2000; i++) sim.step(STEP);
  const sm = sim.summary(75, true);
  assert.equal(sm.hit, 0, 'unlabelled trace rows do not fabricate shared prefix cache hits');
  const c1 = sim.R('l1').nCalls, c2 = sim.R('l2').nCalls;
  assert.ok(c1 > 0 && c2 > 0, `affinity spreads unlabelled trace requests across replicas (got ${c1} and ${c2})`);
});
