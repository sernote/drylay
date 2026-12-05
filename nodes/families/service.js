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

function behavior(definition) {
  const afterService = definition.afterService;
  if (afterService !== undefined && typeof afterService !== 'function') throw new Error('afterService must be a function');
  function onRequest(ctx, node, state, req, finish) {
    const p = node.p, epoch = state.epoch;
    const start = () => {
      state.busy++;
      ctx.after(p.ms / 1000 * ctx.lognormal(0.4) * ctx.slowFactor(state), () => {
        if (state.epoch !== epoch) return finish(false, 'down');
        state.busy--; pump(node, state);
        if (afterService) {
          const error = afterService(ctx, node, state, req);
          if (error !== undefined) return finish(false, error);
        }
        ctx.callChildren(node, req, finish);
      });
    };
    if (state.busy < p.conc) start();
    else if (state.queue.length < p.queueMax || purge(state, 'queue') < p.queueMax) state.queue.push({ req, start, fin: finish });
    else finish(false, 'queue_full');
  }
  return { onRequest, onStep, routeInfo, report };
}

// The time the node is accounted for, and the share of its slots that were busy over it. The core bills a service
// its hourly cost on every step, down or not, so the denominator is the whole run and paidT ends up equal to the
// run's T. resetStats() zeroes both, so the counters measure the window after the warmup, as the LLM's do.
function onStep(ctx, node, state, dt) {
  state.paidT += dt;
  if (state.busy > 0) state.slotT += Math.min(1, state.busy / Math.max(1, node.p.conc)) * dt;
}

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
  if (!(state.paidT > 0)) return null;
  const slot = state.slotT / state.paidT;
  return { load: { v: slot, slot, pre: null, by: 'slot' } };
}

module.exports = { family: Object.freeze({ id: 'service', behavior }), fields };
