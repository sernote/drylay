#!/usr/bin/env node
'use strict';
// Undo and redo of diagram edits without a page: node test/editor-history.js
// The session records each change to the diagram as one step. Undoing an input edit restores the inputs and keeps the
// run, as the edit did; undoing a new diagram brings the previous one back with a new paused run. Steps with one key
// in a row join until the page seals them, so typing a number is one step. A fault or other run action is no step.
const assert = require('node:assert/strict');
const { Sim, STEP } = require('../sim.js');
const { defaults } = require('../types.js');
const { createEditorSession } = require('../ui/session.js');
const { createHistory, snapshot } = require('../ui/history.js');

let n = 0;
const ok = (name, f) => { f(); n++; console.log('ok  ' + name); };
const withDefaults = (g) => ({ ...g, nodes: g.nodes.map((x) => ({ ...x, p: { ...defaults(x.type), ...x.p } })) });
const diagram = () => withDefaults({
  dir: 'h', basis: 'calibrated', basisNote: 'fitted', cfg: { thr: 75 },
  nodes: [
    { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, p: { rps: 2 }, trace: [{ t: 0, prompt: 100, out: 10 }] },
    { id: 'l', type: 'llm', name: 'LLM-1', x: 280, y: 40, p: {} },
  ],
  edges: [{ id: 'e1', from: 'c', to: 'l' }],
});
const makeSim = (g) => new Sim(g, 1);
const state = (session) => JSON.stringify(snapshot(session.graph));
const step = (session, seconds) => { for (let i = 0; i < seconds / STEP; i++) session.sim.step(STEP); };

ok('an input edit is one step: undo restores the inputs and keeps the run, redo applies the edit again', () => {
  const session = createEditorSession(diagram(), makeSim);
  step(session, 1);
  const sim = session.sim, t = sim.t, before = state(session);
  session.editInputs((g) => { g.nodes[1].p.maxSeqs = 3; g.edges.push({ id: 'e2', from: 'c', to: 'l' }); });
  const after = state(session);
  assert.deepEqual([session.canUndo, session.canRedo], [true, false]);
  assert.deepEqual(session.undo(), { replaced: false });
  assert.equal(state(session), before);
  assert.equal(session.sim, sim, 'the same run');
  assert.equal(session.sim.t, t, 'the clock did not move');
  assert.deepEqual(sim.kids('c').map((e) => e.id), ['e1'], 'the run sees the restored calls at once');
  assert.deepEqual([session.canUndo, session.canRedo], [false, true]);
  assert.deepEqual(session.redo(), { replaced: false });
  assert.equal(state(session), after);
  assert.equal(session.sim, sim);
  step(session, 1);
  assert.ok(session.sim.t > t, 'the run goes on after undo and redo');
});

ok('the restored diagram is a copy: editing it again does not change the steps it came from', () => {
  const session = createEditorSession(diagram(), makeSim), first = state(session);
  session.editInputs((g) => { g.nodes[0].name = 'One'; });
  session.undo();
  session.editInputs((g) => { g.nodes[0].name = 'Two'; });
  session.undo();
  assert.equal(state(session), first);
  assert.equal(session.canRedo, true);
  session.redo();
  assert.equal(session.graph.nodes[0].name, 'Two');
});

ok('edits with one key in a row are one step until sealed; another key or a seal starts the next step', () => {
  const session = createEditorSession(diagram(), makeSim), start = state(session);
  for (const v of [1, 12, 120]) session.editInputs((g) => { g.nodes[1].p.maxSeqs = v; }, { key: 'field:l:maxSeqs' });
  const typed = state(session);
  session.editInputs((g) => { g.nodes[1].p.costHour = 9; }, { key: 'field:l:costHour' });
  session.undo();
  assert.equal(state(session), typed, 'another key is another step');
  session.undo();
  assert.equal(state(session), start, 'three keystrokes are one step');
  session.redo();
  session.editInputs((g) => { g.nodes[1].p.maxSeqs = 7; }, { key: 'field:l:maxSeqs' });
  session.sealEdit();
  session.editInputs((g) => { g.nodes[1].p.maxSeqs = 8; }, { key: 'field:l:maxSeqs' });
  session.undo();
  assert.equal(session.graph.nodes[1].p.maxSeqs, 7, 'a seal ends the step');
});

ok('typing a value back to where the step began leaves no step', () => {
  const session = createEditorSession(diagram(), makeSim), was = session.graph.nodes[1].p.maxSeqs;
  session.editInputs((g) => { g.nodes[1].p.maxSeqs = 99; }, { key: 'k' });
  session.editInputs((g) => { g.nodes[1].p.maxSeqs = was; }, { key: 'k' });
  assert.equal(session.canUndo, false);
});

ok('a fault, a no-op and a language relabel are not steps', () => {
  const session = createEditorSession(diagram(), makeSim);
  session.editInputs((g, sim) => sim.kill('l'));
  session.editInputs(() => {});
  session.relabel((g) => { g.nodes[0].name = 'Клиент'; });
  assert.equal(session.canUndo, false);
});

ok('a language relabel reaches every state the history keeps, so undo and redo bring back the renamed diagrams', () => {
  const session = createEditorSession(diagram(), makeSim);
  session.editInputs((g) => { g.nodes[1].name = 'Mine'; });
  const states = [];
  session.relabel((s) => { states.push(s); for (const x of s.nodes) if (x.name === 'Client') x.name = 'Клиент'; });
  assert.equal(states[0], session.graph, 'the open diagram first');
  assert.equal(states.length, 3, 'then the state before and after the one step');
  const names = () => session.graph.nodes.map((x) => x.name);
  assert.deepEqual(names(), ['Клиент', 'Mine']);
  session.undo();
  assert.deepEqual(names(), ['Клиент', 'LLM-1']);
  session.redo();
  assert.deepEqual(names(), ['Клиент', 'Mine']);
  assert.deepEqual([session.canUndo, session.canRedo], [true, false], 'the relabel was no step');
});

ok('a drag is one step from the position before it began', () => {
  const session = createEditorSession(diagram(), makeSim), start = state(session);
  const before = session.snapshot();
  for (const x of [50, 60, 70]) session.graph.nodes[0].x = x;
  session.editInputs(() => {}, { before });
  assert.equal(session.canUndo, true);
  session.undo();
  assert.equal(state(session), start);
});

ok('a new diagram is one step: undo brings the previous diagram back with a new paused run and no baseline', () => {
  const session = createEditorSession(diagram(), makeSim), first = state(session);
  session.editInputs((g) => { g.nodes[0].name = 'Edited'; });
  const edited = state(session);
  const next = diagram(); next.nodes = next.nodes.slice(0, 1); next.edges = [];
  session.replaceGraph(next);
  session.setRunning(true); step(session, 1); session.saveBaseline();
  const run = session.sim;
  assert.deepEqual(session.undo(), { replaced: true });
  assert.equal(state(session), edited);
  assert.notEqual(session.sim, run, 'a new run');
  assert.deepEqual([session.sim.t, session.running, session.baseline], [0, false, null]);
  session.undo();
  assert.equal(state(session), first, 'and the edit before it');
  session.redo();
  assert.deepEqual(session.redo(), { replaced: true });
  assert.equal(session.graph.nodes.length, 1);
});

ok('undoUntil undoes every step down to and including the given one, so a toast can take back its replacement', () => {
  const session = createEditorSession(diagram(), makeSim), first = state(session);
  const replaced = session.replaceGraph(withDefaults({ dir: 'h', cfg: { thr: 75 }, nodes: [], edges: [] }));
  session.editInputs((g) => { g.nodes.push({ id: 'x', type: 'service', name: 'S', x: 0, y: 0, p: defaults('service') }); });
  assert.deepEqual(session.undoUntil(replaced), { replaced: true });
  assert.equal(state(session), first);
  assert.equal(session.undoUntil(replaced), null, 'already undone');
  session.redo(); session.redo();
  assert.equal(session.graph.nodes.length, 1);
});

ok('a new diagram keeps what the page says about the diagram on each side, and undo, redo and undoUntil return it', () => {
  const session = createEditorSession(diagram(), makeSim);
  const empty = () => withDefaults({ dir: 'h', cfg: { thr: 75 }, nodes: [], edges: [] });
  const first = session.replaceGraph(empty(), { before: 'case B', after: null });
  session.editInputs((g) => { g.cfg.thr = 90; });
  session.replaceGraph(diagram(), { before: null, after: 'import' });
  assert.deepEqual(session.undo(), { replaced: true, origin: null });
  assert.deepEqual(session.undo(), { replaced: false });
  assert.deepEqual(session.undo(), { replaced: true, origin: 'case B' });
  assert.deepEqual(session.redo(), { replaced: true, origin: null });
  session.redo();
  assert.deepEqual(session.redo(), { replaced: true, origin: 'import' });
  assert.deepEqual(session.undoUntil(first), { replaced: true, origin: 'case B' }, 'the earliest replacement undone decides');
});

ok('a new step after undo drops the steps that could be redone', () => {
  const session = createEditorSession(diagram(), makeSim);
  session.editInputs((g) => { g.nodes[0].name = 'A'; });
  session.undo();
  session.editInputs((g) => { g.nodes[0].name = 'B'; });
  assert.equal(session.canRedo, false);
  assert.equal(session.redo(), null);
});

ok('the history keeps the last 100 steps', () => {
  const h = createHistory(100), s = (i) => ({ i });
  for (let i = 0; i < 150; i++) h.record(s(i), s(i + 1));
  let count = 0; while (h.undo()) count++;
  assert.equal(count, 100);
});

ok('a snapshot shares the trace rows and copies everything the editor changes', () => {
  const g = diagram(), s = snapshot(g);
  assert.equal(s.nodes[0].trace, g.nodes[0].trace, 'rows are shared');
  assert.notEqual(s.nodes[0], g.nodes[0]);
  assert.notEqual(s.nodes[0].p, g.nodes[0].p);
  assert.notEqual(s.edges[0], g.edges[0]);
  assert.notEqual(s.cfg, g.cfg);
  g.nodes[0]._c = 'cached view state';
  assert.equal('_c' in snapshot(g).nodes[0], false, 'view caches are not state');
});

const { shortcutOf, shortcutRows } = require('../ui/shortcuts.js');
const press = (key, code, mods = {}) => ({ key, code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
ok('the keys of undo and redo, on any layout: Ctrl or Cmd with Z, with Shift to redo, and Ctrl+Y', () => {
  assert.equal(shortcutOf(press('z', 'KeyZ', { ctrlKey: true })), 'undo');
  assert.equal(shortcutOf(press('z', 'KeyZ', { metaKey: true })), 'undo');
  assert.equal(shortcutOf(press('я', 'KeyZ', { ctrlKey: true })), 'undo', 'the Russian layout');
  assert.equal(shortcutOf(press('Z', 'KeyZ', { ctrlKey: true, shiftKey: true })), 'redo');
  assert.equal(shortcutOf(press('Я', 'KeyZ', { metaKey: true, shiftKey: true })), 'redo');
  assert.equal(shortcutOf(press('y', 'KeyY', { ctrlKey: true })), 'redo');
  assert.equal(shortcutOf(press('н', 'KeyY', { ctrlKey: true })), 'redo');
  assert.equal(shortcutOf(press('y', 'KeyY', { metaKey: true })), null, 'Cmd+Y stays the browser history');
  assert.equal(shortcutOf(press('z', 'KeyZ', { ctrlKey: true, altKey: true })), null);
  assert.equal(shortcutOf(press('z', 'KeyZ')), null);
});
ok('the other keys keep their meaning', () => {
  assert.equal(shortcutOf(press('d', 'KeyD', { ctrlKey: true })), 'duplicate');
  assert.equal(shortcutOf(press('в', 'KeyD', { metaKey: true })), 'duplicate');
  assert.equal(shortcutOf(press(' ', 'Space')), 'run');
  assert.equal(shortcutOf(press('Delete', 'Delete')), 'delete');
  assert.equal(shortcutOf(press('Backspace', 'Backspace')), 'delete');
  assert.equal(shortcutOf(press('Escape', 'Escape')), 'escape');
  assert.equal(shortcutOf(press('?', 'Slash', { shiftKey: true })), 'help');
  assert.equal(shortcutOf(press(',', 'Digit7', { shiftKey: true })), null);
});
ok('the list of shortcuts names the keys of the platform', () => {
  assert.deepEqual(shortcutRows(false).map((r) => r.keys), ['Space', 'Ctrl+Z', 'Ctrl+Shift+Z or Ctrl+Y', 'Delete or Backspace', 'Ctrl+D', 'Escape', '?']);
  assert.deepEqual(shortcutRows(true).map((r) => r.keys), ['Space', '⌘Z', '⇧⌘Z or Ctrl+Y', 'Delete or Backspace', '⌘D', 'Escape', '?']);
  assert.deepEqual(shortcutRows(false).map((r) => r.action), ['run', 'undo', 'redo', 'delete', 'duplicate', 'escape', 'help']);
});

console.log(`\n${n} checks passed`);
