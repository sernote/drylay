'use strict';
// The service family: a request waits for one of conc slots, takes a log-normal processing time, then calls the
// node's children in diagram order. A type may add afterService(ctx, node, state, req) → undefined | error code.
// It runs after the epoch check, once the slot is free and the next queued work has started; an error code finishes
// the request instead of calling the children. A type without it reads no extra random number.
const { purge } = require('../../core/queue.js');
const field = require('../field.js');

// The parameters every service shares; extra fields go before the hourly cost.
const fields = (conc, ms, extra = []) => [
  field('conc', ['Concurrent requests', 'Параллельных запросов'], conc, { min: 1 }),
  field('ms', ['Processing time, ms', 'Время обработки, мс'], ms, { min: 0 }),
  field('queueMax', ['Queue capacity, requests', 'Очередь, запросов'], 500, { min: 0 }),
  ...extra,
  field('costHour', ['Hourly cost, $', 'Цена часа, $'], 0, { min: 0 }),
];

function pump(node, state) {
  while (state.busy < node.p.conc && state.queue.length) {
    const j = state.queue.shift();
    if (j.req.dead) { j.fin(false, 'timeout'); continue; }
    j.start();
  }
}

// Integrates slot occupancy over the exact interval since the previous state transition or step, so requests that
// start and finish between 10 ms step boundaries (e.g. 5 ms services) are accounted accurately.
function flush(ctx, node, state) {
  const now = ctx.now();
  if (state.busyAt == null) { state.busyAt = now; return; }
  const dt = now - state.busyAt;
  if (dt > 0) {
    state.paidT += dt;
    if (state.busy > 0) state.slotT += Math.min(1, state.busy / Math.max(1, node.p.conc)) * dt;
    state.busyAt = now;
  }
}

function reapRunning(ctx, node, state) {
  const run = state.svcRun;
  if (!run || !run.length) return;
  let freed = false;
  for (let i = run.length - 1; i >= 0; i--) {
    const j = run[i];
    if (!j.done && j.epoch === state.epoch && j.req.dead) {
      run.splice(i, 1);
      j.done = true;
      flush(ctx, node, state);
      state.busy--;
      j.fin(false, 'timeout');
      freed = true;
    }
  }
  if (freed) pump(node, state);
}

function behavior(definition) {
  const afterService = definition.afterService;
  if (afterService !== undefined && typeof afterService !== 'function') throw new Error('afterService must be a function');
  function onRequest(ctx, node, state, req, finish) {
    const p = node.p, epoch = state.epoch;
    const start = () => {
      flush(ctx, node, state);
      state.busy++;
      const job = { req, fin: finish, epoch, done: false };
      if (!state.svcRun) state.svcRun = [];
      state.svcRun.push(job);
      ctx.after(p.ms / 1000 * ctx.lognormal(0.4) * ctx.slowFactor(state), () => {
        if (job.done) return;
        job.done = true;
        const run = state.svcRun;
        if (run) { const idx = run.indexOf(job); if (idx >= 0) run.splice(idx, 1); }
        if (state.epoch !== epoch) return finish(false, 'down');
        flush(ctx, node, state);
        state.busy--; pump(node, state);
        if (req.dead) return finish(false, 'timeout');
        if (afterService) {
          const error = afterService(ctx, node, state, req);
          if (error !== undefined) return finish(false, error);
        }
        ctx.callChildren(node, req, finish);
      });
    };
    if (state.busy >= p.conc) reapRunning(ctx, node, state);
    if (state.busy < p.conc) start();
    else if (state.queue.length < p.queueMax || purge(state, 'queue') < p.queueMax) state.queue.push({ req, start, fin: finish });
    else finish(false, 'queue_full');
  }
  return { onRequest, onStep, onKill, routeInfo, report };
}

// Advances paidT and slotT to the step end, and records occupancy up to the kill moment before core zeroes state.busy.
function onStep(ctx, node, state) { reapRunning(ctx, node, state); flush(ctx, node, state); }
function onKill(ctx, node, state) { flush(ctx, node, state); if (state.svcRun) state.svcRun.length = 0; }

// What a router weighs: conc slots, saturated once the busy slots and the requests in transit fill them. A service
// keeps its running work in state.busy, so the demand of the autoscaler counts the busy slots, the queue and the
// requests still in transit.
function routeInfo(ctx, node, state) {
  const capacity = node.p.conc, busy = state.busy + state.queue.length + state.hop;
  return {
    capacity, load: state.inflight / Math.max(1, capacity), busy: null, saturated: state.busy + state.hop >= capacity,
    demand: busy, sleeps: false,
  };
}

// The service's share of the run's reports: its load alone. A service is not part of the LLM pool, so it reports no
// pool, no tokens and no prices, and the pool totals of summary() stay untouched.
function report(ctx, node, state) {
  flush(ctx, node, state);
  if (!(state.paidT > 0)) return null;
  const slot = state.slotT / state.paidT;
  return { load: { v: slot, slot, pre: null, by: 'slot' } };
}

module.exports = { family: Object.freeze({ id: 'service', behavior }), fields };
