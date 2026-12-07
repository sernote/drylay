'use strict';
// The node catalog and the engine contract: node test/engine-contract.js
// Old behavior of ordinary services, guardrails and the cache is pinned by values recorded on the code before it moved.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const { Sim, STEP } = require('../sim.js');
const T = require('../types.js');
const { bundle } = require('../build.js');
const { privateEdition, INDEX, RECORDED_CLIENT } = require('./private-node.js');

const PALETTE = ['source', 'gateway', 'router', 'classifier', 'agent', 'service', 'llm', 'api', 'embedder', 'reranker', 'vectordb', 'cache', 'guardrails', 'tools'];
const N = (id, type, p = {}, y = 0) => ({ id, type, name: id, x: 0, y, p: { ...T.defaults(type), ...p } });
const chain = (blockPct) => ({
  dir: 'h', cfg: { thr: 75 },
  nodes: [N('g', 'guardrails', { conc: 1, ms: 200, blockPct }), N('s', 'service', { conc: 1, ms: 300 }, 10)],
  edges: [{ id: 'e', from: 'g', to: 's' }],
});
const steps = (sim, n) => { for (let i = 0; i < n; i++) sim.step(STEP); return sim; };
// Four requests enter guardrails at once; each finish is [request, time, ok, error].
function serve(sim, entry = 'g', count = 4) {
  const log = [];
  for (let i = 0; i < count; i++) sim.call(entry, { id: i, prompt: 100 }, (ok, err) => log.push([i, sim.t, ok, err ?? null]));
  return log;
}

/* ---------- behavior recorded before the catalog ---------- */

// Recorded on c91c8bb, seed 1: one slot each, guardrails 200 ms, then a 300 ms service. Guardrails reads the shared
// generator once per finished work even at 0 and 100 %, so the next number of the run is part of the record.
const RECORDED = {
  0: { log: [[0, 0.44443418224600695, true, null], [1, 0.7309072071439028, true, null], [2, 0.858968939488976, true, null], [3, 1.152594304402642, true, null]], nIn: 4, next: 0.28586167353205383 },
  100: { log: [[0, 0.27270230231997444, false, 'blocked'], [1, 0.5620297385378447, false, 'blocked'], [2, 0.6758509918218664, false, 'blocked'], [3, 0.9871454571905883, false, 'blocked']], nIn: 0, next: 0.13893358339555562 },
  50: { log: [[0, 0.44443418224600695, true, null], [2, 0.7002921206617441, false, 'blocked'], [1, 0.7309072071439028, true, null], [3, 0.7963116312523284, false, 'blocked']], nIn: 2, next: 0.48914389545097947 },
};
for (const blockPct of [0, 100, 50]) {
  test(`guardrails at ${blockPct} % and a delayed service keep the recorded times, outcomes and random numbers`, () => {
    const sim = new Sim(chain(blockPct), 1), log = serve(sim);
    steps(sim, 300);
    assert.deepEqual({ log, nIn: sim.R('s').nIn, next: sim.rand() }, RECORDED[blockPct]);
  });
}

test('resetting the statistics between the call and the timer keeps the queue, the timers and the generator', () => {
  const sim = new Sim(chain(50), 1), log = serve(sim);
  steps(sim, 10);
  const queued = sim.R('g').queue;
  assert.equal(queued.length, 3, 'one request is served and three wait');
  sim.resetStats();
  assert.equal(sim.R('g').queue, queued);
  steps(sim, 290);
  assert.deepEqual({ log, next: sim.rand() }, { log: RECORDED[50].log, next: RECORDED[50].next });
});

test('two runs of one graph and two nodes of one type keep separate queues and counters', () => {
  const g = {
    dir: 'h', cfg: { thr: 75 },
    nodes: [N('a', 'guardrails', { conc: 1, ms: 200, blockPct: 0 }), N('b', 'guardrails', { conc: 1, ms: 200, blockPct: 0 }, 10)], edges: [],
  };
  const one = new Sim(g, 1), two = new Sim(g, 1);
  serve(one, 'a', 2); serve(one, 'b', 3); serve(two, 'a', 1);
  steps(one, 2); steps(two, 2);
  assert.deepEqual([one.R('a').queue.length, one.R('b').queue.length, two.R('a').queue.length], [1, 2, 0]);
  assert.deepEqual([one.R('a').nIn, one.R('b').nIn, two.R('a').nIn, two.R('b').nIn], [2, 3, 1, 0]);
});

/* ---------- the catalog ---------- */

const { createRegistry } = require('../core/registry.js');
const { createSimulator } = require('../core/sim.js');
const { createScenarioTools } = require('../scenario/document.js');
const stock = require('../nodes/index.js');
const service = require('../nodes/families/service.js');

const custom = (over = {}) => ({
  id: 'probe', family: service.family, label: ['Probe', 'Проба'], group: ['Controls', 'Контроль'], icon: 'M3 9h12',
  fields: service.fields(1, 100, [{ k: 'limit', label: ['Limit', 'Лимит'], def: 5, min: 0 }]), ...over,
});

test('the stock catalog lists the 14 types in palette order, and every facade uses it', () => {
  assert.deepEqual(stock.registry.ids, PALETTE);
  assert.deepEqual(Object.keys(T.TYPES), PALETTE);
  assert.equal(stock.registry.get('guardrails').family, 'service');
  assert.equal(stock.registry.get('tools').family, 'service');
  assert.equal(stock.registry.get('llm').family, 'llm');
  assert.equal(new Sim(chain(0), 1).registry, stock.registry);
});

test('two catalogs built from the same list are separate, and a test catalog leaves the stock one unchanged', () => {
  const a = createRegistry(stock.definitions), b = createRegistry([...stock.definitions, custom()]);
  assert.notEqual(a, b);
  assert.notEqual(a, stock.registry);
  assert.deepEqual(a.ids, PALETTE);
  assert.deepEqual(b.ids, [...PALETTE, 'probe']);
  assert.equal(stock.registry.has('probe'), false);
  assert.equal(T.TYPES.probe, undefined);
  assert.equal(createScenarioTools(b).TYPES.probe.label, 'Probe');
});

// Switching the language rebuilds the labels of the stock tables only. A test catalog subscribes to nothing: dropped,
// it is never read again; kept, it refreshes its own labels on request.
test('a language switch relabels the stock types in place and leaves dropped test catalogs alone', (t) => {
  const i18n = require('../i18n.js'), was = i18n.lang;
  t.after(() => i18n.set(was));
  i18n.set('en');
  let reads = 0;
  const counted = (registry) => ({ ids: registry.ids, has: registry.has, get: (id) => { reads++; return registry.get(id); } });
  for (let i = 0; i < 20; i++) createScenarioTools(counted(createRegistry([...stock.definitions, custom()])));
  const kept = createScenarioTools(createRegistry([...stock.definitions, custom()]));
  const types = T.TYPES, keptTypes = kept.TYPES, sim = new Sim(chain(0), 1);
  reads = 0;
  i18n.set('ru');
  assert.equal(reads, 0, 'a dropped catalog is not read on a language switch');
  assert.equal(T.TYPES, types);
  assert.deepEqual([T.TYPES.service.label, T.TYPES.guardrails.fields.at(-2).label], ['Сервис', 'Блокирует, % запросов']);
  assert.deepEqual(T.defaults('guardrails'), { conc: 32, ms: 30, queueMax: 500, blockPct: 1, costHour: 0 });
  assert.equal(sim.registry, stock.registry);
  assert.equal(kept.TYPES.probe.label, 'Probe', 'a kept test catalog waits for its own refresh');
  kept.refreshLocale();
  assert.equal(kept.TYPES, keptTypes);
  assert.deepEqual([kept.TYPES.probe.label, kept.TYPES.service.label], ['Проба', 'Сервис']);
  i18n.set('en');
  assert.equal(T.TYPES.service.label, 'Service');
});

test('catalog lookups ignore prototype keys', () => {
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(stock.registry.get(key), undefined, key);
    assert.equal(stock.registry.has(key), false, key);
    assert.equal(T.TYPES[key], undefined, key);
  }
});

test('a type and its fields are shared data: a run keeps its state outside them', () => {
  const type = stock.registry.get('guardrails');
  assert.ok(Object.isFrozen(type) && Object.isFrozen(type.fields) && type.fields.every(Object.isFrozen));
  const sim = new Sim(chain(0), 1);
  serve(sim); steps(sim, 300);
  assert.equal(Object.isFrozen(stock.registry.get('guardrails')), true);
  assert.equal(stock.registry.get('guardrails'), type);
});

for (const [name, list, problem] of [
  ['a repeated type id', () => [custom(), custom()], /"probe".*repeat/i],
  ['a repeated field key', () => [custom({ fields: [...service.fields(1, 1), { k: 'ms', label: 'Again', def: 1 }] })], /"probe".*"ms".*repeat/i],
  ['an unknown family', () => [custom({ family: 'servce' })], /"probe".*family.*servce/i],
  ['a default outside the range', () => [custom({ fields: [{ k: 'limit', label: 'Limit', def: 101, min: 0, max: 100 }] })], /"probe".*"limit".*default/i],
  ['a default that is not an option', () => [custom({ fields: [{ k: 'mode', label: 'Mode', def: 'c', options: [['a', 'A'], ['b', 'B']] }] })], /"probe".*"mode".*default/i],
  ['a flag with a non-boolean default', () => [custom({ fields: [{ k: 'on', label: 'On', def: 1, bool: true }] })], /"probe".*"on".*default/i],
  ['no request handler', () => [custom({ family: { id: 'empty', behavior: () => ({}) } })], /"probe".*onRequest/],
  ['no icon', () => [custom({ icon: undefined })], /"probe".*icon/],
]) {
  test(`${name} stops the catalog and names the type`, () => {
    assert.throws(() => createRegistry(list()), (e) => { assert.match(e.message, problem); return true; });
  });
}

// In a test catalog: probe(conc 1) → child. afterService sees the slot released and the next work already started.
function probeRun(afterService) {
  const registry = createRegistry([...stock.definitions, custom({ afterService })]);
  const tools = createScenarioTools(registry);
  const g = {
    dir: 'h', cfg: { thr: 75 },
    nodes: [{ id: 'p', type: 'probe', name: 'p', x: 0, y: 0, p: tools.defaults('probe') }, { id: 'c', type: 'service', name: 'c', x: 0, y: 10, p: tools.defaults('service') }],
    edges: [{ id: 'e', from: 'p', to: 'c' }],
  };
  return createSimulator(g, 1, registry);
}

test('afterService runs after the slot is released and the queued work started, then the current children are called', () => {
  const seen = [];
  const sim = probeRun((ctx, node, state, req) => { seen.push([req.id, state.busy, state.queue.length, sim.R('c').nIn, ctx.now() === sim.t]); });
  const log = serve(sim, 'p', 2);
  steps(sim, 300);
  assert.deepEqual(seen, [[0, 1, 0, 0, true], [1, 0, 0, 1, true]]);
  assert.deepEqual(log.map(([i, , ok, err]) => [i, ok, err]), [[0, true, null], [1, true, null]]);
  assert.equal(sim.R('c').nIn, 2);
});

test('an error code from afterService finishes the request without calling the children', () => {
  const sim = probeRun((ctx, node, state, req) => (req.id === 0 ? 'refused' : undefined));
  const log = serve(sim, 'p', 2);
  steps(sim, 300);
  assert.deepEqual(log.map(([i, , ok, err]) => [i, ok, err]), [[0, false, 'refused'], [1, true, null]]);
  assert.equal(sim.R('c').nIn, 1);
});

test('a work whose node went down finishes with down and skips afterService', () => {
  let calls = 0;
  const sim = probeRun(() => { calls++; });
  const log = serve(sim, 'p', 1);
  steps(sim, 5);
  sim.kill('p');
  steps(sim, 300);
  assert.deepEqual(log.map(([i, , ok, err]) => [i, ok, err]), [[0, false, 'down']]);
  assert.equal(calls, 0);
});

test('the catalog modules do not load the facades, and the core does not load node modules', () => {
  const modulesOf = (entry) => [...bundle(entry, repo).matchAll(/^"([^"]+)": \[/gm)].map((m) => m[1]);
  for (const entry of ['nodes/index.js', 'core/sim.js', 'core/registry.js', 'scenario/document.js']) {
    const loaded = modulesOf(entry);
    assert.ok(!loaded.includes('types.js') && !loaded.includes('sim.js'), `${entry} loads a facade: ${loaded}`);
    assert.ok(!loaded.some((m) => m.startsWith('ui/')), `${entry} loads the editor: ${loaded}`);
    if (entry !== 'nodes/index.js') assert.ok(!loaded.some((m) => m.startsWith('nodes/')), `${entry} loads node modules: ${loaded}`);
  }
});

/* ---------- a private node: its definition and one line in the list ---------- */

test('a private service node works through the facades, the schema, --set and import/export', (t) => {
  const edition = privateEdition();
  t.after(edition.remove);
  const { dir } = edition;
  const P = require(path.join(dir, 'types.js')), { Sim: PrivateSim } = require(path.join(dir, 'sim.js'));
  assert.deepEqual(Object.keys(P.TYPES), [...PALETTE, 'promptlimit']);
  assert.equal(Object.keys(T.TYPES).length, 14, 'the stock edition keeps 14 types');

  // One request of 100 prompt tokens: the child is called at a limit of 100 and not at 99.
  const callsAtLimits = [], outcomes = [];
  for (const maxPrompt of [100, 99]) {
    const g = P.sanitize({ nodes: [
      { id: 'l', type: 'promptlimit', name: 'Limit', p: { maxPrompt } },
      { id: 's', type: 'service', name: 'Backend', y: 10 },
    ], edges: [{ from: 'l', to: 's' }] });
    const sim = new PrivateSim(g, 1), log = serve(sim, 'l', 1);
    steps(sim, 100);
    callsAtLimits.push(sim.R('s').nIn);
    outcomes.push(log.map(([, , ok, err]) => [ok, err]));
  }
  assert.deepEqual(callsAtLimits, [1, 0]);
  assert.deepEqual(outcomes, [[[true, null]], [[false, 'prompt_limit']]]);

  const raw = { nodes: [
    { id: 'c', type: 'source', name: 'Client', x: 0, y: 0, trace: [{ t: 0, prompt: 100, out: 10 }] },
    { id: 'l', type: 'promptlimit', name: 'Limit', x: 200, y: 0, p: { maxPrompt: 100 } },
    { id: 's', type: 'service', name: 'Backend', x: 400, y: 0 },
  ], edges: [{ from: 'c', to: 'l' }, { from: 'l', to: 's' }] };
  const back = P.exportScenario(P.sanitize(raw));
  assert.deepEqual(back.nodes[1], { id: 'l', type: 'promptlimit', name: 'Limit', x: 200, y: 0, p: { ...P.defaults('promptlimit'), maxPrompt: 100 } });
  assert.deepEqual(P.exportScenario(P.sanitize(back)), back);

  const env = { ...process.env, DRYLAY_LANG: 'en' };
  const file = path.join(dir, 'limit.json');
  require('node:fs').writeFileSync(file, JSON.stringify(raw));
  const cli = (...args) => spawnSync(process.execPath, [path.join(dir, 'cli.js'), ...args], { cwd: dir, encoding: 'utf8', env });
  const schema = cli('schema').stdout;
  assert.match(schema, /promptlimit/);
  assert.match(schema, /maxPrompt/);
  assert.doesNotMatch(execFileSync(process.execPath, ['cli.js', 'schema'], { cwd: repo, encoding: 'utf8', env }), /promptlimit/);
  assert.equal(cli('check', file).status, 0);
  const run = (limit) => JSON.parse(cli('run', file, '--seeds', '1', '--set', `Limit.maxPrompt=${limit}`, '--json').stdout);
  const [pass, refuse] = [run(100), run(99)];
  assert.deepEqual([pass.errors, refuse.errors], [{}, { prompt_limit: 1 }]);
  const backend = (r) => r.nodes.find((n) => n.name === 'Backend').rps;
  assert.ok(backend(pass) > 0 && backend(refuse) === 0, 'the child is called only under the limit');
  const wrong = cli('run', file, '--set', 'Limit.maxPrompts=1');
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /maxPrompt/);
});

// The private tool of the browser suite "service" through the CLI of its edition: it calls no other node, an agent
// calling only it has no model, a flush changes it and a slowdown does not, and a changed processing time drops
// calibrated evidence while the queue capacity does not.
test('a private type’s terminal port, tool role, actions and calibration fields reach its CLI', (t) => {
  const edition = privateEdition({ files: { kbindex: INDEX } });
  t.after(edition.remove);
  const { dir } = edition, env = { ...process.env, DRYLAY_LANG: 'en' };
  const file = path.join(dir, 'index.json');
  require('node:fs').writeFileSync(file, JSON.stringify({ basis: 'calibrated', basisNote: 'fitted on 2026-11-30',
    nodes: [
      { id: 'c', type: 'source', name: 'Client', x: 0, y: 0, p: { rps: 2 } },
      { id: 'a', type: 'agent', name: 'Agent', x: 200, y: 0 },
      { id: 'k', type: 'kbindex', name: 'Index', x: 400, y: 0 },
      { id: 's', type: 'service', name: 'Backend', x: 600, y: 0 },
    ],
    edges: [{ from: 'c', to: 'a' }, { from: 'a', to: 'k' }, { from: 'k', to: 's' }],
    events: [{ t: 5, do: 'flush', node: 'Index' }, { t: 6, do: 'slow', node: 'Index' }] }));
  const cli = (...args) => spawnSync(process.execPath, [path.join(dir, 'cli.js'), ...args], { cwd: dir, encoding: 'utf8', env });
  const check = cli('check', file);
  assert.equal(check.status, 0);
  assert.deepEqual(check.stdout.split('\n').filter((line) => line.startsWith('- ')), [
    '- Event slow at 6 s has no effect on "Index" (kbindex).',
    '- Dropped 1 edges due to missing nodes, cycles or disallowed connections',
    '- Traffic cannot reach these nodes: "Backend".',
    '- Agent "Agent" calls only tools and has no model to call. Requests will fail with no upstream.',
  ]);
  const basis = (set) => JSON.parse(cli('run', file, '--seeds', '1', '--duration', '20', '--warmup', '0', '--set', set, '--json').stdout).basis;
  assert.deepEqual(['Index.ms=10', 'Index.ms=40', 'Index.queueMax=10'].map(basis), ['assumed', 'calibrated', 'calibrated']);
});

// A private client that reuses the stock source under another id is of the source family. Its edition's CLI reads,
// checks and measures it as the stock client in the same diagram: embedded rows, a trace file, a missing file, the
// trace and daily windows, the traffic multiplier, the capacity base and the graph rules of a client.
test('a private type of the source family reads, checks and runs as the stock client in its edition’s CLI', (t) => {
  const edition = privateEdition({ files: { 'recorded-client': RECORDED_CLIENT } });
  t.after(edition.remove);
  const { dir } = edition, fs = require('node:fs'), env = { ...process.env, DRYLAY_LANG: 'en' };
  fs.writeFileSync(path.join(dir, 'requests.jsonl'), [0, 1, 3].map((s) => JSON.stringify({ ts: `2026-11-20T10:00:0${s}.000Z`, prompt_tokens: 40, completion_tokens: 15 }) + '\n').join(''));
  const rows = [0, 1, 3].map((s) => ({ t: s, prompt: 40, out: 15 }));
  // The client "feed" calls an ordinary service; extra nodes, clients unless they name their type, and edges follow.
  const scenario = (type, name, feed, nodes = [], edges = []) => {
    const file = path.join(dir, `${name}-${type}.json`);
    fs.writeFileSync(file, JSON.stringify({ dir: 'h', cfg: { thr: 75 },
      nodes: [{ id: 'feed', type, name: 'Measured feed', x: 0, y: 0, ...feed }, { id: 'sink', type: 'service', name: 'Service', x: 200, y: 0, p: { ms: 0, conc: 2 } }, ...nodes.map((n) => ({ type, ...n }))],
      edges: [{ from: 'feed', to: 'sink' }, ...edges] }));
    return file;
  };
  const cli = (...args) => spawnSync(process.execPath, [path.join(dir, 'cli.js'), ...args], { cwd: dir, encoding: 'utf8', env });
  const ONE = ['--seed', '1', '--seeds', '1', '--json'];
  const cases = {
    rows: [{ p: { rps: 0 }, trace: rows }, (f) => cli('run', f, '--duration', '20', '--warmup', '0', ...ONE)],
    file: [{ p: { rps: 0 }, trace: 'requests.jsonl' }, (f) => cli('run', f, ...ONE)],
    missing: [{ p: { rps: 0 }, trace: 'missing-feed.jsonl' }, (f) => cli('run', f, ...ONE)],
    traffic: [{ p: { rps: 1 } }, (f) => cli('run', f, '--duration', '60', '--set', 'traffic=2', ...ONE)],
    day: [{ p: { rps: 0.5, profile: 'day' } }, (f) => cli('run', f, ...ONE)],
    capacity: [{ p: { rps: 1 } }, (f) => cli('capacity', f, '--slo', 'okShare>=0', '--duration', '10', ...ONE)],
    check: [{ p: { rps: 0 }, trace: rows, nodes: [{ id: 'idle', name: 'Idle', x: 0, y: 200, p: {} }, { id: 'side', type: 'service', name: 'Side', x: 200, y: 200, p: {} }],
      edges: [{ from: 'side', to: 'feed' }] }, (f) => cli('check', f)],
  };
  const outcome = (type, name) => {
    const [{ nodes, edges, ...feed }, command] = cases[name];
    const file = scenario(type, name, feed, nodes, edges), r = command(file);
    const plain = (text) => text.replaceAll(file, '<scenario>').replaceAll('recorded-client', 'source');
    return { status: r.status, stdout: plain(r.stdout), stderr: plain(r.stderr) };
  };
  for (const name of Object.keys(cases)) assert.deepEqual(outcome('recorded-client', name), outcome('source', name), name);
  const stock = (name) => outcome('source', name);
  assert.deepEqual(['rows', 'file'].map((name) => JSON.parse(stock(name).stdout).runs[0].arr), [3, 3], 'the stock client replays three requests');
  assert.equal(JSON.parse(stock('file').stdout).duration, 33, 'a recording plays to its last request plus 30 s');
  assert.equal(JSON.parse(stock('day').stdout).duration, 2880, 'a daily profile runs one compressed day');
  assert.equal(JSON.parse(stock('capacity').stdout).baseRps, 1);
  assert.deepEqual([stock('missing').status, stock('missing').stderr], [2, `Error: Could not read traffic trace ${path.join(dir, 'missing-feed.jsonl')}\n`]);
  assert.deepEqual(stock('check').stdout.split('\n').filter((line) => /^- |^Client/.test(line)), [
    'Client "Measured feed": embedded trace, requests: 3, last arrival: 3 s.',
    '- Dropped 1 edges due to missing nodes, cycles or disallowed connections',
    '- Traffic cannot reach these nodes: "Side".',
    '- Client "Idle" has no connections.',
  ]);
});

// A private copy of the stock agent or router under another id keeps its family, so check warns about it as about the
// stock node: an agent that calls only a tool has no model, and a cascade with three outputs starves the middle one.
test('check warns about a private agent or cascade router as about the stock one', (t) => {
  const clone = (family) => `'use strict';\nconst base = require('./${family}.js');\nmodule.exports = { ...base, id: 'team-${family}' };\n`;
  const edition = privateEdition({ files: { 'team-agent': clone('agent'), 'team-router': clone('router') } });
  t.after(edition.remove);
  const { dir } = edition, fs = require('node:fs'), env = { ...process.env, DRYLAY_LANG: 'en' };
  const graphs = {
    agent: (type) => ({ nodes: [{ id: 'x', type, name: 'Policy', p: {} }, { id: 'a', type: 'tools', name: 'Only tool' }] }),
    router: (type) => ({ nodes: [{ id: 'x', type, name: 'Policy', p: { strategy: 'cascade' } }, ...[0, 1, 2].map((i) => ({ id: String(i), type: 'api', name: `Model ${i}`, x: 400, y: 200 * i }))] }),
  };
  const check = (family, type) => {
    const { nodes } = graphs[family](type), file = path.join(dir, `${type}.json`);
    fs.writeFileSync(file, JSON.stringify({ dir: 'h', nodes: [{ id: 's', type: 'source', name: 'Client' }, ...nodes],
      edges: [{ from: 's', to: 'x' }, ...nodes.slice(1).map((n) => ({ from: 'x', to: n.id }))] }));
    const r = spawnSync(process.execPath, [path.join(dir, 'cli.js'), 'check', file], { cwd: dir, encoding: 'utf8', env });
    return { status: r.status, stdout: r.stdout.replace(file, '<scenario>'), stderr: r.stderr };
  };
  for (const [family, warning] of [['agent', 'Agent "Policy" calls only tools and has no model to call.'], ['router', 'The middle outputs ("Model 1") only receive traffic']]) {
    const stock = check(family, family);
    assert.ok(stock.stdout.includes(warning), stock.stdout);
    assert.deepEqual(check(family, `team-${family}`), stock, family);
  }
});

/* ---------- the timed cache ---------- */

// cache → child service. The cache looks up for ms, then answers itself on a hit or calls its current children.
const cached = (cacheP, childP = { ms: 0 }, edge = true) => ({
  dir: 'h', cfg: { thr: 75 },
  nodes: [N('c', 'cache', cacheP), N('s', 'service', childP, 10)],
  edges: edge ? [{ id: 'e', from: 'c', to: 's' }] : [],
});
// Calls the cache once; each finish is [ok, error].
function ask(sim, entry = 'c', req = { id: 0, prompt: 100 }) {
  const finishes = [];
  sim.call(entry, req, (ok, err) => finishes.push([ok, err ?? null]));
  return finishes;
}

test('a cache that goes down during its lookup still calls its child, and its caller gets one down', () => {
  const sim = new Sim(cached({ ms: 1000, hitPct: 0 }), 1), parentFinishes = ask(sim);
  steps(sim, 20);
  sim.kill('c');
  steps(sim, 180);
  assert.deepEqual(parentFinishes, [[false, 'down']]);
  assert.equal(sim.R('s').nIn, 1);
});

test('a cache restored before its lookup ends still answers its caller once with down', () => {
  const sim = new Sim(cached({ ms: 1000, hitPct: 0 }), 1), parentFinishes = ask(sim);
  steps(sim, 20); sim.kill('c');
  steps(sim, 30); sim.restore('c');
  steps(sim, 150);
  assert.deepEqual(parentFinishes, [[false, 'down']]);
  assert.equal(sim.R('s').nIn, 1);
});

test('without a failure the cache answers once after its child', () => {
  const sim = new Sim(cached({ ms: 1000, hitPct: 0 }), 1), parentFinishes = ask(sim);
  steps(sim, 200);
  assert.deepEqual(parentFinishes, [[true, null]]);
  assert.equal(sim.R('s').nIn, 1);
});

test('a hit without children has no generation, and a miss without children has no upstream', () => {
  const hit = new Sim(cached({ ms: 3, hitPct: 100 }, {}, false), 1), req = { id: 0, prompt: 100, tpot: 5 }, hitFinishes = ask(hit, 'c', req);
  steps(hit, 10);
  assert.deepEqual(hitFinishes, [[true, null]]);
  assert.equal(req.tpot, null);
  const miss = new Sim(cached({ ms: 3, hitPct: 0 }, {}, false), 1), missFinishes = ask(miss);
  steps(miss, 10);
  assert.deepEqual(missFinishes, [[false, 'no_upstream']]);
});

test('the lookup time is read at the call, the hit rate and the children when the lookup ends', () => {
  const sim = new Sim(cached({ ms: 1000, hitPct: 0 }, { ms: 0 }, false), 1), req = { id: 0, prompt: 100, tpot: 5 }, log = [];
  sim.call('c', req, (ok, err) => log.push([sim.t, ok, err ?? null]));
  steps(sim, 50);
  sim.g.nodes[0].p.ms = 0;
  sim.g.edges.push({ id: 'e', from: 'c', to: 's' }); sim.touch();
  steps(sim, 150);
  assert.equal(log.length, 1);
  assert.ok(Math.abs(log[0][0] - 1.002) < 1e-9, `the child answered after the lookup of 1 s: ${log[0][0]}`);
  assert.deepEqual([log[0][1], log[0][2], sim.R('s').nIn, req.tpot], [true, null, 1, 5]);
  const late = new Sim(cached({ ms: 1000, hitPct: 0 }), 1), lateReq = { id: 0, prompt: 100, tpot: 5 }, lateFinishes = ask(late, 'c', lateReq);
  steps(late, 50);
  late.g.nodes[0].p.hitPct = 100;
  steps(late, 150);
  assert.deepEqual([lateFinishes, late.R('s').nIn, lateReq.tpot], [[[true, null]], 0, null]);
});

// Recorded on 75dad7e, seed 1: two branches "cache, then a one-slot service" share the run's generator. Four requests
// enter each cache at 0 s, alternating between the branches; each finish is [cache, request, time, ok, error, tpot].
const BRANCHES = {
  'lookups of 100 and 250 ms': {
    ms: [100, 250],
    log: [['c1', 1, 0.101, true, null, null], ['c2', 2, 0.251, true, null, null], ['c2', 0, 0.36391831240403877, true, null, 5], ['c1', 0, 0.373535077396285, true, null, 5], ['c2', 1, 0.45993782299462305, true, null, 5], ['c2', 3, 0.7455000967949412, true, null, 5], ['c1', 2, 0.7774704654214113, true, null, 5], ['c1', 3, 1.0710958303350773, true, null, 5]],
    nIn: [3, 3], next: 0.28586167353205383,
  },
  'equal lookups that end at the same moment': {
    ms: [100, 100],
    log: [['c2', 0, 0.101, true, null, null], ['c2', 2, 0.101, true, null, null], ['c2', 1, 0.21391831240403877, true, null, 5], ['c2', 3, 0.3099378229946231, true, null, 5], ['c1', 0, 0.5689416980530829, true, null, 5], ['c1', 1, 0.9728770860782092, true, null, 5], ['c1', 2, 1.4012204967786865, true, null, 5], ['c1', 3, 1.6948458616923525, true, null, 5]],
    nIn: [4, 2], next: 0.28586167353205383,
  },
};
for (const [name, want] of Object.entries(BRANCHES)) {
  test(`two cache branches with ${name} keep the recorded times, outcomes and random numbers`, () => {
    const g = {
      dir: 'h', cfg: { thr: 75 },
      nodes: [N('c1', 'cache', { ms: want.ms[0], hitPct: 50 }), N('s1', 'service', { conc: 1, ms: 300 }, 10), N('c2', 'cache', { ms: want.ms[1], hitPct: 50 }, 20), N('s2', 'service', { conc: 1, ms: 200 }, 30)],
      edges: [{ id: 'e1', from: 'c1', to: 's1' }, { id: 'e2', from: 'c2', to: 's2' }],
    };
    const sim = new Sim(g, 1), log = [];
    for (let i = 0; i < 4; i++) for (const c of ['c1', 'c2']) {
      const req = { id: i, prompt: 100, tpot: 5 };
      sim.call(c, req, (ok, err) => log.push([c, i, sim.t, ok, err ?? null, req.tpot]));
    }
    steps(sim, 300);
    assert.deepEqual({ log, nIn: [sim.R('s1').nIn, sim.R('s2').nIn], next: sim.rand() }, { log: want.log, nIn: want.nIn, next: want.next });
  });
}

// Recorded on 75dad7e, seed 1: two requests wait in a 1 s lookup, the statistics are reset at 0.5 s.
test('resetting the statistics during the lookup keeps its timer, its answer and the generator', () => {
  const sim = new Sim(cached({ ms: 1000, hitPct: 0 }, { conc: 1, ms: 300 }), 1), log = [];
  for (let i = 0; i < 2; i++) sim.call('c', { id: i, prompt: 100 }, (ok, err) => log.push([i, sim.t, ok, err ?? null]));
  steps(sim, 50);
  sim.resetStats();
  steps(sim, 250);
  assert.deepEqual({ log, cache: [sim.R('c').nIn, sim.R('c').nErr], child: sim.R('s').nIn, next: sim.rand() }, {
    log: [[0, 1.4359911543268051, true, null], [1, 1.7075262317230901, true, null]],
    cache: [0, 0], child: 2, next: 0.6128388606011868,
  });
});

/* ---------- a type with its own timed handler ---------- */

// The model context a type may use, and nothing else: no simulator, no transitional handlers.
const MODEL_CONTEXT = ['now', 'after', 'random', 'lognormal', 'slowFactor', 'callChildren', 'children'];
const modelContext = (sim) => Object.freeze(Object.fromEntries(MODEL_CONTEXT.map((k) => [k, sim.ctx[k]])));

test('a test catalog type with its own handler waits, reads its current children and calls them', () => {
  const seen = [];
  const relay = {
    id: 'relay', family: { id: 'relay', behavior: () => ({}) }, label: 'Relay', group: 'Test', icon: 'M3 9h12', fields: [],
    onRequest: (ctx, node, state, req, finish) => {
      const start = ctx.now();
      ctx.after(0.5, () => {
        seen.push([ctx.now() - start, ctx.children(node.id).map((e) => e.to)]);
        ctx.callChildren(node, req, finish);
      });
    },
  };
  const registry = createRegistry([...stock.definitions, relay]);
  const tools = createScenarioTools(registry);
  const g = {
    dir: 'h', cfg: { thr: 75 },
    nodes: [{ id: 'r', type: 'relay', name: 'r', x: 0, y: 0, p: {} }, { id: 'a', type: 'service', name: 'a', x: 0, y: 20, p: tools.defaults('service') }, { id: 'b', type: 'service', name: 'b', x: 0, y: 10, p: tools.defaults('service') }],
    edges: [{ id: 'ra', from: 'r', to: 'a' }],
  };
  const sim = createSimulator(g, 1, registry), finishes = ask(sim, 'r');
  steps(sim, 20);
  g.edges.push({ id: 'rb', from: 'r', to: 'b' }); sim.touch();
  steps(sim, 100);
  assert.deepEqual(seen, [[0.5, ['b', 'a']]]);
  assert.deepEqual(finishes, [[true, null]]);
  assert.deepEqual([sim.R('a').nIn, sim.R('b').nIn], [1, 1]);
  assert.ok(!Object.values(sim.ctx).includes(sim), 'the context does not hand out the simulator');
});

test('the stock cache needs only the model context', () => {
  for (const [hitPct, want] of [[100, [[[true, null]], 0, null]], [0, [[[true, null]], 1, 5]]]) {
    const sim = new Sim(cached({ ms: 100, hitPct }), 1), req = { id: 0, prompt: 100, tpot: 5 }, finishes = [];
    stock.registry.get('cache').onRequest(modelContext(sim), sim.node('c'), sim.R('c'), req, (ok, err) => finishes.push([ok, err ?? null]));
    steps(sim, 50);
    assert.deepEqual([finishes, sim.R('s').nIn, req.tpot], want, `hit rate ${hitPct} %`);
  }
});

/* ---------- ingress: the classifier, the gateway and the service variants ---------- */

// A request as a source makes it: 1000 prompt tokens with a shared prefix of 600 and a 20-token answer.
const ingressReq = (id) => ({ id, src: 'c', prefix: 0, session: null, prompt: 1000, shared: 600, out: 20, tpot: null });
const graph = (nodes, edges) => ({ dir: 'h', cfg: { thr: 75 }, nodes, edges: edges.map(([from, to], i) => ({ id: 'e' + i, from, to })) });
const PAID = { ttftMs: 100, tps: 100 };   // an external API that bills every token it reads and writes
// Calls the entry with `count` requests at 0 s, lets act(sim) intervene, then runs to `total` steps. Each finish is
// [request, time, ok, error].
function drive(g, count, entry, act = () => {}, total = 500) {
  const sim = new Sim(g, 1), log = [], reqs = [];
  for (let i = 0; i < count; i++) {
    const req = ingressReq(i); reqs.push(req);
    sim.call(entry, req, (ok, err) => log.push([i, sim.t, ok, err ?? null]));
  }
  act(sim);
  steps(sim, total - Math.round(sim.t / STEP));
  return { sim, log, reqs };
}
const paidChild = (sim, id = 'a') => { const r = sim.R(id); return { nIn: r.nIn, nErr: r.nErr, tIn: r.tIn, tOut: r.tOut, cost: r.cost }; };
const report = (sim) => sim.nodeReport().map((r) => [r.id, r.rps, r.errShare, r.cost]);
// A parent with its own 1 s timer, then a paid API. With fail, the parent goes down at 0.2 s, inside its timer.
function timedParent(type, p, fail) {
  const g = graph([N('x', type, p), N('a', 'api', PAID, 10)], [['x', 'a']]);
  const { sim, log } = drive(g, 2, 'x', (s) => { if (fail) { steps(s, 20); s.kill('x'); } });
  return { log, report: report(sim), child: paidChild(sim), next: sim.rand() };
}

// Recorded on 5cc151c, seed 1, two requests at 0 s, 5 s of model time. The classifier and the gateway wait in a timer
// that outlives their epoch: their caller gets down, the API is still called and billed as without the failure. The
// slow service checks its epoch before passing on, so its child gets no call and costs nothing.
const TIMED = {
  classifier: {
    p: { ms: 1000 },
    failed: { log: [[1, 1.2961982710285445, false, 'down'], [0, 1.3359010968351923, false, 'down']], report: [['x', 0.40000000000000496, 1, 0.0001], ['a', 0.40000000000000496, 0, 0.0010599999999999993]], child: { nIn: 2, nErr: 0, tIn: 2000, tOut: 39.99999999999997, cost: 0.0010599999999999993 }, next: 0.6128388606011868 },
    healthy: { log: [[1, 1.2961982710285445, true, null], [0, 1.3359010968351923, true, null]], report: [['x', 0.40000000000000496, 0, 0.0001], ['a', 0.40000000000000496, 0, 0.0010599999999999993]], child: { nIn: 2, nErr: 0, tIn: 2000, tOut: 39.99999999999997, cost: 0.0010599999999999993 }, next: 0.6128388606011868 },
  },
  gateway: {
    p: { ms: 1000 },
    failed: { log: [[0, 1.3297355873693504, false, 'down'], [1, 1.3359010968351923, false, 'down']], report: [['x', 0.40000000000000496, 1, 0], ['a', 0.40000000000000496, 0, 0.0010599999999999993]], child: { nIn: 2, nErr: 0, tIn: 2000, tOut: 39.99999999999997, cost: 0.0010599999999999993 }, next: 0.9683778982143849 },
    healthy: { log: [[0, 1.3297355873693504, true, null], [1, 1.3359010968351923, true, null]], report: [['x', 0.40000000000000496, 0, 0], ['a', 0.40000000000000496, 0, 0.0010599999999999993]], child: { nIn: 2, nErr: 0, tIn: 2000, tOut: 39.99999999999997, cost: 0.0010599999999999993 }, next: 0.9683778982143849 },
  },
  service: {
    p: { conc: 1, ms: 1000 },
    failed: { log: [[1, 0.20000000000000004, false, 'down'], [0, 1.3595115115998722, false, 'down']], report: [['x', 0.40000000000000496, 1, 0], ['a', 0, 0, 0]], child: { nIn: 0, nErr: 0, tIn: 0, tOut: 0, cost: 0 }, next: 0.5274470399599522 },
    healthy: { log: [[0, 1.6547097826284167, true, null], [1, 3.0976987425518923, true, null]], report: [['x', 0.40000000000000496, 0, 0], ['a', 0.40000000000000496, 0, 0.0007899999999999999]], child: { nIn: 2, nErr: 0, tIn: 1400, tOut: 39.99999999999999, cost: 0.0007899999999999999 }, next: 0.425796952098608 },
  },
  // Recorded on 6895dca. An agent of two 1 s steps keeps stepping after it went down: both model calls of each
  // request reach the API and are billed, and the caller still gets one down.
  agent: {
    p: { steps: 2, ms: 1000 },
    failed: { log: [[0, 3.224933858397895, false, 'down'], [1, 3.2274511466978617, false, 'down']], report: [['x', 0.40000000000000496, 1, 0], ['a', 0.8000000000000099, 0, 0.00200799999999999]], child: { nIn: 4, nErr: 0, tIn: 3200, tOut: 199.9999999999996, cost: 0.00200799999999999 }, next: 0.425796952098608 },
    healthy: { log: [[0, 3.224933858397895, true, null], [1, 3.2274511466978617, true, null]], report: [['x', 0.40000000000000496, 0, 0], ['a', 0.8000000000000099, 0, 0.00200799999999999]], child: { nIn: 4, nErr: 0, tIn: 3200, tOut: 199.9999999999996, cost: 0.00200799999999999 }, next: 0.425796952098608 },
  },
};
for (const [type, want] of Object.entries(TIMED)) {
  test(`${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type} that goes down in its timer keeps the recorded finishes, API calls, cost and random numbers`, () => {
    const failed = timedParent(type, want.p, true), healthy = timedParent(type, want.p, false);
    assert.deepEqual(failed, want.failed);
    assert.deepEqual(healthy, want.healthy);
    assert.deepEqual(failed.log.map(([, , ok, err]) => [ok, err]), [[false, 'down'], [false, 'down']], 'each caller gets one down');
    if (type === 'service') assert.deepEqual([failed.child.nIn, failed.child.cost], [0, 0], 'a service passes nothing on after it went down');
    else assert.deepEqual(failed.child, healthy.child, 'the timer still calls and pays the child after the failure');
  });
}

// Three requests at once through an outer gateway with two retries, an inner gateway and an API; two requests are over
// a limit of 1 rps. A gateway limit answers 429, which no gateway retries; an API limit answers api_429, which the
// outer gateway retries after 50 and 100 ms. Recorded on 5cc151c, seed 1.
function limited(gatewayLimit, apiLimit) {
  const g = graph([N('g', 'gateway', { ms: 0, retries: 2 }), N('h', 'gateway', { ms: 0, limit: gatewayLimit, retries: 0 }, 10), N('a', 'api', { ...PAID, limit: apiLimit }, 20)], [['g', 'h'], ['h', 'a']]);
  const { sim, log } = drive(g, 3, 'g', () => {}, 50);
  return { log, retries: [sim.R('g').cRetry, sim.R('h').cRetry], limited: sim.R('h').nIn, child: paidChild(sim), next: sim.rand() };
}
test('a gateway limit answers 429 that is never retried, and an API limit answers api_429 that a gateway retries', () => {
  assert.deepEqual(limited(1, 0), {
    log: [[1, 0.002, false, '429'], [2, 0.002, false, '429'], [0, 0.33073558736935066, true, null]], retries: [0, 0], limited: 3,
    child: { nIn: 1, nErr: 0, tIn: 1000, tOut: 20, cost: 0.0005299999999999997 }, next: 0.5274470399599522,
  });
  assert.deepEqual(limited(0, 1), {
    log: [[1, 0.15700000000000003, false, 'api_429'], [2, 0.15700000000000003, false, 'api_429'], [0, 0.33073558736935066, true, null]], retries: [4, 0], limited: 7,
    child: { nIn: 7, nErr: 6, tIn: 1000, tOut: 20, cost: 0.0005299999999999997 }, next: 0.5274470399599522,
  });
});

// Four requests at a classifier that resolves half itself. An answered request has its first token at the end of the
// classifier's time and no generation; every request pays for the classifier's tokens. Recorded on 5cc151c, seed 1.
test('a classifier answers early without generation and bills every request it reads', () => {
  const g = graph([N('k', 'classifier', { ms: 100, resolvePct: 50 }), N('a', 'api', PAID, 10)], [['k', 'a']]);
  const { sim, log, reqs } = drive(g, 4, 'k');
  assert.deepEqual({ log, reqs: reqs.map((r) => [r.tft, r.tpot, r.prompt, r.shared, r.trimmed ?? null]), classifier: [sim.R('k').nIn, sim.R('k').cost], child: paidChild(sim), next: sim.rand() }, {
    log: [[1, 0.101, true, null], [2, 0.39255004986266917, true, null], [0, 0.39619827102854466, true, null], [3, 0.44345570578058185, true, null]],
    reqs: [[0.19619827102854465, 10, 1000, 600, null], [0.101, null, 1000, 600, null], [0.19255004986266913, 10, 1000, 600, null], [0.24345570578058184, 10, 1000, 600, null]],
    classifier: [4, 0.0002], child: { nIn: 3, nErr: 0, tIn: 3000, tOut: 59.99999999999996, cost: 0.001589999999999999 }, next: 0.45527112716808915,
  });
});

// The shared prefix is cut once per request: a second classifier and a gateway retry through the same classifier keep
// the first cut. In the retry, the API is down for the first attempt and restored before the second. Recorded on 5cc151c.
test('a classifier cuts the shared prefix once, across a second classifier and a gateway retry', () => {
  const two = drive(graph([N('k1', 'classifier', { ms: 10, trimPct: 50 }), N('k2', 'classifier', { ms: 10, trimPct: 10 }, 10), N('a', 'api', PAID, 20)], [['k1', 'k2'], ['k2', 'a']]), 1, 'k1');
  assert.deepEqual({ log: two.log, req: [two.reqs[0].prompt, two.reqs[0].shared, two.reqs[0].trimmed], child: paidChild(two.sim), next: two.sim.rand() }, {
    log: [[0, 0.35690109683519256, true, null]], req: [700, 300, true],
    child: { nIn: 1, nErr: 0, tIn: 700, tOut: 19.999999999999996, cost: 0.00037999999999999964 }, next: 0.9683778982143849,
  });
  const g = graph([N('g', 'gateway', { ms: 0, retries: 1 }), N('k', 'classifier', { ms: 0, trimPct: 50 }, 10), N('a', 'api', PAID, 20)], [['g', 'k'], ['k', 'a']]);
  const retried = drive(g, 1, 'g', (s) => { s.kill('a'); steps(s, 3); s.restore('a'); });
  assert.deepEqual({ log: retried.log, req: [retried.reqs[0].prompt, retried.reqs[0].shared, retried.reqs[0].trimmed], classifier: [retried.sim.R('k').nIn, retried.sim.R('k').cost], child: paidChild(retried.sim), next: retried.sim.rand() }, {
    log: [[0, 0.3889010968351926, true, null]], req: [700, 300, true], classifier: [2, 0.0001],
    child: { nIn: 2, nErr: 1, tIn: 700, tOut: 20, cost: 0.00037999999999999964 }, next: 0.9683778982143849,
  });
});

// 20 s of traffic through a limited gateway, a classifier that resolves and cuts, and a limited API. The classifier is
// down from 10 to 13 s, the gateway runs slow after that. Recorded on 5cc151c, seed 1.
test('traffic through the gateway and the classifier keeps the recorded summary, live metrics and node report', () => {
  const g = graph([
    N('c', 'source', { rps: 20, prompt: 1000, sharedPct: 60, out: 50, timeout: 5 }),
    N('g', 'gateway', { ms: 20, limit: 15, retries: 2 }, 10),
    N('k', 'classifier', { ms: 50, resolvePct: 20, trimPct: 50 }, 20),
    N('a', 'api', { ...PAID, limit: 10 }, 30),
  ], [['c', 'g'], ['g', 'k'], ['k', 'a']]);
  const sim = new Sim(g, 1);
  steps(sim, 1000); sim.kill('k'); steps(sim, 300); sim.restore('k'); sim.setSlow('g', true); steps(sim, 700);
  const s = sim.summary(75, true), live = sim.snapshot();
  assert.deepEqual({
    summary: [s.arr, s.ok, s.fail, s.errs, s.cost, s.ttft50, s.ttft95, s.e2e95, s.tpot50, s.tokOut, s.hit],
    snapshot: [live.n, live.ok, live.errs, live.ttft95, live.rps, live.tok, live.hit],
    report: report(sim), retries: sim.R('g').rateRetry, next: sim.rand(),
  }, {
    summary: [399, 247, 141, { 429: 86, api_429: 2, down: 53 }, 0.07326596751090131, 0.17635268736039755, 0.32599999999999874, 1.0876731659005103, 10, 9177.311673927798, 0.3781417465469092],
    snapshot: [191, 96, { 429: 42, down: 53 }, 0.2916711756921604, 19, 524.8833196899195, 0.425093597676767],
    report: [['c', 19.949999999999672, 0.3533834586466165, 0], ['g', 19.949999999999672, 0.3533834586466165, 0], ['k', 23.349999999999618, 0.45610278372591007, 0.01579999999999994], ['a', 11.999999999999805, 0.225, 0.05746596751090136]],
    retries: 3.7237167358398438, next: 0.4506479185074568,
  });
});

// Each of these types is defined once, in its own module, and that module is the catalog's entry.
const OWN_MODULES = ['gateway', 'classifier', 'embedder', 'reranker', 'vectordb', 'tools'];
test('the gateway, the classifier and the four service variants are each defined once in their own module', () => {
  for (const id of OWN_MODULES) {
    const def = require(`../nodes/${id}.js`);
    assert.equal(def.id, id);
    assert.deepEqual(stock.definitions.filter((d) => d.id === id), [def], `${id} has one definition, its module`);
  }
  assert.deepEqual(Object.fromEntries(OWN_MODULES.map((id) => [id, T.defaults(id)])), {
    gateway: { ms: 5, limit: 0, retries: 1, attemptTimeout: 0, retryBudget: 0, retryBackoffMs: 50 },
    classifier: { ms: 100, tokens: 1000, price: 0.05, resolvePct: 0, trimPct: 100 },
    embedder: { conc: 32, ms: 15, queueMax: 500, costHour: 0 },
    reranker: { conc: 16, ms: 40, queueMax: 500, costHour: 0 },
    vectordb: { conc: 64, ms: 10, queueMax: 500, costHour: 0 },
    tools: { conc: 100, ms: 400, queueMax: 500, costHour: 0 },
  });
});

test('tools declares the tool role for the agent and stays a service; families keep their ids', () => {
  assert.equal(stock.registry.get('tools').family, 'service');
  assert.equal(stock.registry.get('tools').role, 'tool');
  assert.deepEqual(PALETTE.filter((id) => stock.registry.get(id).role !== undefined), ['tools'], 'no other type has a role');
  assert.deepEqual(PALETTE.map(stock.kindOf), ['source', 'gateway', 'router', 'classifier', 'agent', 'service', 'llm', 'api', 'service', 'service', 'service', 'cache', 'service', 'service']);
});

test('the @service selector and type selectors pick the same nodes as before', (t) => {
  const fs = require('node:fs'), os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-selectors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'all.json');
  // Every stock type once, nothing connected, nothing billed: a selector shows in the cost of the nodes it set.
  fs.writeFileSync(file, JSON.stringify({ nodes: PALETTE.map((id, i) => ({ id, type: id, name: id, x: 0, y: i * 100, p: id === 'source' ? { rps: 0 } : id === 'llm' ? { costHour: 0 } : {} })), edges: [] }));
  const billed = (sel) => {
    const out = execFileSync(process.execPath, ['cli.js', 'run', file, '--set', `${sel}.costHour=3600`, '--seeds', '1', '--duration', '2', '--warmup', '0', '--json'], { cwd: repo, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } });
    return JSON.parse(out).nodes.filter((n) => n.cost > 0).map((n) => n.name);
  };
  assert.deepEqual(billed('@service'), ['service', 'embedder', 'reranker', 'vectordb', 'guardrails', 'tools']);
  assert.deepEqual(billed('@tools'), ['tools']);
  assert.deepEqual(billed('@embedder'), ['embedder']);
});

test('the stock classifier and gateway need only the model context, and the simulator has no handlers for them', () => {
  const sim = new Sim(graph([N('k', 'classifier', { ms: 100, resolvePct: 0, trimPct: 50 }), N('g', 'gateway', { ms: 100, retries: 0 }, 10), N('a', 'api', PAID, 20)], [['k', 'a'], ['g', 'a']]), 1);
  const ctx = modelContext(sim), finishes = [], k = ingressReq(0), g = ingressReq(1);
  stock.registry.get('classifier').onRequest(ctx, sim.node('k'), sim.R('k'), k, (ok, err) => finishes.push(['k', ok, err ?? null]));
  stock.registry.get('gateway').onRequest(ctx, sim.node('g'), sim.R('g'), g, (ok, err) => finishes.push(['g', ok, err ?? null]));
  steps(sim, 100);
  assert.deepEqual([finishes, sim.R('a').nIn, [k.prompt, k.shared], sim.R('k').cost], [[['k', true, null], ['g', true, null]], 2, [700, 300], 0.00005]);
  assert.equal(sim.h_classifier, undefined);
  assert.equal(sim.h_gateway, undefined);
});

// A router over a limited gateway (to API a) and a second API b. A downstream 429 ends the request at the router; an
// api_429 sends it on: failover to the next exit, or escalation from the small to the big model in a cascade.
// Recorded on 5cc151c, seed 1.
function routed(router, gatewayLimit, apiLimit) {
  const g = graph([N('r', 'router', router), N('h', 'gateway', { ms: 0, limit: gatewayLimit, retries: 0 }, 10), N('a', 'api', { ...PAID, limit: apiLimit }, 20), N('b', 'api', PAID, 30)], [['r', 'h'], ['h', 'a'], ['r', 'b']]);
  const { sim, log } = drive(g, 3, 'r', () => {}, 100);
  return { log, calls: [sim.R('h').nIn, sim.R('a').nIn, sim.R('b').nIn], next: sim.rand() };
}
test('a router fails over and a cascade escalates on api_429, but neither goes past a 429', () => {
  const failover = { strategy: 'rr', failover: true, burst: false }, cascade = { strategy: 'cascade', easyPct: 100, escalatePct: 0, failover: true };
  assert.deepEqual(routed(failover, 1, 0), { log: [[2, 0.002, false, '429'], [1, 0.32973558736935066, true, null], [0, 0.3369010968351926, true, null]], calls: [2, 1, 1], next: 0.9683778982143849 });
  assert.deepEqual(routed(failover, 0, 1), { log: [[2, 0.2981982710285447, true, null], [1, 0.32973558736935066, true, null], [0, 0.3369010968351926, true, null]], calls: [2, 2, 2], next: 0.6128388606011868 });
  assert.deepEqual(routed(cascade, 1, 0), { log: [[1, 0.002, false, '429'], [2, 0.002, false, '429'], [0, 0.3042606137242222, true, null]], calls: [3, 1, 0], next: 0.6128388606011868 });
  assert.deepEqual(routed(cascade, 0, 1), { log: [[1, 0.270513445104073, true, null], [2, 0.28096086614934057, true, null], [0, 0.3042606137242222, true, null]], calls: [3, 3, 2], next: 0.45527112716808915 });
});

// The errors that no retry fixes are fixed data of the engine. A consumer reads them through a predicate and cannot
// change them for the other simulators in the process.
test('the retry classification is read-only: limits exports three functions and keeps its error list private', () => {
  const limits = require('../core/limits.js');
  assert.deepEqual(Object.keys(limits).sort(), ['noRetry', 'takeToken', 'tokensLeft']);
  assert.ok(Object.isFrozen(limits));
  assert.ok(Object.values(limits).every((v) => typeof v === 'function'));
  const errors = ['429', 'blocked', 'timeout', 'kv_oom', 'api_429', 'down', 'queue_full', 'no_upstream', 'prompt_limit', undefined];
  assert.deepEqual(errors.map(limits.noRetry), [true, true, true, true, false, false, false, false, false, false]);
  assert.throws(() => { limits.noRetry = () => true; }, TypeError);
  assert.throws(() => { limits.NORETRY = new Set(); }, TypeError);
  assert.deepEqual(errors.map(require('../core/limits.js').noRetry), [true, true, true, true, false, false, false, false, false, false]);
});

/* ---------- the router and the agent ---------- */

test('the router and the agent are each defined once in their own module, with their old fields', () => {
  for (const id of ['router', 'agent']) {
    const def = require(`../nodes/${id}.js`);
    assert.equal(def.id, id);
    assert.deepEqual(stock.definitions.filter((d) => d.id === id), [def], `${id} has one definition, its module`);
    assert.equal(stock.registry.get(id).family, id);
  }
  assert.deepEqual({ router: T.defaults('router'), agent: T.defaults('agent') }, {
    router: { strategy: 'least', primary: '', standby: '', easyPct: 70, escalatePct: 10, spill: true, spillGap: 0, spillRatio: 0, burst: true, failover: true },
    agent: { steps: 6, stepOut: 80, toolTokens: 600, ms: 20 },
  });
});

// The model context of the router and the agent: the base context, one call along an edge, what a router may know
// about a neighbor, a wake command delivered to the neighbor, and the catalog role of a neighbor's type.
const ROUTE_CONTEXT = [...MODEL_CONTEXT, 'callEdge', 'routeInfo', 'wake', 'role'];
const routeContext = (sim) => Object.freeze(Object.fromEntries(ROUTE_CONTEXT.map((k) => [k, sim.ctx[k]])));

test('the stock router and agent need only their model context, and the simulator has no handlers for them', () => {
  const g = graph([N('r', 'router', { strategy: 'least' }), N('k', 'agent', { steps: 2, ms: 0 }, 10), N('a', 'api', PAID, 20), N('b', 'api', PAID, 30), N('t', 'tools', { ms: 0 }, 40)],
    [['r', 'a'], ['r', 'b'], ['k', 'a'], ['k', 't']]);
  const sim = new Sim(g, 1), ctx = routeContext(sim), finishes = [];
  stock.registry.get('router').onRequest(ctx, sim.node('r'), sim.R('r'), ingressReq(0), (ok, err) => finishes.push(['r', ok, err ?? null]));
  stock.registry.get('agent').onRequest(ctx, sim.node('k'), sim.R('k'), ingressReq(1), (ok, err) => finishes.push(['k', ok, err ?? null]));
  steps(sim, 200);
  assert.deepEqual([finishes, sim.R('a').nIn + sim.R('b').nIn, sim.R('t').nIn], [[['r', true, null], ['k', true, null]], 3, 1]);
  for (const method of ['h_router', 'h_agent', 'cascade', 'byStrategy', 'leastLoaded', 'earlySpill']) assert.equal(sim[method], undefined, method);
  assert.ok(!Object.values(sim.ctx).includes(sim), 'the context does not hand out the simulator');
});

test('routeInfo tells the family, availability, capacity, load and the two kinds of occupancy of a neighbor', () => {
  const g = graph([N('l', 'llm', { maxSeqs: 16, sleepAfter: 5 }), N('s', 'service', { conc: 4 }, 10), N('a', 'api', PAID, 20)], []);
  const sim = new Sim(g, 1), r = sim.R('l'), fill = (k) => Array.from({ length: k }, () => ({ fin: () => {} }));
  r.active = fill(3); r.queue = fill(2); r.hop = 1; r.bq = fill(20);
  sim.R('s').inflight = 2; sim.R('s').queue = fill(3); sim.R('s').hop = 1;
  assert.deepEqual(sim.ctx.routeInfo('l'), { family: 'llm', available: true, capacity: 16, load: 6 / 16, busy: 6, saturated: false, demand: 3 + 2 + 1 + 16, sleeps: true, asleep: false, waking: false });
  assert.deepEqual(sim.ctx.routeInfo('s'), { family: 'service', available: true, capacity: 4, load: 0.5, busy: null, saturated: false, demand: 3 + 1, sleeps: false, asleep: false, waking: false });
  assert.deepEqual(sim.ctx.routeInfo('a'), { family: 'api', available: true, capacity: 1000, load: 0, busy: 0, saturated: false, demand: 0, sleeps: false, asleep: false, waking: false });
  assert.equal(sim.ctx.routeInfo('missing'), null);
  // A service counts the work it is running in state.busy, not in the list of jobs an LLM keeps.
  sim.R('s').busy = 2;
  assert.deepEqual([sim.ctx.routeInfo('s').demand, sim.R('s').active.length], [2 + 3 + 1, 0], 'the demand of a service counts its busy slots');
  sim.R('s').busy = 0;
  // Saturated from the last slot on: for an LLM active and in transit, for a service busy and in transit.
  r.active = fill(15); sim.R('s').busy = 3;
  assert.deepEqual([sim.ctx.routeInfo('l').saturated, sim.ctx.routeInfo('l').load, sim.ctx.routeInfo('s').saturated], [true, 18 / 16, true]);
  r.active = fill(14); sim.R('s').busy = 2;
  assert.deepEqual([sim.ctx.routeInfo('l').saturated, sim.ctx.routeInfo('s').saturated], [false, false]);
  r.asleep = true; sim.ctx.wake('l');
  assert.deepEqual([r.asleep, r.waking, r.loadingUntil], [false, true, 30]);
  assert.equal(sim.ctx.routeInfo('l').available, true, 'a waking node still takes requests');
  sim.kill('s');
  assert.equal(sim.ctx.routeInfo('s').available, false);
  assert.deepEqual([sim.ctx.role('s'), sim.ctx.role('a')], [undefined, undefined]);
});

// A router weighs all its exits on every request, so a second read of an exit within one decision multiplies the cost
// of routing by the fanout. One decision reads each exit it considers once; a wake changes the woken exit, so that exit
// is read once more; a failover attempt is a new decision and reads its exits afresh.
function countedRoute(g, act = () => {}) {
  const sim = new Sim(g, 1), reads = {}, finishes = [];
  const ctx = Object.freeze({ ...routeContext(sim), routeInfo: (id) => { reads[id] = (reads[id] || 0) + 1; return sim.ctx.routeInfo(id); } });
  act(sim);
  stock.registry.get('router').onRequest(ctx, sim.node('r'), sim.R('r'), ingressReq(0), (ok, err) => finishes.push([ok, err ?? null]));
  return { sim, reads, finishes };
}
test('one routing decision reads each exit once, a woken exit once more, and a failover attempt reads afresh', () => {
  const services = Array.from({ length: 24 }, (_, i) => N('s' + i, 'service', { ms: 1, conc: 8 }, 10 * (i + 1)));
  const once = Object.fromEntries(services.map((s) => [s.id, 1]));
  for (const router of [{ strategy: 'least' }, { strategy: 'rr' }, { strategy: 'affinity', spillGap: 1, spillRatio: 1 }, { strategy: 'least', burst: false }]) {
    const { reads } = countedRoute(graph([N('r', 'router', router), ...services], services.map((s) => ['r', s.id])));
    assert.deepEqual(reads, once, JSON.stringify(router));
  }
  // A pool of sleeping LLMs: twelve batch jobs on l1 need a second exit, so the autoscaler wakes l2 and leaves l3 asleep.
  const pool = ['l1', 'l2', 'l3'].map((id, i) => N(id, 'llm', { maxSeqs: 16, sleepAfter: 5 }, 10 * (i + 1)));
  const woken = countedRoute(graph([N('r', 'router', { strategy: 'least' }), ...pool], pool.map((l) => ['r', l.id])), (sim) => {
    sim.R('l1').bq = Array.from({ length: 12 }, () => ({})); sim.R('l2').asleep = true; sim.R('l3').asleep = true;
  });
  assert.deepEqual(woken.reads, { l1: 1, l2: 2, l3: 1 });
  assert.deepEqual([woken.sim.R('l1').hop, woken.sim.R('l2').waking, woken.sim.R('l3').asleep], [1, true, true]);
  // x goes down while serving: the failover decision reads y again and not the exit it has already tried.
  const failover = countedRoute(graph([N('r', 'router', { strategy: 'rr', burst: false }), N('x', 'service', { conc: 1, ms: 100 }, 10), N('y', 'service', { conc: 1, ms: 0 }, 20)], [['r', 'x'], ['r', 'y']]));
  assert.deepEqual(failover.reads, { x: 1, y: 1 });
  steps(failover.sim, 5); failover.sim.kill('x'); steps(failover.sim, 100);
  assert.deepEqual([failover.reads, failover.finishes, failover.sim.R('y').nIn], [{ x: 1, y: 2 }, [[true, null]], 1]);
});

// An agent reads the tool role from the catalog, not from the type id: a private type declaring role 'tool' is called
// between the model steps like the stock tools.
test('an agent calls a private type with the tool role between its model steps', () => {
  const kit = { id: 'kit', family: service.family, role: 'tool', label: 'Kit', group: 'Test', icon: 'M3 9h12', fields: service.fields(100, 0) };
  const registry = createRegistry([...stock.definitions, kit]);
  const tools = createScenarioTools(registry);
  const node = (id, type, p = {}, y = 0) => ({ id, type, name: id, x: 0, y, p: { ...tools.defaults(type), ...p } });
  const g = graph([node('k', 'agent', { steps: 3, stepOut: 10, toolTokens: 100, ms: 0 }), node('a', 'api', PAID, 10), node('t', 'kit', {}, 20)], [['k', 'a'], ['k', 't']]);
  const sim = createSimulator(g, 1, registry), req = ingressReq(0), finishes = [];
  sim.call('k', req, (ok, err) => finishes.push([ok, err ?? null]));
  steps(sim, 300);
  assert.deepEqual([finishes, sim.R('a').nIn, sim.R('t').nIn, req.prompt], [[[true, null]], 3, 2, 1000 + 2 * (10 + 100)]);
  assert.equal(sim.ctx.role('t'), 'tool');
});

// The agent hands back the request as it got it when a step fails; on success the context of its steps stays.
test('an agent restores the answer length, the prompt and the TPOT of a request when a step fails', () => {
  const g = graph([N('k', 'agent', { steps: 3, stepOut: 10, toolTokens: 100, ms: 0 }), N('a', 'api', PAID, 10), N('t', 'tools', { ms: 0 }, 20)], [['k', 'a'], ['k', 't']]);
  const run = (act) => {
    const sim = new Sim(g, 1), req = { ...ingressReq(4), tpot: 7 }, finishes = [];
    sim.call('k', req, (ok, err) => finishes.push([ok, err ?? null]));
    act(sim); steps(sim, 300);
    return [finishes, [req.out, req.prompt, req.tpot, req.session], [sim.R('a').nIn, sim.R('t').nIn]];
  };
  assert.deepEqual(run(() => {}), [[[true, null]], [20, 1220, 10, 4], [3, 2]]);
  assert.deepEqual(run((s) => s.kill('t')), [[[false, 'down']], [20, 1000, 7, 4], [1, 1]]);
  // The tools go down after their first call: the second step has already grown the prompt to 1110 when it fails.
  const late = (s) => { while (s.R('t').nIn < 1) s.step(STEP); steps(s, 5); s.kill('t'); };
  assert.deepEqual(run(late), [[[false, 'down']], [20, 1000, 7, 4], [2, 2]]);
});

// A router fails over to its next exit only while the client still waits. Here the first exit goes down while
// serving; the client gave up at the same moment, so the router does not try the second exit. Without the timeout
// it does, and the TPOT of the failed attempt does not count.
test('a router does not fail over a request its client abandoned, and a failover drops the failed generation', () => {
  const g = graph([N('r', 'router', { strategy: 'rr', failover: true, burst: false }), N('x', 'service', { conc: 1, ms: 100 }, 10), N('y', 'service', { conc: 1, ms: 0 }, 20)], [['r', 'x'], ['r', 'y']]);
  const run = (dead) => {
    const sim = new Sim(g, 1), req = { ...ingressReq(0), tpot: 3 }, finishes = [];
    sim.call('r', req, (ok, err) => finishes.push([ok, err ?? null]));
    steps(sim, 5); req.tpot = 99; if (dead) req.dead = true; sim.kill('x');
    steps(sim, 100);
    return [finishes, sim.R('y').nIn, req.tpot];
  };
  assert.deepEqual(run(true), [[[false, 'down']], 0, 99]);
  assert.deepEqual(run(false), [[[true, null]], 1, 3]);
});

/* ---------- the traffic source and the external API ---------- */

test('the source and the external API are each defined once in their own module, with their old fields', () => {
  for (const id of ['source', 'api']) {
    const def = require(`../nodes/${id}.js`);
    assert.equal(def.id, id);
    assert.deepEqual(stock.definitions.filter((d) => d.id === id), [def], `${id} has one definition, its module`);
    assert.equal(stock.registry.get(id).family, id);
  }
  assert.deepEqual({ source: T.defaults('source'), api: T.defaults('api') }, {
    source: { rps: 8, prompt: 3000, sharedPct: 70, prefixes: 20, out: 300, profile: 'flat', nightPct: 15, klass: 'interactive', timeout: 60, deadline: 1800 },
    api: { ttftMs: 600, tps: 80, limit: 0, priceIn: 0.5, priceCached: 0.05, priceOut: 1.5, cacheTtl: 300, prefillTps: 0, itpm: 0, otpm: 0, priceCacheWrite: 0 },
  });
});

// The context of the source and the API: the model context, the source's own traffic generator, the next request id
// and the arrival of a client request, whose single finish the core records.
const TRAFFIC_CONTEXT = [...MODEL_CONTEXT, 'traffic', 'requestId', 'arrive'];
// The catalog with the stock source and API, each of whose functions gets only the traffic context.
function limitedTraffic() {
  const limit = (f) => (ctx, ...rest) => f(Object.freeze(Object.fromEntries(TRAFFIC_CONTEXT.map((k) => [k, ctx[k]]))), ...rest);
  const limited = (def) => {
    const behavior = def.family.behavior(def);
    const own = Object.fromEntries(Object.entries(behavior).map(([k, f]) => [k, typeof f === 'function' ? limit(f) : f]));
    return { ...def, family: Object.freeze({ id: def.family.id, behavior: () => own }) };
  };
  return createRegistry(stock.definitions.map((d) => (d.id === 'source' || d.id === 'api' ? limited(d) : d)));
}
// Two synthetic sources, one with a daily profile and one replaying a trace, each to its own API; an API with a rate
// limit and a short provider cache; kills of one API and one source; a client timeout cutting a running generation.
function trafficRun(registry) {
  const tools = createScenarioTools(registry);
  const node = (id, type, p = {}, y = 0, extra = {}) => ({ id, type, name: id, x: 0, y, p: { ...tools.defaults(type), ...p }, ...extra });
  const g = graph([
    node('s', 'source', { rps: 6, prompt: 400, out: 30, prefixes: 4 }),
    node('d', 'source', { rps: 4, prompt: 900, out: 60, profile: 'day', klass: 'batch', deadline: 3 }, 10),
    node('t', 'source', { timeout: 1.005 }, 20, { trace: [{ t: 0.5, prompt: 50, out: 400, prefix: 'p', shared: 30, session: 'x' }, { t: 2, prompt: 70, out: 5, prefix: 'p', shared: 30, session: 'x' }] }),
    node('a', 'api', { ttftMs: 50, tps: 40, limit: 5, cacheTtl: 1 }, 30),
    node('b', 'api', { ttftMs: 200, tps: 20 }, 40),
  ], [['s', 'a'], ['d', 'b'], ['t', 'b']]);
  g.events = [];
  const sim = createSimulator(g, 3, registry);
  sim.plan = [{ t: 2.5, m: 'kill', id: 'b' }, { t: 3, m: 'restore', id: 'b' }, { t: 4, m: 'kill', id: 'd' }, { t: 5, m: 'restore', id: 'd' }];
  steps(sim, 800);
  return { summary: sim.summary(75, true), report: sim.nodeReport(), next: sim.rand(), nextId: sim.nextId };
}
test('the stock source and API need only their context, and the simulator has no handlers for them', () => {
  const limited = trafficRun(limitedTraffic()), full = trafficRun(stock.registry);
  assert.deepEqual(limited, full);
  assert.ok(full.summary.arr > 50 && full.summary.ok > 0 && full.summary.errs.api_429 > 0 && full.summary.errs.down > 0 && full.summary.errs.timeout > 0, JSON.stringify(full.summary));
  const sim = new Sim(graph([N('s', 'source'), N('a', 'api', PAID, 10)], [['s', 'a']]), 1);
  for (const method of ['h_source', 'h_api', 'tickAPI', 'apiAcc', 'apiEnd', 'spawn', 'mult', 'poisson', 'zipf']) assert.equal(sim[method], undefined, method);
  assert.ok(!Object.values(sim.ctx).includes(sim), 'the context does not hand out the simulator');
});

// One step closes the due timers in the order of time and insertion, then the planned events, then visits the nodes in
// the order of the graph's array, each type through onStep.
test('a step runs the due timers, then the planned events, then the nodes', () => {
  let sequence = null;
  const probe = { ...custom(), id: 'probe', onStep: () => { if (sequence) sequence.push('step'); }, onKill: () => { if (sequence) sequence.push('event'); } };
  const registry = createRegistry([...stock.definitions, probe]);
  const g = graph([{ id: 'p', type: 'probe', name: 'p', x: 0, y: 0, p: createScenarioTools(registry).defaults('probe') }], []);
  const sim = createSimulator(g, 1, registry);
  steps(sim, 3);
  sequence = [];
  sim.ctx.after(0.002, () => sequence.push('timer-1'));
  sim.ctx.after(0.002, () => sequence.push('timer-2'));
  sim.plan = [{ t: sim.t + 0.002, m: 'kill', id: 'p' }];
  sim.step(STEP);
  assert.deepEqual(sequence, ['timer-1', 'timer-2', 'event', 'step']);
});

// A private service that also watches each step keeps the service's hourly cost: the core bills its costHour once per
// step, exactly as for a stock service with the same rate, and the type's own onStep still runs on every step.
test('a service type with its own onStep is billed its hourly cost once, as a stock service', () => {
  let ticks = 0;
  const watcher = { ...custom(), id: 'watcher', onStep: () => { ticks++; } };
  const registry = createRegistry([...stock.definitions, watcher]);
  const tools = createScenarioTools(registry);
  const node = (id, type, y) => ({ id, type, name: id, x: 0, y, p: { ...tools.defaults(type), costHour: 36 } });
  const sim = createSimulator(graph([node('w', 'watcher', 0), node('s', 'service', 10)], []), 1, registry);
  steps(sim, 1000);
  assert.equal(ticks, 1000);
  // 1000 steps of 0.01 s are 10 s; at $36 an hour that is $0.10.
  assert.ok(Math.abs(sim.R('s').cost - 0.1) < 1e-9, `the stock service is billed $0.10, got ${sim.R('s').cost}`);
  assert.equal(sim.R('w').cost, sim.R('s').cost);
  assert.equal(sim.summary(75, true).cost, 2 * sim.R('s').cost);
});

// A private type that pays for its own time, like the LLM pays only while awake, declares billsOwnHours: true and bills
// costHour in its own onStep; the core then bills nothing for it, so the hour is paid exactly once.
test('a private type that bills its own hours is billed once, by its onStep, and never again by the core', () => {
  for (const [bills, want] of [[true, 0.1], [false, 0]]) {
    const own = { ...custom(), id: 'selfpaid', billsOwnHours: true, onStep: (ctx, node, state, dt) => { if (bills) state.cost += node.p.costHour / 3600 * dt; } };
    const registry = createRegistry([...stock.definitions, own]), tools = createScenarioTools(registry);
    const sim = createSimulator(graph([{ id: 'w', type: 'selfpaid', name: 'w', x: 0, y: 0, p: { ...tools.defaults('selfpaid'), costHour: 36 } }], []), 1, registry);
    steps(sim, 1000);
    assert.ok(Math.abs(sim.R('w').cost - want) < 1e-9, `own billing ${bills}: ${want} expected, got ${sim.R('w').cost}`);
  }
});

test('billsOwnHours is true, false or absent', () => {
  for (const bad of ['yes', 1, null]) assert.throws(() => createRegistry([custom({ billsOwnHours: bad })]), /Node type "probe": billsOwnHours must be true or false/);
  for (const ok of [true, false, undefined]) assert.equal(createRegistry([custom(ok === undefined ? {} : { billsOwnHours: ok })]).get('probe').billsOwnHours, ok);
  assert.equal(stock.registry.get('llm').billsOwnHours, true, 'the LLM family declares it');
});

/* ---------- the LLM node and the run's reports ---------- */

// A pool of two LLMs behind an affinity router, with an external API as the third exit and an idle API first in the
// graph: interactive, replayed (one shared prefix, three sessions) and batch traffic. The owned LLM is billed while
// idle and has a small prefix cache; the rented one sleeps after 2 s idle and wakes for 3 s. A restore on the running
// node pauses its answers, the owned node runs slow, is flushed, killed and warms up again; the clients stop for 11 s.
// The statistics are reset after 5 s.
function llmPool(registry) {
  const tools = createScenarioTools(registry);
  let y = 0;
  const node = (id, type, p = {}, extra = {}) => ({ id, type, name: id, x: 0, y: (y += 10), p: { ...tools.defaults(type), ...p }, ...extra });
  const trace = Array.from({ length: 40 }, (_, i) => ({ t: 0.3 + i * 1.4, prompt: 900 + 40 * i, out: 30 + (i % 5) * 7, prefix: 'sys', shared: 600, session: 'u' + (i % 3) }));
  const g = graph([
    node('x', 'api', { priceIn: 0.1, priceCached: 0.01, priceOut: 0.3 }),
    node('s', 'source', { rps: 9, prompt: 1500, sharedPct: 60, prefixes: 3, out: 60, timeout: 8 }),
    node('t', 'source', { timeout: 30 }, { trace }),
    node('b', 'source', { rps: 2, prompt: 800, out: 40, klass: 'batch', deadline: 20 }),
    node('r', 'router', { strategy: 'affinity', spillGap: 2, spillRatio: 1.2 }),
    node('o', 'llm', { billing: 'own', costHour: 3, maxSeqs: 4, queueMax: 6, cacheK: 6, warmup: 2, decodeTps: 40, prefillTps: 6000, batchCap: 50 }),
    node('h', 'llm', { billing: 'hour', costHour: 5, maxSeqs: 4, queueMax: 6, sleepAfter: 2, warmup: 3, cacheK: 50, batchCap: 25, decodeTps: 50 }),
    node('a', 'api', { priceIn: 2, priceCached: 0.2, priceOut: 6, ttftMs: 300, tps: 50 }),
  ], [['s', 'r'], ['t', 'r'], ['b', 'r'], ['r', 'o'], ['r', 'h'], ['r', 'a']]);
  const sim = createSimulator(g, 1, registry);
  sim.plan = [
    { t: 12, m: 'restore', id: 'h' }, { t: 15, m: 'setSlow', id: 'o', a: true }, { t: 18, m: 'setSlow', id: 'o', a: false },
    { t: 20, m: 'flush', id: 'h' }, { t: 25, m: 'kill', id: 's' }, { t: 25, m: 'kill', id: 'b' }, { t: 36, m: 'restore', id: 's' }, { t: 36, m: 'restore', id: 'b' },
    { t: 40, m: 'kill', id: 'o' }, { t: 43, m: 'restore', id: 'o' },
  ];
  steps(sim, 500); sim.resetStats(); steps(sim, 5500);
  const state = (id) => {
    const r = sim.R(id);
    return { slotT: r.slotT, preT: r.preT, paidT: r.paidT, cost: r.cost, pausedT: r.pausedT, cacheUsed: r.cacheUsed, cached: r.cache.size, nShed: r.nShed, nCalls: r.nCalls, tIn: r.tIn, tCached: r.tCached, tOut: r.tOut, eSlot: r.eSlot, ePre: r.ePre };
  };
  return {
    summary: sim.summary(75, true), report: sim.nodeReport().map((r) => [r.id, r.rps, r.errShare, r.cost, r.load, r.slot, r.prefill, r.bind, r.hit, r.awake]),
    snapshot: sim.snapshot(), peak: sim.peak, ring: sim.ring.length, hist: [sim.hist.length, sim.hist[sim.hist.length - 1]],
    llm: { o: state('o'), h: state('h') }, next: [sim.rand(), sim.statRand(), sim.tpotRand()], nextId: sim.nextId,
  };
}
// Recorded with vLLM chunked prefill (maxBatchedTokens=2048) and unified FCFS KV cache pool.
const LLM_POOL = {
  summary: {
    T: 54.999999999996696, arr: 494, ok: 495, fail: 1, okShare: 0.9979838709677419, cost: 0.588861161811207, perHour: 38.54363968219041, perYear: 337642.283615988, perReq: 0.001189618508709509, perMTok: 21.436562573351356,
    ttft50: 0.25281068522098593, ttft95: 0.5022814305479102, e2e50: 1.3382951018207265, e2e95: 3.4499999999993136, tpot50: 20, tpot95: 32.94000967585873, tokPerSec: 499.45351740749624, errs: { timeout: 1 },
    util: 0.737201365187766, bind: 'slot', peak: 0.8538317700817188, peakBy: 'slot', nLlm: 2, need: 3, needAtLeast: false, shed: 0, hit: 0.559917333837589, tokOut: 27469.94345741064,
    nOwn: 1, ownIdleDay: 6.533454545453275, even: { u: 4.657235593953514, apiCall: 0.00009730151069584428, ownCall: 0.0006146978021977959, apiName: 'x', nApi: 2 },
    bArr: 105, bOk: 102, bFail: 0, bWait: 1.2471678838960947,
    bySource: {
      s: { arr: 353, ok: 356, fail: 1, okShare: 0.9971988795518207, ttft50: 0.25317800667554025, ttft95: 0.48200025298282156, e2e50: 1.3759679392099002, e2e95: 3.568264883678882, tpot50: 20, tpot95: 33.036489151873766, errs: { timeout: 1 }, cost: 0.4723168562216805, perReq: 0.0013267327421957317 },
      t: { arr: 36, ok: 37, fail: 0, okShare: 1, ttft50: 0.2225363133040581, ttft95: 0.6346354423430682, e2e50: 1.190000000000186, e2e95: 1.9200000000003001, tpot50: 22.131723315444244, tpot95: 28.330994152046777, errs: {}, cost: 0.030218659579291474, perReq: 0.0008167205291700399 },
      b: { arr: 105, ok: 102, fail: 0, okShare: 1, ttft50: null, ttft95: null, e2e50: null, e2e95: null, tpot50: null, tpot95: null, errs: {}, cost: 0.08632564601024148, perReq: 0.0008463298628455047 },
    },
  },
  report: [
    ['x', 0, 0, 0, null, null, null, null, null, null], ['s', 6.4181818181822035, 0.0028328611898017, 0, null, null, null, null, null, null], ['t', 0.6545454545454938, 0, 0, null, null, null, null, null, null],
    ['b', 1.9090909090910237, 0, 0, null, null, null, null, null, null], ['r', 8.98181818181872, 0.0020242914979757085, 0, null, null, null, null, null, null],
    ['o', 1.4181818181819035, 0.05128205128205128, 0.04583333333333073, 0.7277727272727802, 0.7277727272727802, 0.2194175713578695, 'slot', 0.38926373745007015, null],
    ['h', 1.9272727272728432, 0, 0.06604166666666814, 0.748107255520557, 0.748107255520557, 0.11925516999649742, 'slot', 0.5174348100502798, 0.8645454545454903],
    ['a', 5.690909090909432, 0, 0.47698616181120806, null, null, null, null, 0.6194230539992848, null],
  ],
  snapshot: { n: 139, ok: 138, okShare: 0.9928057553956835, errs: { timeout: 1 }, ttft50: 0.25317800667554025, ttft95: 0.5445180336284707, e2e50: 1.389988331635628, e2e95: 3.5199999999992997, rps: 12.6, tok: 753.1508565900815, hit: 0.5999578300585675 },
  peak: { v: 0.8538317700817188, by: 'slot', t: 25.00000000000111 }, ring: 55, hist: [59, { t: 59.00999999999683, rps: 11, ttft95: 0.5445180336284707, failShare: 0.08333333333333333 }],
  llm: {
    o: { slotT: 40.02750000000118, preT: 12.067966424682302, paidT: 54.99999999999763, cost: 0.04583333333333073, pausedT: 2.010000000000001, cacheUsed: 2985, cached: 5, nShed: 0, nCalls: 78, tIn: 67887, tCached: 43269, tOut: 4166.923608100216, eSlot: 0.916877701142722, ePre: 0.21566359027991644 },
    h: { slotT: 35.57250000000182, preT: 5.670583333333346, paidT: 47.54999999999911, cost: 0.06604166666666814, pausedT: 6.009999999999916, cacheUsed: 38785, cached: 61, nShed: 0, nCalls: 104, tIn: 68047, tCached: 72964, tOut: 5676.892880711979, eSlot: 0.9130321727968527, ePre: 0.11595960064227445 },
  },
  next: [0.8336954731494188, 0.46593918185681105, 0.07622907590121031], nextId: 551,
};
test('an LLM pool keeps the recorded summary, node report, live metrics, peak and node counters', () => {
  assert.deepEqual(llmPool(stock.registry), LLM_POOL);
});

// The catalog with the stock LLM, each of whose functions gets only the model context.
function limitedLLM() {
  const limit = (f) => (ctx, ...rest) => f(modelContext({ ctx }), ...rest);
  const limited = (def) => {
    const behavior = def.family.behavior(def);
    const own = Object.fromEntries(Object.entries(behavior).map(([k, f]) => [k, typeof f === 'function' ? limit(f) : f]));
    return { ...def, family: Object.freeze({ id: def.family.id, behavior: () => own }) };
  };
  return createRegistry(stock.definitions.map((d) => (d.id === 'llm' ? limited(d) : d)));
}
test('the stock LLM needs only the model context, and the simulator has no handlers for it', () => {
  assert.deepEqual(llmPool(limitedLLM()), LLM_POOL);
  const sim = new Sim(graph([N('l', 'llm')], []), 1);
  for (const method of ['h_llm', 'tickLLM', 'admit', 'canBatch', 'cacheTouch', 'cachePut', 'sessionHit', 'drop', 'purge', 'llmBusy', 'saturated', 'capacity', 'load', 'nodeLoad'])
    assert.equal(sim[method], undefined, method);
  assert.deepEqual(Object.getOwnPropertySymbols(sim.ctx), [], 'the context has no transitional handlers');
  assert.ok(!Object.values(sim.ctx).includes(sim), 'the context does not hand out the simulator');
});

test('every stock type is defined once in its own module, and the transitional dispatch is gone', () => {
  const fs = require('node:fs');
  assert.deepEqual(stock.definitions.map((d) => d.id), PALETTE);
  for (const def of stock.definitions) assert.equal(require(`../nodes/${def.id}.js`), def, `${def.id} comes from nodes/${def.id}.js`);
  assert.equal(stock.registry.get('llm').family, 'llm');
  assert.deepEqual(T.defaults('llm'), { maxSeqs: 32, queueMax: 64, prefillTps: 12000, decodeTps: 60, batchPenalty: 2, maxBatchedTokens: 2048, cacheK: 400, warmup: 30, costHour: 5, billing: 'hour', sleepAfter: 0, batchCap: 50 });
  assert.equal(fs.existsSync(path.join(repo, 'core/legacy.js')), false);
  const core = fs.readFileSync(path.join(repo, 'core/sim.js'), 'utf8');
  for (const word of ["'llm'", "'api'", 'h_', 'LEGACY']) assert.ok(!core.includes(word), `core/sim.js mentions ${word}`);
});

// An LLM replica reports its busy slot-seconds in the old units, slotT × maxSeqs, and they grow from the reset on.
test('an LLM reports its busy slot-seconds as slotT times maxSeqs', () => {
  const g = graph([N('s', 'source', { rps: 20, prompt: 500, out: 50 }), N('l', 'llm', { maxSeqs: 8 }, 10), N('k', 'service', {}, 20)], [['s', 'l']]);
  const sim = new Sim(g, 3);
  steps(sim, 300);
  assert.ok(sim.R('l').slotT > 0);
  assert.equal(sim.busySlotSeconds('l'), sim.R('l').slotT * 8);
  sim.resetStats();
  assert.equal(sim.busySlotSeconds('l'), 0);
  steps(sim, 100);
  assert.equal(sim.busySlotSeconds('l'), sim.R('l').slotT * 8);
  assert.deepEqual([sim.busySlotSeconds('k'), sim.busySlotSeconds('s'), sim.busySlotSeconds('missing')], [null, null, null]);
});

// The percentile samples keep their own generators: TTFT and E2E share seed|stats, TPOT has seed|tpot. Past the
// reservoir of 40 000, each interactive success reads the shared stats generator twice (TTFT, then E2E) and the TPOT
// generator once; the model's generator is not read.
test('TTFT and E2E share one sampling generator, TPOT has its own, and neither moves the model', () => {
  const { mulberry32, hashStr } = require('../core/random.js');
  const sim = new Sim(graph([N('s', 'source', { rps: 0 })], []), 5), node = sim.node('s');
  const succeed = (n, tpot) => {
    for (let i = 0; i < n; i++) {
      const req = { t0: sim.t, tft: sim.t, tpot, batch: false, closed: false };
      sim.ctx.arrive(node, req)(true);
    }
  };
  succeed(40000, 10);
  const stats = mulberry32(hashStr('5|stats')), tpot = mulberry32(hashStr('5|tpot')), model = mulberry32(5);
  succeed(3, 10); succeed(2, null);
  for (let i = 0; i < 2 * 5; i++) stats();
  for (let i = 0; i < 3; i++) tpot();
  assert.deepEqual([sim.statRand(), sim.tpotRand(), sim.rand()], [stats(), tpot(), model()]);
  assert.deepEqual([sim.resT.n, sim.resE.n, sim.resP.n], [40005, 40005, 40003]);
});

/* ---------- the resource an LLM node is held by ---------- */

// One rule answers the Bottleneck column of the CLI, the bind of the summary and the mark on the editor's card, so
// the browser and the terminal never name different resources for the same node.
test('the bind rule puts active KV first, then prefill, and keeps the chunked-prefill tie on prefill', () => {
  const { bindOf } = require('../core/bind.js');
  // KV wins only when it is strictly above both other shares; a tie stays with the resource it ties.
  assert.equal(bindOf(0.2, 0.1, 0.9, false), 'kv');
  assert.equal(bindOf(0.9, 0.1, 0.9, false), 'slot', 'a tie with the slots is not a KV bind');
  assert.equal(bindOf(0.1, 0.9, 0.9, true), 'pre', 'a tie with a saturated prefill stays prefill');
  // Without a KV pool there is no KV share at all.
  assert.equal(bindOf(0.1, 0.05, null, false), 'slot');
  assert.equal(bindOf(0.0, 0.0, null, true), 'slot');
  // Prefill is named ahead of the slots when it is larger, and from 70 % up under chunked prefill.
  assert.equal(bindOf(0.5, 0.6, 0.1, false), 'pre');
  assert.equal(bindOf(0.95, 0.7, 0.1, true), 'pre', 'chunked prefill at 70 % already takes GPU time from decode');
  assert.equal(bindOf(0.95, 0.7, 0.1, false), 'slot', 'without a token budget prefill has to be the larger share');
  assert.equal(bindOf(0.95, 0.69, 0.1, true), 'slot');
  // The stock LLM and the run summary both read the same bindOf rule.
  const read = (p) => {
    const sim = new Sim(graph([N('l', 'llm', p)], []), 1), r = sim.R('l');
    r.paidT = 10; r.slotT = 9.5; r.preT = 7.5; r.kvT = 1;
    return {
      node: sim.registry.get('llm').report(sim.ctx, sim.node('l'), r).load.by,
      summary: sim.summary(75, false).bind,
      kv: sim.registry.get('llm').report(sim.ctx, sim.node('l'), r).load.kv,
    };
  };
  assert.deepEqual([read({ maxBatchedTokens: 2048 }).node, read({ maxBatchedTokens: 2048 }).summary], ['pre', 'pre']);
  assert.deepEqual([read({ maxBatchedTokens: 0 }).node, read({ maxBatchedTokens: 0 }).summary], ['slot', 'slot']);
  assert.equal(read({ maxBatchedTokens: 0, cacheK: 0 }).kv, null);
});

/* ---------- what a service and an external API report ---------- */

// A saturated service used to print "—" for its utilization, so a bottleneck below the model stayed invisible. It now
// reports the share of its slots that were busy over the run, and nothing else: no pool, so the LLM totals of the
// summary are the same whether the service is there or not.
test('a saturated service reports its utilization without joining the LLM pool of the summary', () => {
  const g = graph([N('c', 'source', { rps: 4, prompt: 100, out: 20, timeout: 600 }), N('v', 'service', { conc: 1, ms: 400 }, 10), N('l', 'llm', { maxSeqs: 16, decodeTps: 200 }, 20)],
    [['c', 'v'], ['v', 'l']]);
  const sim = new Sim(g, 1);
  steps(sim, 500); sim.resetStats(); steps(sim, 6000);
  const report = sim.nodeReport(), row = report.find((r) => r.id === 'v');
  assert.ok(row.load > 0.9, `one slot at 400 ms under 4 rps is saturated, got ${row.load}`);
  assert.deepEqual([row.slot, row.prefill, row.bind], [row.load, null, 'slot']);
  assert.equal(report.find((r) => r.id === 'c').load, null, 'a source still reports no load');
  // paidT is the whole run, as it is for an LLM node, so the share is of the run and not of the busy time alone.
  const T = sim.t - sim.t0, r = sim.R('v');
  assert.ok(Math.abs(r.paidT - T) < 1e-6, `${r.paidT} against ${T}`);
  assert.ok(Math.abs(row.load - r.slotT / r.paidT) < 1e-12);
  // The service brings no pool, so every LLM field of the summary counts the one LLM node alone.
  const sm = sim.summary(75, true), llm = sim.registry.get('llm').report(sim.ctx, sim.node('l'), sim.R('l'));
  assert.equal(sm.nLlm, 1);
  assert.ok(Math.abs(sm.util - llm.load.v) < 1e-12, 'the pool utilization is the LLM node alone');
  assert.equal(sim.registry.get('service').report(sim.ctx, sim.node('v'), sim.R('v')).pool, undefined, 'a service reports no pool');
  assert.equal(sim.summary(75, true).even, null);
});

// Sub-step services (e.g. 5 ms default) start and finish between 10 ms step boundaries, so sampling state.busy only on
// step ticks would undercount them; occupancy must integrate across timer boundaries and respect resetStats and kill.
test('a sub-step service accounts occupancy between timer events and across resetStats and kill', () => {
  const short = new Sim(graph([N('c', 'source', { rps: 10, prompt: 100, out: 20, timeout: 60 }), N('s', 'service', { conc: 1, ms: 5 }, 10)], [['c', 's']]), 1);
  steps(short, 10000);
  const shortLoad = short.nodeReport().find((r) => r.id === 's').load;
  assert.ok(shortLoad > 0.035 && shortLoad < 0.065, `10 rps × 5 ms on 1 slot should be ~5 %, got ${shortLoad}`);
  // resetStats and kill boundaries: 500 ms occupied before resetStats is excluded; 300 ms occupied before kill counts.
  const sim = new Sim(graph([N('s', 'service', { conc: 1, ms: 800 })], []), 1);
  sim.call('s', ingressReq(0), () => {});
  steps(sim, 50);                          // 0.5 s elapsed; job runs until 0.801 s
  sim.resetStats();
  steps(sim, 20);                          // 0.2 s into window, job still active
  sim.kill('s');                           // killed at 0.7 s: 0.2 s of post-reset busy time
  steps(sim, 30);                          // 0.3 s idle after kill
  const row = sim.nodeReport().find((r) => r.id === 's');
  assert.ok(Math.abs(row.load - 0.4) < 0.02, `expected ~0.2 s / 0.5 s = 0.40 load across reset and kill, got ${row.load}`);
});

// Before the type answered routeInfo at all, an external API looked like room for 1000 requests that is never full,
// so a router without burst never counted its limit. It now answers the limit as its capacity and goes quiet once the
// token bucket is empty, and a router that weighs load spreads requests over the exits that have room.
test('an external API answers its rate limit as capacity and reports itself saturated once the bucket is empty', () => {
  const g = graph([N('r', 'router', { strategy: 'least', burst: false }), N('a', 'api', { ...PAID, limit: 2 }, 10), N('b', 'api', PAID, 20)], [['r', 'a'], ['r', 'b']]);
  const sim = new Sim(g, 1);
  assert.deepEqual([sim.ctx.routeInfo('a').capacity, sim.ctx.routeInfo('b').capacity], [2, 1000], 'no limit means room for 1000');
  assert.deepEqual([sim.ctx.routeInfo('a').saturated, sim.ctx.routeInfo('b').saturated], [false, false]);
  // Two calls empty the bucket of the limited API; the third would be refused, so the router may step around it.
  for (let i = 0; i < 2; i++) sim.registry.get('api').onRequest(sim.ctx, sim.node('a'), sim.R('a'), ingressReq(i), () => {});
  assert.deepEqual([sim.ctx.routeInfo('a').saturated, sim.ctx.routeInfo('a').busy, sim.ctx.routeInfo('a').demand], [true, 2, 2]);
  // The bucket refills at the limit, so the exit is available again a second later and is not written off for good.
  steps(sim, 100);
  assert.equal(sim.ctx.routeInfo('a').saturated, false, 'the limit refills while nothing calls the node');
  // least over two unlimited APIs weighs the calls in flight and in transit, so both exits receive work.
  const slow = { ttftMs: 2000, tps: 1 };
  const balance = (lp) => {
    const sim2 = new Sim(graph([N('r', 'router', { strategy: 'least', burst: false }), N('x', 'api', { ...slow, ...lp }, 10), N('y', 'api', slow, 20)], [['r', 'x'], ['r', 'y']]), 1);
    for (let i = 0; i < 6; i++) sim2.registry.get('router').onRequest(sim2.ctx, sim2.node('r'), sim2.R('r'), ingressReq(i), () => {});
    steps(sim2, 20);
    return [sim2.R('x').nIn, sim2.R('y').nIn];
  };
  assert.deepEqual(balance({}), [3, 3], 'least spreads the load over two equal APIs');
  // When limited to 6 rps, offered rate vs limit (1/6 after one call) beats the unlimited exit's busy/1000.
  assert.deepEqual(balance({ limit: 6 }), [1, 5], 'least weighs offered rate against the rate limit');
  // Cross-family least with burst:false: an API with a non-binding 20 rps limit under 8 rps total load must not be
  // starved by latency-inflated concurrency/limit skew against a 32-slot LLM.
  const mix = new Sim(graph([
    N('s', 'source', { rps: 8, prompt: 1000, out: 100 }),
    N('r', 'router', { strategy: 'least', burst: false }, 10),
    N('l', 'llm', { maxSeqs: 32 }, 20),
    N('a', 'api', { ttftMs: 600, tps: 80, limit: 20 }, 30),
  ], [['s', 'r'], ['r', 'l'], ['r', 'a']]), 1);
  steps(mix, 6000);
  assert.ok(mix.R('a').nIn > mix.R('l').nIn * 0.5, `non-binding API limit must not starve API: api=${mix.R('a').nIn} vs llm=${mix.R('l').nIn}`);
  assert.ok(mix.ctx.routeInfo('a').load < 0.5, `8 rps offered to a 20 rps API should report <50% load, got ${mix.ctx.routeInfo('a').load}`);
});

/* ---------- graph and editor rules read from the catalog ---------- */

// Recorded on 1292c47: which event changes which stock type, which types end a chain of calls, and which fields an
// edit takes out of calibration.
const EVENT_MATRIX = {
  slow: ['gateway', 'classifier', 'agent', 'service', 'llm', 'api', 'embedder', 'reranker', 'vectordb', 'cache', 'guardrails', 'tools'],
  flush: ['llm', 'api'], spike: ['source'], bust: ['source'], bloat: ['source'],
};
test('stock events, terminal types and calibration fields keep their recorded rules', () => {
  const g = { nodes: [...PALETTE, 'company.private'].map((type) => ({ id: type, name: type, type })), edges: [] };
  for (const event of Object.keys(T.EVENTS)) {
    const changes = g.nodes.filter((n) => T.eventProblem(g, { t: 1, do: event, node: n.id }) === null).map((n) => n.type);
    const want = { kill: [...PALETTE, 'company.private'], restore: [...PALETTE, 'company.private'] }[event]
      || [...EVENT_MATRIX[event.replace(/^un/, '')], ...(event.replace(/^un/, '') === 'slow' ? ['company.private'] : [])];
    assert.deepEqual(changes, want, event);
  }
  assert.deepEqual(PALETTE.filter(T.TERMINAL), ['llm', 'api']);
  assert.equal(T.TERMINAL('company.private'), false);
  assert.deepEqual(T.MODEL_KEYS, ['prefillTps', 'decodeTps', 'batchPenalty']);
  assert.deepEqual(T.edgeProblem({ nodes: [{ id: 'a', type: 'api' }, { id: 's', type: 'service' }], edges: [] }, 'a', 's'), 'LLM nodes and external APIs cannot call other nodes');
});

// A private type declares, in its one definition, that it ends the chain, which events change it, its tool role and
// which of its fields an edit takes out of calibration. The scenario rules of its catalog follow.
test('a private type declares its terminal port, events, tool role and calibration fields in its definition', () => {
  const sink = custom({ id: 'sink', terminal: true, actions: ['flush'], role: 'tool',
    fields: service.fields(1, 100, [{ k: 'speed', label: 'Speed', def: 5, min: 0, calibration: true }]) });
  const registry = createRegistry([...stock.definitions, sink]), tools = createScenarioTools(registry);
  const g = { nodes: [{ id: 'k', name: 'k', type: 'sink' }, { id: 's', name: 's', type: 'service' }], edges: [] };
  assert.equal(tools.TERMINAL('sink'), true);
  assert.equal(T.TERMINAL('sink'), false, 'the stock catalog does not know the private type');
  assert.match(tools.edgeProblem(g, 'k', 's'), /cannot call other nodes/);
  assert.equal(tools.edgeProblem(g, 's', 'k'), null);
  assert.equal(tools.eventProblem(g, { t: 1, do: 'flush', node: 'k' }), null);
  assert.match(tools.eventProblem(g, { t: 1, do: 'slow', node: 'k' }), /has no effect/);
  assert.deepEqual(tools.MODEL_KEYS, ['prefillTps', 'decodeTps', 'batchPenalty', 'speed']);
  assert.deepEqual([tools.TYPES.sink.terminal, tools.TYPES.sink.role, tools.TYPES.sink.actions, tools.TYPES.sink.fields.at(-2).calibration], [true, 'tool', ['flush'], true]);
  assert.deepEqual([tools.TYPES.service.terminal, tools.TYPES.service.actions, tools.TYPES.llm.fields.find((f) => f.k === 'decodeTps').calibration], [false, ['slow'], true]);
  assert.throws(() => createRegistry([custom({ actions: ['explode'] })]), /"probe".*action.*explode/);
});

test('external API exposes advanced optional fields without altering MODEL_KEYS', () => {
  const byKey = new Map(T.TYPES.api.fields.map((f) => [f.k, f]));
  const rawByKey = new Map(require('../nodes/api.js').fields.map((f) => [f.k, f]));
  for (const k of ['prefillTps', 'itpm', 'otpm', 'priceCacheWrite']) {
    const f = byKey.get(k), raw = rawByKey.get(k);
    assert.ok(f && raw, `missing api field ${k}`);
    assert.equal(f.def, 0, `${k}.def`);
    assert.equal(f.min, 0, `${k}.min`);
    assert.equal(f.advanced, true, `${k}.advanced`);
    assert.equal(Boolean(f.calibration), false, `${k}.calibration`);
    assert.ok(Array.isArray(raw.label) && raw.label[0] && raw.label[1], `${k} raw EN/RU labels`);
    assert.equal(typeof f.label, 'string', `${k} active label`);
  }
  assert.deepEqual(T.MODEL_KEYS, ['prefillTps', 'decodeTps', 'batchPenalty']);
});

test('external API reports itpm/otpm saturation and load, refills over time, fails over in router, and rejects atomically', () => {
  const req = (id, prompt = 1000, out = 20) => ({ id, src: 'c', prefix: 0, session: null, prompt, shared: 0, out, tpot: null });
  // 1) itpm saturation tracks rejected request cost even when partial tokens (>1) have refilled.
  const sim = new Sim(graph([N('a', 'api', { ...PAID, itpm: 60000 })], []), 1);
  const api = sim.registry.get('api');
  const results = [];
  for (let i = 0; i < 3; i++) api.onRequest(sim.ctx, sim.node('a'), sim.R('a'), req(i, 25000, 10), (ok, err) => results.push([i, ok, err ?? null]));
  assert.deepEqual(results, [[2, false, 'api_429']], 'third 25k call exceeds 60k itpm bucket');
  assert.equal(sim.ctx.routeInfo('a').saturated, true, 'itpm exhaustion marks node saturated');
  assert.ok(sim.ctx.routeInfo('a').load >= 1, 'saturated itpm node reports load >= 1');
  // After 1 s (+1000 tokens = 11k left): still saturated for the rejected 25k call.
  steps(sim, 100);
  assert.equal(sim.ctx.routeInfo('a').saturated, true, 'partial refill below rejected cost stays saturated');
  // After 15 more seconds (+15k -> 26k >= 25k): saturation clears.
  steps(sim, 1500);
  assert.equal(sim.ctx.routeInfo('a').saturated, false, 'saturation clears once bucket covers rejected cost');

  // 2) otpm saturation & router failover around saturated node.
  const failSim = new Sim(graph([
    N('r', 'router', { strategy: 'least', burst: false, failover: true }),
    N('a', 'api', { ...PAID, otpm: 200 }, 10),
    N('b', 'api', PAID, 20),
  ], [['r', 'a'], ['r', 'b']]), 1);
  api.onRequest(failSim.ctx, failSim.node('a'), failSim.R('a'), req(10, 100, 150), () => {});
  const outRes = [];
  api.onRequest(failSim.ctx, failSim.node('a'), failSim.R('a'), req(11, 100, 100), (ok, err) => outRes.push([ok, err ?? null]));
  assert.deepEqual(outRes, [[false, 'api_429']]);
  assert.equal(failSim.ctx.routeInfo('a').saturated, true, 'otpm rejection marks node saturated');
  // Next routed calls go to b without hitting a while a is saturated.
  const router = failSim.registry.get('router');
  for (let i = 12; i < 16; i++) router.onRequest(failSim.ctx, failSim.node('r'), failSim.R('r'), req(i, 100, 100), () => {});
  assert.equal(failSim.R('a').nIn, 0, 'router skips otpm-saturated exit a');
  assert.equal(failSim.R('b').nIn, 4, 'router sends all 4 calls to unsaturated exit b');

  // 3) Atomicity: failing one bucket must never drain any other bucket.
  const aSim = new Sim(graph([N('a', 'api', { ...PAID, limit: 2, itpm: 5000, otpm: 100 })], []), 1);
  const log = [];
  const call = (id, prompt, out) => api.onRequest(aSim.ctx, aSim.node('a'), aSim.R('a'), req(id, prompt, out), (ok, err) => log.push([id, ok, err ?? null]));
  // Fails otpm (150 > 100) -> limit & itpm remain untouched.
  call(0, 5000, 150);
  call(1, 5000, 100);
  // Reset with bigger otpm: fail itpm -> limit & otpm remain untouched.
  const bSim = new Sim(graph([N('a', 'api', { ...PAID, limit: 2, itpm: 5000, otpm: 200 })], []), 1);
  const logB = [];
  const callB = (id, prompt, out) => api.onRequest(bSim.ctx, bSim.node('a'), bSim.R('a'), req(id, prompt, out), (ok, err) => logB.push([id, ok, err ?? null]));
  callB(0, 3000, 50); // passes: left limit=1, itpm=2000, otpm=150
  callB(1, 3000, 50); // fails itpm (3000 > 2000) -> must NOT drain limit or otpm
  callB(2, 2000, 150); // uses remaining limit=1, itpm=2000, otpm=150
  // Fail limit on cSim -> itpm & otpm remain untouched (check via routeInfo after limit refill).
  const cSim = new Sim(graph([N('a', 'api', { ...PAID, limit: 1, itpm: 5000, otpm: 200 })], []), 1);
  const logC = [];
  const callC = (id, prompt, out) => api.onRequest(cSim.ctx, cSim.node('a'), cSim.R('a'), req(id, prompt, out), (ok, err) => logC.push([id, ok, err ?? null]));
  callC(0, 1000, 50); // drains limit=1 -> left itpm=4000, otpm=150
  callC(1, 4000, 150); // fails limit=1 (api_429) -> must NOT drain itpm or otpm
  steps(cSim, 100); // 1s refills limit back to 1
  callC(2, 4000, 150); // must succeed using intact itpm & otpm
  steps(aSim, 300); steps(bSim, 300); steps(cSim, 300);
  assert.deepEqual(log, [[0, false, 'api_429'], [1, true, null]], 'failed otpm did not drain limit or itpm');
  assert.deepEqual(logB, [[1, false, 'api_429'], [0, true, null], [2, true, null]], 'failed itpm did not drain limit or otpm');
  assert.deepEqual(logC, [[1, false, 'api_429'], [0, true, null], [2, true, null]], 'failed limit did not drain itpm or otpm');

  // 4) P0 #2: RPS-only saturation does not floor load to 1 (preserves existing least-loaded routing).
  const rpsSim = new Sim(graph([N('a', 'api', { ...PAID, limit: 1.6 })], []), 1);
  api.onRequest(rpsSim.ctx, rpsSim.node('a'), rpsSim.R('a'), req(20, 100, 10), () => {});
  rpsSim.R('a').cIn = 1;
  assert.equal(rpsSim.ctx.routeInfo('a').saturated, true, 'RPS bucket drained below 1');
  assert.ok(Math.abs(rpsSim.ctx.routeInfo('a').load - 1 / 1.6) < 1e-12, `RPS-only load stays rate/limit, got ${rpsSim.ctx.routeInfo('a').load}`);

  // 5) P0 #3: Legacy pre-change API node passed directly to Sim without new fields never produces NaN cost.
  const legG = graph([{ id: 'a', type: 'api', name: 'a', x: 0, y: 0, p: { ttftMs: 100, tps: 100, limit: 0, priceIn: 0.5, priceCached: 0.05, priceOut: 1.5, cacheTtl: 300 } }], []);
  const legSim = new Sim(legG, 1);
  api.onRequest(legSim.ctx, legSim.node('a'), legSim.R('a'), req(30, 1000, 10), () => {});
  assert.equal(legSim.R('a').cost, 0.0005, 'legacy API admission cost is finite and exact');
  steps(legSim, 200);
  assert.ok(Math.abs(legSim.R('a').cost - 0.000515) < 1e-12, `legacy API completion cost exact, got ${legSim.R('a').cost}`);

  // 6) P1 #6 & #3: Live quota edit disables/re-enables otpm -> old job cancellation does not refund into new bucket,
  // and reading routeInfo() while disabled never changes the outcome of toggling otpm off and back on.
  const editSim = new Sim(graph([N('a', 'api', { ttftMs: 2000, tps: 100, otpm: 100 })], []), 1);
  const r1 = { ...req(40, 100, 80), dead: false, deadAt: 0 };
  api.onRequest(editSim.ctx, editSim.node('a'), editSim.R('a'), r1, () => {});
  editSim.node('a').p.otpm = 0;
  api.onRequest(editSim.ctx, editSim.node('a'), editSim.R('a'), req(49, 100, 1), () => {}); // call while disabled drops old bucket
  editSim.node('a').p.otpm = 100;
  const r2 = { ...req(41, 100, 100), dead: false, deadAt: 0 };
  api.onRequest(editSim.ctx, editSim.node('a'), editSim.R('a'), r2, () => {});
  r1.dead = true; r1.deadAt = editSim.t;
  steps(editSim, 2);
  const r3Log = [];
  api.onRequest(editSim.ctx, editSim.node('a'), editSim.R('a'), req(42, 100, 80), (ok, err) => r3Log.push([ok, err ?? null]));
  assert.deepEqual(r3Log, [[false, 'api_429']], 'old otpm job did not refund into replacement bucket');

  const toggleOutcome = (readRouteInfo) => {
    const tSim = new Sim(graph([N('a', 'api', { ttftMs: 2000, tps: 100, otpm: 100 })], []), 1);
    api.onRequest(tSim.ctx, tSim.node('a'), tSim.R('a'), req(43, 100, 100), () => {});
    tSim.node('a').p.otpm = 0;
    if (readRouteInfo) tSim.ctx.routeInfo('a');
    tSim.node('a').p.otpm = 100;
    const out = [];
    api.onRequest(tSim.ctx, tSim.node('a'), tSim.R('a'), req(44, 100, 100), (ok, err) => out.push([ok, err ?? null]));
    return out;
  };
  assert.deepEqual(toggleOutcome(true), toggleOutcome(false), 'reading routeInfo() does not alter live quota toggle outcome');

  // 7) P1 #7: Fractional sub-one TPM (0.5) is consistent in admission, saturation, load and refill.
  for (const fieldKey of ['itpm', 'otpm']) {
    const fSim = new Sim(graph([N('a', 'api', { ...PAID, [fieldKey]: 0.5 })], []), 1);
    const fLog = [];
    api.onRequest(fSim.ctx, fSim.node('a'), fSim.R('a'), req(50, 1, 1), (ok, err) => fLog.push([50, ok, err ?? null]));
    assert.equal(fSim.ctx.routeInfo('a').saturated, true, `${fieldKey}=0.5 saturated after 1-token call`);
    assert.ok(fSim.ctx.routeInfo('a').load >= 1, `${fieldKey}=0.5 load >= 1 while saturated`);
    api.onRequest(fSim.ctx, fSim.node('a'), fSim.R('a'), req(51, 1, 1), (ok, err) => fLog.push([51, ok, err ?? null]));
    assert.deepEqual(fLog, [[51, false, 'api_429']], `${fieldKey}=0.5 rejects immediate 2nd 1-token call`);
    steps(fSim, 12100); // > 120 s refills 1 token at 0.5/60 tok/s
    assert.equal(fSim.ctx.routeInfo('a').saturated, false, `${fieldKey}=0.5 clears saturation after 120 s`);
    api.onRequest(fSim.ctx, fSim.node('a'), fSim.R('a'), req(52, 1, 1), (ok, err) => fLog.push([52, ok, err ?? null]));
    steps(fSim, 200);
    assert.deepEqual(fLog, [[51, false, 'api_429'], [50, true, null], [52, true, null]], `${fieldKey}=0.5 admits after refill`);
  }

  // 8) P2 #10: Genuine router failover where primary actually receives the call, returns api_429, and fails over.
  for (const failover of [true, false]) {
    const foSim = new Sim(graph([
      N('r', 'router', { strategy: 'rr', burst: false, failover }),
      N('a', 'api', { ...PAID, itpm: 1000 }, 10),
      N('b', 'api', PAID, 20),
    ], [['r', 'a'], ['r', 'b']]), 1);
    const foLog = [];
    foSim.registry.get('router').onRequest(foSim.ctx, foSim.node('r'), foSim.R('r'), req(60, 2000, 10), (ok, err) => foLog.push([ok, err ?? null]));
    steps(foSim, 200);
    assert.equal(foSim.R('a').nIn, 1, `failover=${failover}: primary a received the call`);
    assert.equal(foSim.R('a').nErr, 1, `failover=${failover}: primary a failed with api_429`);
    assert.equal(foSim.R('b').nIn, failover ? 1 : 0, `failover=${failover}: secondary b call count`);
    assert.deepEqual(foLog, [failover ? [true, null] : [false, 'api_429']], `failover=${failover}: outcome`);
  }
});
