'use strict';
// The live editor session: the diagram being edited, its run, whether the run plays, the A/B baseline and the
// fast-forward job. An input edit keeps the run with its clock, timers and queues, and later work reads the new
// inputs. A new diagram gets a new run built by makeSim(graph). The session has no page: views draw from its state
// and change it through its commands. Frame timing and the step limit of sim.advance stay with the page.
const { STEP, callOrder } = require('../sim.js');
const { kvUsed } = require('../nodes/llm/serve.js');
const { snapshot, restore, createHistory } = require('./history.js');

// What the views read about a node: plain values copied from the run, so no queue or list of the run leaves the
// session. Every family shares the first set; each family adds what its card and inspector show.
const shared = (r) => ({
  down: r.down, slow: r.slow, asleep: r.asleep, waking: r.waking, loadingUntil: r.loadingUntil,
  spikeUntil: r.spikeUntil, bust: r.bust, bloat: r.bloat, rateIn: r.rateIn, rateErr: r.rateErr, cost: r.cost, received: r.nIn,
});
const hits = (r) => ({ sHit: r.sHit, sLook: r.sLook });
const prompts = (r) => ({ tokRate: r.tokRate, sPrompt: r.sPrompt, sCached: r.sCached });
const FAMILY = {
  source: () => ({}),
  gateway: (r) => ({ rateRetry: r.rateRetry, inflight: r.inflight }),
  router: (r) => ({ rateEsc: r.rateEsc }),
  agent: (r) => ({ inflight: r.inflight }),
  classifier: hits,
  cache: hits,
  service: (r) => ({ busy: r.busy, queued: r.queue.length }),
  api: (r) => ({ busy: r.busy, ...prompts(r) }),
  llm(r, n) {
    let pre = 0, bat = 0;
    for (const j of r.active) { if (j.pre > 0) pre++; else if (j.b) bat++; }
    const cap = n && n.p ? n.p.cacheK * 1000 : 0;
    return { active: r.active.length, pre, bat, queued: r.queue.length, batchQueued: r.bq.length,
      eSlot: r.eSlot, ePre: r.ePre, eKv: r.eKv, cacheUsed: r.cacheUsed, kvUsed: kvUsed(r, cap), ...prompts(r) };
  },
};

// options: schedule(f) runs the next chunk of a fast-forward later; now() reads a clock in ms; budget: ms of stepping per
// chunk; notify(kind) tells the page that the job reported 'progress', finished ('done') or was cancelled ('cancel').
// Each change to the diagram is a step of its undo history; see ui/history.js.
function createEditorSession(graph, makeSim, options = {}) {
  const {
    schedule = (f) => setTimeout(f, 0), now = () => performance.now(), budget = 28, notify = () => {},
  } = options;
  // stale: why the baseline no longer matches the open run, null when it does: 'edit' for a change to the diagram,
  // 'fault' for a fault injected into the run after it started. faults: the faults injected into the session's run,
  // as its script recorded them; a repeat of the baseline replays them on top of the baseline's events.
  let sim = makeSim(graph), running = false, baseline = null, stale = null, faults = [];
  // The live clock keeps advancing through edits. Measurements from more than one
  // diagram cannot be saved as if a single snapshot had produced them.
  let runEdited = false;
  const markStale = (why) => {
    if (why === 'edit' && sim.t > 0) runEdited = true;
    if (baseline && stale !== 'edit') stale = why;
  };
  // A fast-forward job: a new run of the diagram of its own, stepped in chunks. Its token names the one job that may
  // go on; the run it replaces stays the session's until the job finishes. finished: the duration of the last job
  // that finished, for the progress line. stopped: an input edit or closing the page cancelled the job.
  let job = null, token = 0, finished = 0, stopped = false;
  const steps = createHistory();
  let lastStep = null;
  const shown = () => (job ? job.sim : sim);
  const end = () => { token++; job = null; finished = 0; stopped = false; };
  // Cancels a busy job before anything changes: the run it would have replaced is shown again.
  function cancelReplay() {
    if (!job) return false;
    end(); stopped = true;
    notify('cancel');
    return true;
  }
  // A new diagram: a new run, paused, without the old baseline or job.
  function install(next) {
    graph = next;
    end();
    baseline = null; stale = null; running = false; faults = []; runEdited = false;
    sim = makeSim(graph);
  }
  // Puts the diagram of a step back: in place for an input edit, so the run goes on; as a new diagram for a replacement.
  // side: 'before' or 'after'. A replacement given origins also returns what the page said about that side's diagram.
  function apply(step, side) {
    const state = step[side];
    if (step.replace) {
      install(restore({}, state));
      return step.origins ? { replaced: true, origin: step.origins[side] } : { replaced: true };
    }
    cancelReplay();
    restore(graph, state);
    sim.touch();
    if (!step.layoutOnly) markStale('edit');
    return { replaced: false };
  }
  return {
    get graph() { return graph; },
    // The run the views show: the busy job's run, which only its own chunks step, or the session's run.
    get sim() { return shown(); },
    get running() { return running; },
    get baseline() { return baseline; },
    get runEdited() { return runEdited; },
    get baselineStale() { return stale != null; },
    get staleReason() { return stale; },
    get fast() { return { busy: !!job, target: job ? job.target : finished, stopped }; },
    // A change to the open diagram: a field, a name, a node, a call, a position or a fault. A busy job is cancelled
    // first; the change then reaches the session's run, which goes on and sees the calls as they are now. A change to
    // the diagram is an undo step. key: changes with the same key in a row are one step until sealEdit(), as typing in
    // one field. before: the state the step starts from when the change began earlier, as a drag that already moved.
    editInputs(change, { key = null, before = snapshot(graph), layoutOnly = false } = {}) {
      cancelReplay();
      const out = change(graph, sim);
      sim.touch();
      const step = steps.record(before, snapshot(graph), { key, layoutOnly });
      if (step && !layoutOnly) markStale('edit');
      lastStep = step || lastStep;
      return out;
    },
    // Whether the open diagram calls its nodes in another order than the state before: a moved card can reorder a
    // cascade or a failover.
    reorders(before) {
      const order = (g) => JSON.stringify([...callOrder(g).kids].map(([from, list]) => [from, list.map((e) => e.id)]));
      return order(before) !== order(graph);
    },
    // A card moved since before, one undo step. A move that reorders calls is a model edit: it makes the baseline stale
    // and lowers validated evidence, as an edit in the inspector does. → { reordered, lowered }
    dragged(before) {
      const reordered = this.reorders(before);
      let lowered = false;
      this.editInputs((G) => {
        if (reordered && G.basis === 'validated') { G.basis = 'assumed'; delete G.basisNote; lowered = true; }
      }, { before, layoutOnly: !reordered });
      return { reordered, lowered };
    },
    // A fault injected into the live run: not undoable in graph history, so it downgrades validated evidence across the
    // open diagram and all snapshots reachable within the current run before an earlier edit's undo can restore it.
    // A fault at 0 s starts with the run, as a scripted event does, so it leaves the baseline comparable.
    applyFault(change) {
      cancelReplay();
      const n = sim.script.length, out = change(graph, sim);
      sim.touch();
      // Before saving, sim.script already holds these events. Only additional faults
      // injected after a save need a separate record for a same-duration comparison.
      if (baseline) faults.push(...sim.script.slice(n).map((a) => ({ ...a })));
      if (sim.t > 0) markStale('fault');
      let lowered = false;
      for (const s of [graph, ...steps.currentRunStates()]) {
        if (s.basis === 'validated') { s.basis = 'assumed'; delete s.basisNote; lowered = true; }
      }
      return { out, lowered };
    },
    // The editable state now, for a change that ends later.
    snapshot: () => snapshot(graph),
    sealEdit() { steps.seal(); },
    // The step the latest change recorded or joined, for an offer to undo it.
    get lastStep() { return lastStep; },
    get canUndo() { return steps.canUndo; },
    get canRedo() { return steps.canRedo; },
    // {replaced, origin}: whether a new run was made and, for a replacement given origins, the page's note on the
    // diagram now open; null when there is nothing to undo or redo.
    undo() { const s = steps.undo(); return s && apply(s, 'before'); },
    redo() { const s = steps.redo(); return s && apply(s, 'after'); },
    // Undoes every step down to and including step: the result of the earliest replacement undone, the one whose
    // diagram is now open, else {replaced: false}; null when step is no longer done.
    undoUntil(step) {
      if (!step || !steps.has(step)) return null;
      let out = { replaced: false };
      while (steps.has(step)) { const r = this.undo(); if (r.replaced) out = r; }
      return out;
    },
    // Names in a new language: no number depends on them, so a job goes on and no step is recorded. change(state)
    // renames one diagram in place where its names are the editor's own; it sees the open diagram and then every state
    // the history keeps, so an undo or a redo brings a diagram back in the language of the page.
    relabel(change) { change(graph); for (const state of steps.states()) change(state); },
    cancelReplay,
    // Import, a template or a case: a new run, paused, without the old baseline or job. One undo step, returned.
    // origins: {before, after}, what the page says about the diagram on each side, returned by the undo and the redo.
    replaceGraph(next, origins, { recordHistory = true, clearHistory = false } = {}) {
      const before = snapshot(graph);
      install(next);
      if (clearHistory) { steps.clear(); lastStep = null; return null; }
      if (!recordHistory) return null;
      lastStep = steps.record(before, snapshot(graph), { replace: true });
      if (origins) lastStep.origins = origins;
      return lastStep;
    },
    // Reset: a new run of the same diagram. The baseline stays.
    restart() { end(); sim = makeSim(graph); stale = null; faults = []; runEdited = false; },
    // Playing or pausing ends a busy job and clears the finished one.
    setRunning(value) { end(); running = !!value; },
    reading(id) {
      const n = graph.nodes.find((x) => x.id === id); if (!n) return null;
      const run = shown(), r = run.R(id), family = FAMILY[run.kind(n.type)] || FAMILY.service;
      return { ...shared(r), ...family(r, n) };
    },
    edgeReading(id) { const e = shown().E(id); return { rate: e.rate, errRate: e.errRate }; },
    // The observed run, its events and the evidence level of the diagram become the baseline. A busy job is partial:
    // it is refused.
    saveBaseline() {
      if (job || runEdited) return false;
      baseline = { s: sim.summary(graph.cfg.thr, true), script: sim.script.map((a) => ({ ...a })), basis: graph.basis || 'assumed', graph: snapshot(graph) };
      stale = null; faults = [];
      return true;
    },
    restoreBaseline(saved, isStale = true) {
      if (!saved || !saved.s) return false;
      baseline = {
        s: { ...saved.s }, script: Array.isArray(saved.script) ? saved.script.map((a) => ({ ...a })) : [],
        basis: typeof saved.basis === 'string' ? saved.basis : 'assumed', useGraphPlan: !!isStale,
        graph: saved.graph ? snapshot(saved.graph) : null,
      };
      stale = isStale ? 'edit' : null;
      return true;
    },
    dropBaseline() { baseline = null; stale = null; },
    // A new run of the diagram for T seconds with its own copy of the events to replay, when given. The live run
    // pauses; a job started earlier stops. The first chunk runs now, each next one when schedule calls it; only the
    // job that still owns the session steps, reports and, once it reaches T, becomes the session's run.
    // extra: more events, merged into the plan by time.
    startReplay(T, script, extra = []) {
      end(); running = false;
      const mine = token, run = makeSim(graph);
      if (script) run.plan = script.map((a) => ({ ...a }));
      if (extra.length) run.plan = run.plan.concat(extra.map((a) => ({ ...a }))).sort((a, b) => a.t - b.t);
      job = { sim: run, target: T };
      const chunk = () => {
        if (token !== mine) return;
        const t0 = now();
        while (run.t < T - 1e-6 && now() - t0 < budget) for (let i = 0; i < 100 && run.t < T - 1e-6; i++) run.step(STEP);
        if (run.t < T - 1e-6) { notify('progress'); schedule(chunk); return; }
        sim = run; job = null; finished = T; stale = null; runEdited = false;
        notify('done');
      };
      chunk();
    },
    // Run for the same duration: the baseline's events, or the diagram's own for a baseline restored from another
    // variant, and the faults injected into the open run. A fault injected at or after the baseline's end, as while
    // paused after it, moves to 0 s so it acts over the whole repeat.
    rerun() {
      const T = baseline.s.T;
      this.startReplay(T, baseline.useGraphPlan ? null : baseline.script, faults.map((a) => ({ ...a, t: a.t >= T ? 0 : a.t })));
    },
  };
}

module.exports = { createEditorSession };
