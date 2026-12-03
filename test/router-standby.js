'use strict';
// The primary / standby router and the node-reference field it uses. Run: node test/router-standby.js
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { Sim, STEP } = require('../sim.js');
const T = require('../types.js');
const { createRegistry } = require('../core/registry.js');
const service = require('../nodes/families/service.js');
const stock = require('../nodes/index.js');
const { applySet, InputError } = require('../experiments/variants.js');
const { inspectDocument } = require('../scenario/document.js');
const inspect = (raw) => inspectDocument(raw, stock.registry);

const N = (id, type, p = {}, y = 0) => ({ id, type, name: id, x: 0, y, p: { ...T.defaults(type), ...p } });
const graph = (nodes, edges) => ({ dir: 'h', cfg: { thr: 75 }, nodes, edges: edges.map(([from, to], i) => ({ id: 'e' + i, from, to })) });
const req = (id) => ({ id, src: 'c', prefix: 0, session: null, prompt: 1000, shared: 600, out: 20, tpot: null, dead: false });
const counts = (sim) => [sim.R('ca').nIn, sim.R('cb').nIn];   // requests that reached Cache A and Cache B
const steps = (sim, n) => { for (let i = 0; i < n; i++) sim.step(STEP); return sim; };

/* ---------- the field kind ---------- */

const probe = (fields) => ({ id: 'probe', family: service.family, label: 'Probe', group: 'Controls', icon: 'M3 9h12', fields: [...service.fields(1, 1), ...fields] });

test('a node-reference field defaults to the empty string; any other default stops the catalog', () => {
  const ok = createRegistry([...stock.definitions, probe([{ k: 'to', label: 'To', def: '', ref: 'child' }])]);
  assert.equal(ok.get('probe').fields.find((f) => f.k === 'to').def, '');
  assert.throws(() => createRegistry([...stock.definitions, probe([{ k: 'to', label: 'To', def: 5, ref: 'child' }])]), /"probe".*"to".*default/);
  assert.throws(() => createRegistry([...stock.definitions, probe([{ k: 'to', label: 'To', def: '', ref: 'sibling' }])]), /"probe".*"to".*ref/);
});

const doc = (routerP) => ({
  nodes: [
    { id: 'in', type: 'router', name: 'Ingress', p: { strategy: 'standby', ...routerP } },
    { id: 'ca', type: 'router', name: 'Cache A', p: {} },
    { id: 'cb', type: 'router', name: 'Cache B', p: {} },
  ],
  edges: [{ from: 'in', to: 'ca' }, { from: 'in', to: 'cb' }],
});

test('the document keeps role IDs as written and replaces a non-string with the default', () => {
  const kept = inspect(doc({ primary: 'cb', standby: 'ca' }));
  assert.deepEqual([kept.graph.nodes[0].p.primary, kept.graph.nodes[0].p.standby], ['cb', 'ca']);
  assert.deepEqual(kept.diagnostics, []);
  const bad = inspect(doc({ primary: 7 }));
  assert.equal(bad.graph.nodes[0].p.primary, '');
  assert.deepEqual(bad.diagnostics.map((d) => [d.code, d.path]), [['invalid-value', '/nodes/0/p/primary']]);
  assert.deepEqual(T.exportScenario(kept.graph).nodes[0].p, { ...T.defaults('router'), strategy: 'standby', primary: 'cb', standby: 'ca' });
});

test('a stored ID never rebinds: a name is not looked up, and the ID of a deleted node stays dangling', () => {
  const named = inspect(doc({ primary: 'Cache B' })).graph.nodes[0].p;
  assert.equal(named.primary, 'Cache B');                               // a name is not an ID; check reports it
  const d = doc({ primary: 'gone' }); d.nodes[2].name = 'gone';         // another node now carries the old ID as its name
  const g = inspect(d).graph;
  assert.equal(g.nodes[0].p.primary, 'gone');
  const { sim } = (() => { const s = new Sim(g, 1); s.call('in', req(0), () => {}); steps(s, 100); return { sim: s }; })();
  assert.deepEqual(counts(sim), [0, 0]);                                 // no request reaches the node named "gone"
});

test('export leaves out an empty reference, so an old scenario saves as before', () => {
  const g = T.sanitize({ nodes: [{ id: 'r', type: 'router', name: 'R', p: { strategy: 'least' } }], edges: [] });
  assert.deepEqual(Object.keys(T.exportScenario(g).nodes[0].p), ['strategy', 'easyPct', 'escalatePct', 'spill', 'spillGap', 'spillRatio', 'burst', 'failover']);
});

test('--set names a role by node name or ID and refuses an unknown node', () => {
  const g = T.sanitize(doc({ primary: 'ca', standby: 'cb' }));
  applySet(g, 'Ingress.primary=Cache B'); applySet(g, 'Ingress.standby=ca');
  assert.deepEqual([g.nodes[0].p.primary, g.nodes[0].p.standby], ['cb', 'ca']);
  assert.throws(() => applySet(g, 'Ingress.primary=Cache C'), (e) => e instanceof InputError && e.code === 'node_not_found');
  g.nodes[1].name = 'Twin'; g.nodes[2].name = 'Twin';
  assert.throws(() => applySet(g, 'Ingress.primary=Twin'), (e) => e instanceof InputError && e.code === 'ambiguous_node');
  applySet(g, 'Ingress.primary=ca');                                  // an ID stays exact
  assert.equal(g.nodes[0].p.primary, 'ca');
});

test('schema describes a role field as a node reference', () => {
  const { describe } = require('../cli/schema.js');
  const types = { router: T.TYPES.router };
  const r = describe('node.router', { operations: [], types, metrics: [], conditions: [], messages: {} }, { editionId: 'x', buildId: 'y' });
  const f = r.fields.find((x) => x.key === 'primary');
  assert.deepEqual([f.type, f.default], ['node', '']);
});

/* ---------- routing ---------- */

// An ingress router over two cache routers that share three replicas; each cache router keeps its own strategy.
const pool = (ingress, order = ['ca', 'cb']) => graph(
  [N('in', 'router', { strategy: 'standby', primary: 'ca', standby: 'cb', ...ingress }), ...order.map((id, i) => N(id, 'router', { strategy: 'rr' }, 10 + i)),
    ...[0, 1, 2].map((i) => N('m' + i, 'service', { conc: 4, ms: 200 }, 20 + i))],
  [...order.map((id) => ['in', id]), ...['ca', 'cb'].flatMap((c) => [0, 1, 2].map((i) => [c, 'm' + i]))]);
// Sends count requests to the ingress at 0 s, applies act(sim) at the given times, runs 2 s. → {sim, log}
function run(g, count, acts = []) {
  const sim = new Sim(g, 1), log = [];
  for (let i = 0; i < count; i++) { const r = req(i); sim.call('in', r, (ok, err) => log.push([i, ok, err ?? null])); }
  for (const [t, act] of acts) sim.after(t, () => act(sim));
  steps(sim, 200);
  return { sim, log };
}

test('with both cache routers up every request goes to the primary, in either diagram order', () => {
  for (const order of [['ca', 'cb'], ['cb', 'ca']]) {
    const { sim, log } = run(pool({}, order), 20);
    assert.deepEqual(counts(sim), [20, 0], order.join());
    assert.ok(log.every((x) => x[1]));
  }
  const swapped = run(pool({ primary: 'cb', standby: 'ca' }), 20).sim;
  assert.deepEqual(counts(swapped), [0, 20]);
});

test('a saturated healthy primary keeps all new requests', () => {
  const g = pool({}); g.nodes.find((n) => n.id === 'ca').p.strategy = 'least';
  for (const n of g.nodes) if (n.type === 'service') n.p.conc = 1;    // the replicas saturate at once
  const { sim } = run(g, 30);
  assert.deepEqual(counts(sim), [30, 0]);
});

test('a primary taken down sends new requests to the standby; restored, it takes new requests again', () => {
  const sim = new Sim(pool({}), 1), done = [];
  const send = (k) => { for (let i = 0; i < k; i++) sim.call('in', req(i), (ok, err) => done.push([ok, err ?? null])); };
  send(5); steps(sim, 50);
  assert.deepEqual(counts(sim), [5, 0]);
  sim.kill('ca'); send(7); steps(sim, 50);
  assert.deepEqual(counts(sim), [5, 7]);
  sim.restore('ca'); send(3); steps(sim, 50);
  assert.deepEqual(counts(sim), [8, 7]);
  assert.ok(done.every((x) => x[0]), JSON.stringify(done));
});

test('requests running on the standby finish there after the primary returns', () => {
  const g = pool({}); for (const n of g.nodes) if (n.type === 'service') n.p.ms = 1000;
  const sim = new Sim(g, 1), done = [];
  sim.kill('ca');
  for (let i = 0; i < 4; i++) sim.call('in', req(i), (ok, err) => done.push([ok, err ?? null, sim.t]));
  steps(sim, 10); sim.restore('ca'); steps(sim, 200);
  assert.deepEqual(counts(sim), [0, 4]);
  assert.equal(done.length, 4);
  assert.ok(done.every((x) => x[0] && x[2] > 0.1), JSON.stringify(done));   // all finish after the restore at 0.1 s
});

test('a retryable error on the primary gives the standby a second attempt only with failover', () => {
  // The primary accepts the attempts and is taken down while they run: each fails with down, which a retry can fix.
  for (const [failover, expected] of [[true, { cb: 3, ok: 3 }], [false, { cb: 0, ok: 0 }]]) {
    const { sim, log } = run(pool({ failover }), 3, [[0.1, (s) => s.kill('ca')]]);
    assert.deepEqual({ cb: sim.R('cb').nIn, ok: log.filter((x) => x[1]).length }, expected, `failover=${failover}`);
    if (!failover) assert.ok(log.every((x) => x[2] === 'down'));
  }
});

test('an expired request gets no further attempt', () => {
  const sim = new Sim(pool({ failover: true }), 1), log = [], r = req(0);
  sim.call('in', r, (ok, err) => log.push([ok, err ?? null]));
  sim.after(0.1, () => { r.dead = true; sim.kill('ca'); });
  steps(sim, 200);
  assert.deepEqual([log, sim.R('cb').nIn], [[[false, 'down']], 0]);
});

test('both routers down, or no role set, returns no_upstream', () => {
  const down = run(pool({}), 2, []);
  const sim = new Sim(pool({}), 1), log = [];
  sim.kill('ca'); sim.kill('cb');
  sim.call('in', req(0), (ok, err) => log.push([ok, err ?? null])); steps(sim, 50);
  assert.deepEqual(log, [[false, 'no_upstream']]);
  assert.ok(down.log.every((x) => x[1]));
  const unset = run(pool({ primary: '', standby: '' }), 2);
  assert.deepEqual(unset.log.map((x) => x[2]), ['no_upstream', 'no_upstream']);
  const stray = run(pool({ primary: 'm0', standby: 'nowhere' }), 1);   // not destinations of the ingress
  assert.deepEqual(stray.log.map((x) => x[2]), ['no_upstream']);
});

test('the same node as primary and standby gets one attempt', () => {
  const { sim, log } = run(pool({ primary: 'ca', standby: 'ca' }), 2, [[0.1, (s) => s.kill('ca')]]);
  assert.deepEqual([sim.R('ca').nIn, sim.R('cb').nIn, log.map((x) => x[2])], [2, 0, ['down', 'down']]);
});

test('the standby strategy reads no random numbers', () => {
  const sim = new Sim(pool({}), 1), log = [];
  const ctx = { ...sim.ctx, random: () => { throw new Error('random read'); }, lognormal: () => { throw new Error('random read'); } };
  const router = stock.registry.get('router');
  for (let i = 0; i < 3; i++) router.onRequest(ctx, sim.node('in'), sim.R('in'), req(i), (ok, err) => log.push([ok, err ?? null]));
  sim.kill('ca');
  router.onRequest(ctx, sim.node('in'), sim.R('in'), req(3), (ok, err) => log.push([ok, err ?? null]));
  steps(sim, 200);
  assert.deepEqual([counts(sim), log.filter((x) => x[0]).length], [[3, 4], 4]);   // the three on Cache A fail over too
});

test('standbyRoles reports the configured exits and the one that takes new requests', () => {
  const sim = new Sim(pool({}), 1);
  const ids = (r) => r && [r.primary && r.primary.to, r.standby && r.standby.to, r.active && r.active.to];
  assert.deepEqual(ids(sim.standbyRoles('in')), ['ca', 'cb', 'ca']);
  sim.kill('ca'); assert.deepEqual(ids(sim.standbyRoles('in')), ['ca', 'cb', 'cb']);
  sim.kill('cb'); assert.deepEqual(ids(sim.standbyRoles('in')), ['ca', 'cb', null]);
  assert.equal(sim.standbyRoles('ca'), null);
});

/* ---------- the demo scenario in the CLI ---------- */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const repo = path.join(__dirname, '..');
const cli = (...args) => { const r = spawnSync(process.execPath, [path.join(repo, 'cli.js'), ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } }); assert.equal(r.status, 0, r.stderr); return r.stdout; };

// The demo at three checkpoints: Cache A is taken down at 60 s and restored at 120 s; one request arrives every 2 s.
test('the demo reports each cache router\'s exact requests at 60, 120 and 180 s: healthy, primary offline, restored', () => {
  const at = (sec) => JSON.parse(cli('run', 'scenarios/standby.json', '--seeds', '1', '--duration', String(sec), '--json'));
  const counts = (doc) => doc.standby[0].exits.map((e) => [e.name, e.role, e.received]);
  const runs = [60, 120, 180].map(at);
  assert.deepEqual(runs.map(counts), [
    [['Cache A', 'primary', 30], ['Cache B', 'standby', 0]],
    [['Cache A', 'primary', 30], ['Cache B', 'standby', 30]],
    [['Cache A', 'primary', 60], ['Cache B', 'standby', 30]],
  ]);
  for (const doc of runs) assert.equal(doc.mean.okShare, 1);
  // Both cache routers call the same eight replicas.
  const g = JSON.parse(require('node:fs').readFileSync(path.join(repo, 'scenarios/standby.json'), 'utf8'));
  const callees = (id) => g.edges.filter((e) => e.from === id).map((e) => e.to).sort();
  assert.equal(callees('cacheA').length, 8);
  assert.deepEqual(callees('cacheA'), callees('cacheB'));
  const text = cli('run', 'scenarios/standby.json', '--seeds', '1', '--duration', '60');
  assert.match(text, /\| Cache A \| cacheA \| primary of "Ingress" \| 30 \|/);
  assert.match(text, /\| Cache B \| cacheB \| standby of "Ingress" \| 0 \|/);
});

test('a scenario without a standby router keeps its old run report', () => {
  const doc = JSON.parse(cli('run', 'scenarios/gateway.json', '--seeds', '1', '--duration', '30', '--warmup', '0', '--json'));
  assert.equal('standby' in doc, false);
  assert.doesNotMatch(cli('run', 'scenarios/gateway.json', '--seeds', '1', '--duration', '30', '--warmup', '0'), /Primary \/ standby/);
});

/* ---------- check ---------- */

const fs = require('node:fs'), os = require('node:os');
function checkDoc(t, g) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-standby-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 's.json'); fs.writeFileSync(file, JSON.stringify(g));
  return JSON.parse(cli('check', file, '--format', 'agent-v1')).result.diagnostics.filter((d) => d.code === 'standby-roles');
}
const checkGraph = (p, extra = []) => ({ nodes: [{ id: 'c', type: 'source', name: 'C', p: {} }, { id: 'in', type: 'router', name: 'Ingress', p: { strategy: 'standby', ...p } },
  ...['ca', 'cb', ...extra].map((id) => ({ id, type: 'api', name: id.toUpperCase(), p: {} }))], edges: [{ from: 'c', to: 'in' }, ...['ca', 'cb', ...extra].map((to) => ({ from: 'in', to }))] });

test('check accepts set roles and warns about an unset, stale, repeated or unused destination', (t) => {
  assert.deepEqual(checkDoc(t, checkGraph({ primary: 'ca', standby: 'cb' })), []);
  const msgs = (p, extra) => checkDoc(t, checkGraph(p, extra)).map((d) => d.message);
  assert.match(msgs({ primary: '', standby: 'cb' }).join(), /Ingress.*no primary/);
  assert.match(msgs({ primary: 'ca', standby: 'gone' }).join(), /Ingress.*standby.*"gone".*not a destination/);
  assert.match(msgs({ primary: 'ca', standby: 'ca' }).join(), /Ingress.*same node/);
  assert.match(msgs({ primary: 'ca', standby: 'cb' }, ['cc']).join(), /Ingress.*"CC".*no traffic/);
  const [d] = checkDoc(t, checkGraph({ primary: '' }));
  assert.deepEqual(d.nodeIds, ['in']);
});

test('run warns like check when an override leaves the router without a usable standby', () => {
  const same = JSON.parse(cli('run', 'scenarios/standby.json', '--seeds', '1', '--duration', '10', '--set', 'Ingress.standby=cacheA', '--json'));
  assert.ok(same.warnings.some((w) => /Ingress.*same node/.test(w)), same.warnings.join('\n'));
  const stray = cli('run', 'scenarios/standby.json', '--seeds', '1', '--duration', '10', '--set', 'Ingress.standby=model1');
  assert.match(stray, /> Router "Ingress": the standby destination "Model-1" is not a destination of this router/);
  assert.deepEqual(JSON.parse(cli('run', 'scenarios/standby.json', '--seeds', '1', '--duration', '10', '--json')).warnings, []);
});
