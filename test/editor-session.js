#!/usr/bin/env node
'use strict';
// The editor's live session without a page: node test/editor-session.js
// One owner holds the diagram being edited, its run, the run state, the A/B baseline and the fast-forward job. Input
// edits keep the run; a new diagram gets a new run.
const assert = require('node:assert/strict');
const path = require('node:path');
const { Sim, STEP } = require('../sim.js');
const { defaults } = require('../types.js');
const { createEditorSession } = require('../ui/session.js');

let n = 0;
const ok = (name, f) => { f(); n++; console.log('ok  ' + name); };

// Two requests at 0 s reach one slot of guardrails with a 2 s check. The backend is on the diagram but not connected.
// Parameters left out take their type's defaults, as in an import; IDs stay as written.
const withDefaults = (g) => ({ ...g, nodes: g.nodes.map((n) => ({ ...n, p: { ...defaults(n.type), ...n.p } })) });
const queue = () => withDefaults({
  dir: 'h', cfg: { thr: 75 },
  nodes: [
    { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, p: {}, trace: [{ t: 0, prompt: 100, out: 10 }, { t: 0, prompt: 100, out: 10 }] },
    { id: 'g', type: 'guardrails', name: 'Check', x: 280, y: 40, p: { conc: 1, ms: 2000, queueMax: 500, blockPct: 0, costHour: 0 } },
    { id: 'b', type: 'service', name: 'Backend', x: 520, y: 40, p: { conc: 100, ms: 5, queueMax: 500, costHour: 0 } },
  ],
  edges: [{ id: 'e1', from: 'c', to: 'g' }],
});
const made = [];
const makeSim = (g) => { const s = new Sim(g, 1); made.push(s); return s; };
const stepUntil = (session, done, limit = 100000) => {
  for (let i = 0; i < limit && !done(); i++) session.sim.step(STEP);
  assert.ok(done(), 'the run reached the expected state');
};

ok('an input edit during service keeps the run, its clock and its timers; later work reads the new inputs', () => {
  const graph = queue(), session = createEditorSession(graph, makeSim);
  const sim = session.sim;
  assert.equal(session.graph, graph);
  stepUntil(session, () => session.reading('g').busy === 1 && session.reading('g').queued === 1);
  const t = sim.t, due = sim.timers.peek().t;
  session.editInputs((g) => {
    g.nodes.find((x) => x.id === 'g').p.ms = 0;
    g.edges.push({ id: 'e2', from: 'g', to: 'b' });
  });
  assert.equal(session.sim, sim, 'the same run');
  assert.equal(session.graph, graph, 'the same diagram');
  assert.equal(sim.t, t, 'the clock did not move');
  assert.equal(sim.timers.peek().t, due, 'the scheduled check keeps its time');
  assert.deepEqual([session.reading('g').busy, session.reading('g').queued], [1, 1], 'one request in service, one waiting');
  assert.deepEqual(sim.kids('g').map((e) => e.id), ['e2'], 'the new call is seen at once');
  stepUntil(session, () => sim.tot.ok + sim.tot.fail === 2);
  const [first, second] = sim.done.map((d) => d.t);
  assert.ok(first >= due, 'the first check ends at its original time');
  assert.ok(second - first < 0.3, `the queued request is checked with the new 0 ms delay, ${second - first} s later`);
  assert.deepEqual([sim.tot.ok, sim.R('b').nIn], [2, 2], 'both requests reach the backend over the new call');
});

ok('editInputs returns what the change returns', () => {
  const session = createEditorSession(queue(), makeSim);
  assert.equal(session.editInputs((g) => g.nodes.length), 3);
});

ok('a new diagram gets a new run built by makeSim; the old run is left as it was', () => {
  const session = createEditorSession(queue(), makeSim), old = session.sim;
  session.setRunning(true);
  stepUntil(session, () => old.t > 1);
  const t = old.t, next = queue();
  session.replaceGraph(next);
  assert.equal(session.graph, next);
  assert.notEqual(session.sim, old);
  assert.equal(session.sim, made[made.length - 1]);
  assert.equal(session.sim.g, next, 'the new run reads the new diagram');
  assert.equal(session.sim.t, 0);
  assert.equal(old.t, t);
  assert.equal(session.running, false, 'a replaced diagram is paused');
});

ok('the run state is the session’s own; pausing keeps the run', () => {
  const session = createEditorSession(queue(), makeSim), sim = session.sim;
  assert.equal(session.running, false);
  session.setRunning(true);
  assert.equal(session.running, true);
  session.setRunning(false);
  assert.equal(session.running, false);
  assert.equal(session.sim, sim);
});

ok('restart builds a new run of the same diagram', () => {
  const graph = queue(), session = createEditorSession(graph, makeSim), old = session.sim;
  stepUntil(session, () => old.t > 1);
  session.restart();
  assert.notEqual(session.sim, old);
  assert.equal(session.sim.g, graph);
  assert.equal(session.sim.t, 0);
});

ok('a reading is a copy of plain values: no queue or list of the run reaches the caller', () => {
  const session = createEditorSession(queue(), makeSim), sim = session.sim;
  stepUntil(session, () => session.reading('g').queued === 1);
  for (const id of ['c', 'g', 'b']) {
    const r = session.reading(id);
    for (const [k, v] of Object.entries(r)) assert.ok(v === null || typeof v !== 'object', `${id}.${k} is a plain value`);
  }
  const r = session.reading('g');
  r.queued = 99; r.busy = 0;
  assert.deepEqual([sim.R('g').queue.length, sim.R('g').busy], [1, 1], 'changing a reading does not change the run');
});

ok('each family reads what its views show', () => {
  const g = queue();
  g.nodes.push(
    { id: 'l', type: 'llm', name: 'LLM', x: 760, y: 40, p: {} },
    { id: 'a', type: 'api', name: 'API', x: 760, y: 200, p: {} },
    { id: 'w', type: 'gateway', name: 'GW', x: 40, y: 200, p: {} },
    { id: 'r', type: 'router', name: 'Router', x: 280, y: 200, p: {} },
  );
  const session = createEditorSession(g, makeSim);
  const keys = (id) => Object.keys(session.reading(id)).sort();
  const common = ['asleep', 'bloat', 'bust', 'cost', 'down', 'loadingUntil', 'rateErr', 'rateIn', 'received', 'slow', 'spikeUntil', 'waking'];
  assert.deepEqual(keys('c'), common);
  assert.deepEqual(keys('g'), [...common, 'busy', 'queued'].sort());
  assert.deepEqual(keys('l'), [...common, 'active', 'bat', 'batchQueued', 'cacheUsed', 'eKv', 'ePre', 'eSlot', 'kvUsed', 'pre', 'queued', 'sCached', 'sPrompt', 'tokRate'].sort());
  assert.deepEqual(keys('a'), [...common, 'busy', 'sCached', 'sPrompt', 'tokRate'].sort());
  assert.deepEqual(keys('w'), [...common, 'inflight', 'rateRetry'].sort());
  assert.deepEqual(keys('r'), [...common, 'rateEsc'].sort());
});

ok('a call reads its rate and error rate as plain numbers', () => {
  const session = createEditorSession(queue(), makeSim), sim = session.sim;
  stepUntil(session, () => sim.t > 1.5);
  assert.deepEqual(session.edgeReading('e1'), { rate: sim.E('e1').rate, errRate: sim.E('e1').errRate });
  assert.ok(session.edgeReading('e1').rate > 0);
});

ok('the A/B baseline copies the summary and the event script; edits keep it, a new diagram drops it', () => {
  const session = createEditorSession(queue(), makeSim), sim = session.sim;
  assert.equal(session.baseline, null);
  stepUntil(session, () => sim.t > 3);
  sim.kill('b');
  session.saveBaseline();
  const base = session.baseline;
  assert.deepEqual(base.s, sim.summary(75, true));
  assert.deepEqual(base.script, sim.script);
  assert.notEqual(base.script, sim.script, 'the script is copied');
  assert.notEqual(base.script[0], sim.script[0], 'and so is each event');
  session.editInputs((g) => { g.nodes[1].p.ms = 10; });
  assert.equal(session.baseline, base);
  session.restart();
  assert.equal(session.baseline, base, 'Reset keeps the baseline');
  session.dropBaseline();
  assert.equal(session.baseline, null);
  session.saveBaseline();
  session.replaceGraph(queue());
  assert.equal(session.baseline, null);
});

ok('a fast-forward job runs a new run of the diagram and has one owner at a time', () => {
  // The next chunks wait in a queue the test runs; each chunk takes two simulated seconds.
  const graph = queue(), queued = [];
  let clock = 0;
  const session = createEditorSession(graph, makeSim, { schedule: (f) => queued.push(f), now: () => ++clock, budget: 3 }), live = session.sim;
  session.setRunning(true);
  const plan = [{ t: 1, m: 'kill', id: 'b' }];
  session.startReplay(600, plan);
  const first = session.sim;
  assert.equal(session.running, false, 'the live run pauses');
  assert.notEqual(first, live);
  assert.equal(first.g, graph);
  assert.deepEqual(first.plan, plan.filter((a) => a.t > first.t));
  assert.notEqual(first.plan, plan, 'the plan is copied');
  assert.deepEqual(plan, [{ t: 1, m: 'kill', id: 'b' }], 'and the original stays whole');
  assert.deepEqual(session.fast, { busy: true, target: 600, stopped: false });
  session.startReplay(60);
  assert.notEqual(session.sim, first, 'a later job takes over');
  const firstT = first.t;
  queued.shift()();
  assert.equal(first.t, firstT, 'the earlier job does not step again');
  while (queued.length) queued.shift()();
  assert.deepEqual(session.fast, { busy: false, target: 60, stopped: false }, 'a finished job keeps its target for the progress line');
  session.setRunning(true);
  assert.deepEqual(session.fast, { busy: false, target: 0, stopped: false }, 'running clears it');
  session.startReplay(600);
  session.setRunning(false);
  assert.deepEqual(session.fast, { busy: false, target: 0, stopped: false }, 'pausing cancels a busy job');
  session.startReplay(600);
  session.replaceGraph(queue());
  assert.deepEqual(session.fast, { busy: false, target: 0, stopped: false }, 'a new diagram cancels it');
});

ok('the page has one entry, which composes the session, its views and the draft store of its edition', () => {
  const { bundle } = require('../build.js');
  const page = bundle('ui/ui.js', path.join(__dirname, '..'));
  for (const key of ['ui/session.js', 'ui/graph-view.js', 'ui/inspector.js', 'ui/results.js', 'ui/storage.js', 'edition.js']) {
    assert.ok(page.includes(`${JSON.stringify(key)}: [`), `the page bundles ${key}`);
  }
});

ok('a reading counts the requests the node received since the run started', () => {
  const session = createEditorSession(queue(), makeSim);
  stepUntil(session, () => session.reading('g').queued === 1);
  assert.equal(session.reading('g').received, 2);
});

ok('baselineStale tracks diagram or fault changes after saving a baseline and clears on replay, restart, save or drop', () => {
  const queued = [];
  let clock = 0;
  const session = createEditorSession(queue(), makeSim, { schedule: (f) => queued.push(f), now: () => ++clock, budget: 3 });
  assert.equal(session.baselineStale, false);
  stepUntil(session, () => session.sim.t > 2);
  session.saveBaseline();
  assert.equal(session.baselineStale, false);
  // Layout-only edits (pure drag / rename) keep baseline fresh.
  session.editInputs((g) => { g.nodes[0].name = 'Renamed'; }, { key: 'name:c', layoutOnly: true });
  assert.equal(session.baselineStale, false, 'layoutOnly edit does not stale baseline');
  // Model edit marks baseline stale.
  session.editInputs((g) => { g.nodes[1].p.ms = 100; });
  assert.equal(session.baselineStale, true, 'model edit marks baseline stale');
  // Replay completion clears stale.
  session.startReplay(session.baseline.s.T, session.baseline.script);
  while (queued.length) queued.shift()();
  assert.equal(session.baselineStale, false, 'completed replay clears baselineStale');
  // In-place undo marks baseline stale again.
  session.undo();
  assert.equal(session.baselineStale, true, 'in-place undo marks baseline stale');
  // Restart clears stale.
  session.restart();
  assert.equal(session.baselineStale, false, 'restart clears baselineStale');
  // In-place redo marks baseline stale.
  session.redo();
  assert.equal(session.baselineStale, true, 'in-place redo marks baseline stale');
  // Re-saving clears stale.
  stepUntil(session, () => session.sim.t > 1);
  session.saveBaseline();
  assert.equal(session.baselineStale, false, 'saveBaseline clears baselineStale');
  // Fault marks baseline stale; drop clears it.
  session.applyFault((g, sim) => sim.kill('b'));
  assert.equal(session.baselineStale, true, 'applyFault marks baseline stale');
  session.dropBaseline();
  assert.equal(session.baselineStale, false, 'dropBaseline clears baselineStale');
});

ok('restoreBaseline restores summary, script copy and stale flag', () => {
  const session = createEditorSession(queue(), makeSim);
  stepUntil(session, () => session.sim.t > 2);
  const s = session.sim.summary(75, true);
  const script = [{ t: 1, m: 'kill', id: 'b' }];
  assert.equal(session.restoreBaseline({ s, script }), true);
  assert.deepEqual(session.baseline.s, s);
  assert.deepEqual(session.baseline.script, script);
  assert.notEqual(session.baseline.script, script);
  assert.equal(session.baselineStale, true, 'defaults to stale=true');
  assert.equal(session.restoreBaseline({ s }, false), true);
  assert.deepEqual(session.baseline.script, []);
  assert.equal(session.baselineStale, false, 'honors stale=false');
});

console.log(`\n${n} editor session checks passed`);
