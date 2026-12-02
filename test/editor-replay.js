#!/usr/bin/env node
'use strict';
// The editor's fast-forward job without a page: node test/editor-replay.js
// A job runs its own new run of the diagram in chunks. The test holds every next chunk in a queue it controls, so it
// can change the inputs between two chunks and then call the job's retained callback on purpose. Every change to the
// inputs cancels the job before it applies; only the job that still owns the session reports progress, and only a
// finished job publishes its run. A partial run is never a baseline.
const assert = require('node:assert/strict');
const { Sim, STEP } = require('../sim.js');
const { defaults, planOf } = require('../types.js');
const { createEditorSession } = require('../ui/session.js');

let count = 0;
const ok = (name, f) => { f(); count++; console.log('ok  ' + name); };

const withDefaults = (g) => ({ ...g, nodes: g.nodes.map((n) => ({ ...n, p: { ...defaults(n.type), ...n.p } })) });
// A client sends traffic to a cascade router with two LLM destinations: the upper one is the small model. The
// scenario takes the small model down at 4 s.
const diagram = () => withDefaults({
  dir: 'h', cfg: { thr: 75 },
  nodes: [
    { id: 's', type: 'source', name: 'Client', x: 40, y: 140, p: { rps: 4 } },
    { id: 'r', type: 'router', name: 'Router', x: 280, y: 140, p: { strategy: 'cascade' } },
    { id: 'a', type: 'llm', name: 'Model A', x: 520, y: 30, p: {} },
    { id: 'b', type: 'llm', name: 'Model B', x: 520, y: 250, p: {} },
  ],
  edges: [{ id: 'sr', from: 's', to: 'r' }, { id: 'ra', from: 'r', to: 'a' }, { id: 'rb', from: 'r', to: 'b' }],
  events: [{ t: 4, do: 'kill', node: 'a' }],
});
const node = (g, id) => g.nodes.find((n) => n.id === id);
// The page's rule for a new run: the scenario's own events replay themselves.
const makeSim = (g) => { const s = new Sim(g, 1); s.plan = planOf(g); return s; };

// A session whose chunks wait in a queue the test runs. The clock moves one unit per reading, so a chunk of budget 3
// takes two passes of 100 steps: two simulated seconds.
function open(graph = diagram()) {
  const queue = [], notes = [];
  let clock = 0;
  const session = createEditorSession(graph, makeSim, {
    schedule: (f) => { queue.push(f); }, now: () => ++clock, budget: 3, notify: (kind) => notes.push(kind),
  });
  return { session, queue, notes };
}
const live = (session, seconds) => { while (session.sim.t < seconds - 1e-9) session.sim.step(STEP); };
const drain = (queue) => { while (queue.length) queue.shift()(); };
// What a late callback could change: the shown run and its clock, the diagram, the baseline, the job's state and its
// progress reports. The job's own run is watched too: a late callback must not step it.
const state = ({ session, notes }, job) => ({
  t: session.sim.t, graph: JSON.stringify(session.graph), baseline: JSON.stringify(session.baseline),
  fast: { ...session.fast }, notes: notes.length, summary: JSON.stringify(session.sim.summary(75, true)), jobT: job.t,
});

// Starts a 600 s job on a session with a live run of 3 s and a baseline saved from it; runs the job's first chunk.
function busy() {
  const h = open(), { session } = h;
  live(session, 3);
  assert.equal(session.saveBaseline(), true);
  const base = session.baseline, before = session.sim;
  session.startReplay(600);
  assert.equal(h.queue.length, 1, 'the first chunk ran and the next one waits');
  const job = session.sim;
  assert.notEqual(job, before, 'the job has its own run');
  assert.ok(job.t > 0 && job.t < 600, `the job is part way: ${job.t} s`);
  assert.deepEqual(session.fast, { busy: true, target: 600, stopped: false });
  return { ...h, base, before, beforeT: before.t, job, late: h.queue.shift() };
}

// The changes the page makes through the session: each must see the job gone and the earlier run in its place.
const EDITS = {
  'a parameter in the inspector': (g) => { node(g, 'a').p.costHour = 9; },
  'a node’s name': (g) => { node(g, 'b').name = 'Large'; },
  'a new call': (g) => { g.edges.push({ id: 'sa', from: 's', to: 'a' }); },
  'a deleted node and its calls': (g) => { g.nodes = g.nodes.filter((n) => n.id !== 'b'); g.edges = g.edges.filter((e) => e.to !== 'b'); },
  'a fault button': (g, sim) => { sim.kill('b'); },
  'the target utilization': (g) => { g.cfg.thr = 50; },
};

for (const [route, change] of Object.entries(EDITS)) {
  ok(`${route}: the job is cancelled before the change, the earlier run is shown again, and a late callback changes nothing`, () => {
    const h = busy(), { session } = h;
    let seen = null;
    session.editInputs((g, sim) => { seen = { busy: session.fast.busy, shown: session.sim, sim, jobT: h.job.t }; change(g, sim); });
    assert.deepEqual(seen, { busy: false, shown: h.before, sim: h.before, jobT: h.job.t }, 'the change runs after the cancel, against the earlier run');
    assert.equal(session.sim, h.before, 'the earlier run is shown');
    assert.equal(session.sim.t, h.beforeT, 'its clock did not move');
    assert.deepEqual(session.fast, { busy: false, target: 0, stopped: true }, 'no finished target: the partial run is not a result');
    assert.equal(session.baseline, h.base, 'the complete baseline survives');
    const before = state(h, h.job);
    h.late();
    assert.deepEqual(state(h, h.job), before, 'the late callback changed nothing');
    assert.equal(h.queue.length, 0, 'and scheduled nothing');
  });
}

ok('a drag that changes the cascade order: the job is cancelled when the card first moves, before its position changes', () => {
  const h = busy(), { session } = h;
  assert.equal(h.job.cascadeRoles('r').small.to, 'a');
  assert.equal(session.cancelReplay(), true);
  assert.equal(session.sim, h.before);
  node(session.graph, 'b').y = 0;                       // the card follows the pointer
  session.editInputs(() => {});                         // the drop
  assert.equal(session.sim.cascadeRoles('r').small.to, 'b', 'the earlier run takes the new order');
  assert.equal(session.cancelReplay(), false, 'nothing left to cancel');
  assert.deepEqual(session.fast, { busy: false, target: 0, stopped: true });
  const before = state(h, h.job);
  h.late();
  assert.deepEqual(state(h, h.job), before);
});

const ENDS = {
  'Reset': (s) => { s.setRunning(false); s.restart(); },
  'Run': (s) => { s.setRunning(true); },
  'a new diagram': (s) => { s.replaceGraph(diagram()); },
};
for (const [route, end] of Object.entries(ENDS)) {
  ok(`${route} ends the job, and its late callback changes nothing`, () => {
    const h = busy(), { session } = h;
    end(session);
    assert.equal(session.fast.busy, false);
    assert.equal(session.fast.target, 0);
    assert.notEqual(session.sim, h.job, 'the partial run is not shown');
    const before = state(h, h.job);
    h.late();
    assert.deepEqual(state(h, h.job), before);
    assert.equal(h.queue.length, 0);
  });
}

ok('the next fast-forward supersedes the job; the earlier job’s late callback changes nothing, the new one finishes', () => {
  const h = busy(), { session } = h;
  session.startReplay(60);
  const second = session.sim;
  assert.notEqual(second, h.job);
  assert.equal(h.queue.length, 1, 'the new job waits for its next chunk');
  const next = h.queue.shift();
  const before = state(h, h.job);
  h.late();
  assert.deepEqual(state(h, h.job), before);
  assert.equal(h.queue.length, 0, 'the late callback scheduled nothing');
  h.queue.push(next);
  drain(h.queue);
  assert.equal(session.sim, second);
  assert.ok(Math.abs(second.t - 60) < 1e-6);
  assert.deepEqual(session.fast, { busy: false, target: 60, stopped: false });
});

ok('a partial job cannot become the baseline; the finished job publishes its run and can', () => {
  const h = busy(), { session } = h;
  assert.equal(session.saveBaseline(), false, 'refused while the job is busy');
  assert.equal(session.baseline, h.base, 'the earlier baseline stays');
  const progress = h.notes.length;
  h.queue.push(h.late);
  drain(h.queue);
  assert.ok(h.notes.length > progress);
  assert.equal(h.notes.at(-1), 'done');
  assert.equal(session.sim, h.job, 'the finished run is published');
  assert.deepEqual(session.fast, { busy: false, target: 600, stopped: false });
  assert.equal(session.running, false);
  assert.equal(session.saveBaseline(), true);
  assert.ok(Math.abs(session.baseline.s.T - 600) < 1e-6);
});

ok('only the job that owns the session reports: a cancelled job adds no progress', () => {
  const h = busy(), { session } = h;
  assert.deepEqual(h.notes, ['progress']);
  session.editInputs(() => {});
  assert.deepEqual(h.notes, ['progress', 'cancel']);
  h.late();
  assert.deepEqual(h.notes, ['progress', 'cancel']);
});

ok('a job replays its own copy of the events: the baseline keeps its script', () => {
  const h = open(), { session } = h;
  live(session, 6);
  session.saveBaseline();
  const script = session.baseline.script, kept = JSON.stringify(script);
  assert.deepEqual(script.map((a) => [a.m, a.id]), [['kill', 'a']]);
  session.startReplay(session.baseline.s.T, script);
  assert.notEqual(session.sim.plan, script);
  script.push({ t: 1, m: 'kill', id: 'b' });
  drain(h.queue);
  script.pop();
  assert.equal(JSON.stringify(script), kept, 'the replay did not consume the baseline’s events');
  assert.deepEqual(session.sim.script.map((a) => [a.m, a.id]), [['kill', 'a']], 'the event added after the start was not replayed');
});

ok('a replay to the baseline’s exact duration with its events gives the numbers of a direct run of the same inputs', () => {
  const h = open(), { session } = h;
  live(session, 2.5);
  session.editInputs((g, sim) => sim.spike('s', 10));
  live(session, 7.3);
  session.saveBaseline();
  const base = session.baseline;
  assert.deepEqual(base.script.map((a) => a.m), ['spike', 'kill']);
  session.editInputs((g) => { node(g, 'b').p.maxSeqs = 8; });
  session.startReplay(base.s.T, base.script);
  drain(h.queue);
  const ref = makeSim(session.graph);
  ref.plan = base.script.map((a) => ({ ...a }));
  while (ref.t < base.s.T - 1e-6) ref.step(STEP);
  assert.equal(session.sim.t, base.s.T, 'exactly the baseline’s duration');
  assert.equal(ref.t, base.s.T);
  assert.deepEqual(session.sim.summary(75, true), ref.summary(75, true));
  assert.deepEqual(session.sim.script, ref.script);
});

ok('a change of the language renames without cancelling: the job finishes and the baseline stays', () => {
  const h = busy(), { session } = h;
  session.relabel((g) => { node(g, 'a').name = 'Модель A'; });
  assert.deepEqual(session.fast, { busy: true, target: 600, stopped: false });
  assert.equal(session.baseline, h.base);
  h.queue.push(h.late);
  drain(h.queue);
  assert.equal(session.sim, h.job);
  assert.deepEqual(session.fast, { busy: false, target: 600, stopped: false });
  assert.equal(node(session.graph, 'a').name, 'Модель A');
});

ok('without a job, an edit keeps the live run with its queues, as before', () => {
  const h = open(), { session } = h, sim = session.sim;
  live(session, 3);
  session.editInputs((g) => { node(g, 'a').p.costHour = 1; });
  assert.equal(session.sim, sim);
  assert.deepEqual(session.fast, { busy: false, target: 0, stopped: false });
  assert.deepEqual(h.notes, []);
});

console.log(`\n${count} editor replay checks passed`);
