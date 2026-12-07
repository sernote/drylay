'use strict';
// An LLM node: maxSeqs requests in one batch, prefill shared by those that need it, decode per request slowed by each
// neighbor, a prefix cache, a share of slots for batch work, and a model that loads for warmup seconds after a
// restore or a wake. A rented node is billed while awake and sleeps after sleepAfter idle seconds, dropping its
// cache; an owned node is billed all the time. The serving itself is in llm/serve.js, the cache in llm/cache.js.
//
// What the node gives the run: its busy slot and prefill shares at the end of each second, before they are cleared,
// for the peak load of the pool; its routing view; and its contribution to the reports in the old units. A replica's
// busy slot-seconds are slotT × maxSeqs.
const field = require('./field.js');
const serve = require('./llm/serve.js');
const { bindOf } = require('../core/bind.js');
const { purge } = require('../core/queue.js');

function wake(ctx, node, state) {
  if (!state.asleep) return;
  state.asleep = false; state.waking = true; state.idleFor = 0; state.loadingUntil = ctx.now() + Math.max(0, node.p.warmup);
}

function onRequest(ctx, node, state, req, finish) {
  if (state.asleep) wake(ctx, node, state);
  serve.enqueue(ctx, node, state, req, finish);
}

function onStep(ctx, node, state, dt) {
  const p = node.p;
  if (p.billing === 'own' || !state.asleep) { state.cost += (p.costHour || 0) / 3600 * dt; state.paidT += dt; }
  if (state.down || state.asleep) return;
  if (state.queue.length) purge(state, 'queue');   // abandoned requests hold no place in the queue; second() cleans the batch queue
  if (state.loadingUntil > ctx.now()) { state.pausedT += dt; return; }   // the step is skipped and started answers wait: for TPOT this is time between tokens
  state.waking = false;
  serve.step(ctx, node, state, dt);
  if (state.active.length || state.queue.length || state.bq.length) state.idleFor = 0;
  else {
    state.idleFor += dt;
    if (p.sleepAfter > 0 && state.idleFor >= p.sleepAfter) { state.asleep = true; state.cache.clear(); state.cacheUsed = 0; state.kvPinned = 0; if (state.pin) state.pin.clear(); }
  }
}

// The second's busy slot-seconds, prefill and reserved KV of the node and their capacities, taken before the
// counters clear. A node without a KV pool reports a zero capacity and stays out of the pool's KV share.
function onSecond(ctx, node, state) {
  state.eSlot = state.eSlot * 0.8 + state.dSlot * 0.2; state.ePre = state.ePre * 0.8 + state.dPre * 0.2;
  state.eKv = state.eKv * 0.8 + state.dKv * 0.2;
  const kvCap = node.p.cacheK * 1000;
  const share = { busy: state.dSlot * node.p.maxSeqs, slots: node.p.maxSeqs, prefill: state.dPre * node.p.prefillTps, prefillCap: node.p.prefillTps, kv: state.dKv * kvCap, kvCap };
  state.dSlot = state.dPre = state.dKv = 0;
  if (state.bq.length) purge(state, 'bq');
  return share;
}

// The model loads again after a restore.
function onRestore(ctx, node, state) {
  if (node.p.warmup > 0) state.loadingUntil = ctx.now() + node.p.warmup;
}

function onKill(ctx, node, state) {
  state.kvPinned = 0; if (state.pin) state.pin.clear();
}

// What a router weighs: a spill counts active, queued and in-transit requests without the batch queue plus KV pressure;
// the autoscaler's demand adds the batch queue up to the node's capacity and wakes replicas under KV pressure.
function routeInfo(ctx, node, state) {
  const capacity = node.p.maxSeqs, busy = state.active.length + state.queue.length + state.hop;
  const kvCap = node.p.cacheK * 1000, kvLoad = kvCap > 0 ? Math.min(1, (state.kvPinned || 0) / kvCap) : 0;
  const kvDemand = kvCap > 0 ? Math.ceil(kvLoad * capacity) : 0;
  return {
    capacity, load: Math.max(busy / Math.max(1, capacity), kvLoad), busy,
    saturated: state.active.length + state.hop >= capacity || (kvCap > 0 && kvLoad >= 0.95),
    demand: Math.max(busy + Math.min(state.bq.length, capacity), kvDemand), sleeps: node.p.sleepAfter > 0,
  };
}

// The node's load over the run: the largest of its busy slot share, prefill share and reserved KV share of the paid
// time. Without a KV pool (cacheK = 0) the KV share is not measured and stays null. Requests larger than the whole KV
// pool (kv_oom) never load the node, so an idle node rejecting more than 0.5 % of them is held back by KV memory, not
// by slots; a node already saturated at 95 % keeps the resource that saturated it.
function load(node, state) {
  if (!(state.paidT > 0)) return null;
  const slot = state.slotT / state.paidT, pre = state.preT / state.paidT;
  const kv = node.p.cacheK > 0 ? state.kvT / state.paidT : null, v = Math.max(slot, pre, kv || 0), oom = state.nKvOom || 0;
  const unfit = oom > 0 && (state.nCalls === 0 || oom > 0.005 * (state.nCalls + oom)) && v < 0.95;
  return { v, slot, pre, kv, by: unfit ? 'kv' : bindOf(slot, pre, kv, (node.p.maxBatchedTokens || 0) > 0) };
}

// The node's share of the run's reports: tokens, the pool's paid time, busy slot-seconds, prefill and money.
function report(ctx, node, state) {
  const p = node.p, own = p.billing === 'own', kvCap = p.cacheK * 1000;
  return {
    tokens: { tIn: state.tIn, tCached: state.tCached, tOut: state.tOut, rate: state.tokRate, prompt: state.sPrompt, cached: state.sCached },
    pool: {
      cost: state.cost, paid: state.paidT, busy: state.slotT * p.maxSeqs, slots: state.paidT * p.maxSeqs, prefill: state.preT * p.prefillTps, prefillCap: state.paidT * p.prefillTps,
      kv: state.kvT * kvCap, kvCap: state.paidT * kvCap, chunked: (p.maxBatchedTokens || 0) > 0,
      calls: state.nCalls, tIn: state.tIn, tCached: state.tCached, tOut: state.tOut, shed: state.nShed, kvOom: state.nKvOom || 0, own,
    },
    load: load(node, state), awake: own ? null : state.paidT,
  };
}

module.exports = {
  id: 'llm',
  family: Object.freeze({ id: 'llm', behavior: () => ({ onRequest, onStep, onSecond, onRestore, onKill, wake, routeInfo, report, billsOwnHours: true }) }),
  label: ['LLM node', 'LLM-нода'],
  group: ['Models', 'Модели'],
  icon: 'M5 5h8v8H5zM7 2v3M11 2v3M7 13v3M11 13v3M2 7h3M2 11h3M13 7h3M13 11h3',
  terminal: true,
  actions: ['slow', 'flush'],
  fields: [
    field('maxSeqs', ['Concurrent requests', 'Одновременных запросов'], 32, { min: 1, max: 1024, rebuild: true }),
    field('queueMax', ['Queue capacity, requests', 'Очередь, запросов'], 64, { min: 0, advanced: true }),
    field('prefillTps', ['Prefill throughput, tokens/s', 'Prefill, токенов в секунду'], 12000, { min: 1, calibration: true }),
    field('decodeTps', ['Decode throughput per request, tokens/s', 'Decode на запрос, ток/с'], 60, { min: 0.1, calibration: true }),
    field('batchPenalty', ['Decode slowdown per additional request in batch, %', 'Просадка decode на соседа в батче, %'], 2, { min: 0, max: 1000, calibration: true, advanced: true }),
    field('maxBatchedTokens', ['Token budget per step (0 to disable)', 'Бюджет токенов на шаг (0 — выкл.)'], 2048, { min: 0, max: 65536, advanced: true }),
    field('cacheK', ['KV cache, thousands of tokens', 'KV-кэш, тыс. токенов'], 400, { min: 0 }),
    field('warmup', ['Model load time, s', 'Загрузка модели, с'], 30, { min: 0, advanced: true }),
    field('costHour', ['Hourly cost, $', 'Цена часа, $'], 5, { g: ['Billing', 'Оплата'], min: 0 }),
    field('billing', ['Billing model', 'Как платим'], 'hour', { options: [['hour', ['Rented (billed while awake)', 'Аренда: пока нода включена']], ['own', ['Owned (billed continuously)', 'Своё железо: всегда']]] }),
    field('sleepAfter', ['Sleep after idle time, s (0 for never)', 'Засыпает после простоя, с (0 — никогда)'], 0, { min: 0, advanced: true }),
    field('batchCap', ['Batch limit, % of slots', 'Пакетным не больше, % слотов'], 50, { min: 0, max: 100, advanced: true }),
  ],
};
