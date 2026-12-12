'use strict';
// Undo and redo for the editor: copies of the diagram's editable state and the list of steps between them. A step is
// one change the user made: an input edit restored in place, or a new diagram that replaced the old one. The session
// records the steps and applies them; this module knows no run and no page.

// The editable state of a diagram, as a copy: what an undo restores. Trace rows are shared, not copied, because the
// editor never changes them; fields starting with _ are view caches, not state.
const plain = (o) => { const c = {}; for (const k of Object.keys(o)) if (k[0] !== '_') c[k] = o[k]; return c; };
function snapshot(g) {
  const s = plain(g);
  s.cfg = { ...g.cfg };
  if (Array.isArray(g.events)) s.events = g.events.map((e) => ({ ...e }));
  s.nodes = g.nodes.map((n) => { const c = plain(n); c.p = { ...n.p }; return c; });
  s.edges = g.edges.map(plain);
  return s;
}
// Whether two states hold the same diagram. Rows of a trace compare by identity, as snapshot shares them.
function sameState(a, b) {
  const rows = [];
  const key = (s) => JSON.stringify(s, function (k, v) {
    if (k === 'trace' && Array.isArray(v)) { let i = rows.indexOf(v); if (i < 0) i = rows.push(v) - 1; return '#rows' + i; }
    return v;
  });
  return key(a) === key(b);
}
// Writes a state into the diagram object the run reads, as fresh copies, so later edits never reach a stored step.
function restore(g, state) {
  const s = snapshot(state);
  for (const k of Object.keys(g)) if (!(k in s)) delete g[k];
  Object.assign(g, s);
  return g;
}

// The steps. record(before, after, {key, replace}) adds one unless nothing changed; a step with the key of the open
// last step joins it, so typing a number is one step until seal() closes it. undo() and redo() return the step they
// moved, or null. states() lists every state the steps keep, once each. limit: the number of steps kept.
function createHistory(limit = 100) {
  let done = [], undone = [], open = null;
  return {
    record(before, after, { key = null, replace = false, layoutOnly = false } = {}) {
      const top = done[done.length - 1];
      if (key != null && open === key && top && !top.replace) {
        top.after = after; undone = [];
        top.layoutOnly &&= layoutOnly;
        if (sameState(top.before, after)) { done.pop(); open = null; }
        return top;
      }
      if (!replace && sameState(before, after)) return null;
      const step = { before, after, replace, layoutOnly };
      done.push(step); undone = []; open = key;
      if (done.length > limit) done.shift();
      return step;
    },
    seal() { open = null; },
    clear() { done = []; undone = []; open = null; },
    undo() { open = null; const s = done.pop() || null; if (s) undone.push(s); return s; },
    redo() { open = null; const s = undone.pop() || null; if (s) done.push(s); return s; },
    has: (step) => done.includes(step),
    states: () => [...new Set([...done, ...undone].flatMap((s) => [s.before, s.after]))],
    // States of the current run only: stops at any replace step because undoing/redoing across it installs a fresh run.
    currentRunStates() {
      const out = [];
      for (let i = done.length - 1; i >= 0; i--) {
        const s = done[i];
        out.push(s.after);
        if (s.replace) break;
        out.push(s.before);
      }
      for (let i = undone.length - 1; i >= 0; i--) {
        const s = undone[i];
        if (s.replace) break;
        out.push(s.before, s.after);
      }
      return [...new Set(out)];
    },
    get canUndo() { return done.length > 0; },
    get canRedo() { return undone.length > 0; },
  };
}

module.exports = { snapshot, sameState, restore, createHistory };
