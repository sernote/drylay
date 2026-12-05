'use strict';
// A router. It picks one current exit per attempt by its strategy and, with failover, tries the next healthy exit after
// an error that a retry can fix while the client still waits; a failed attempt's generation does not count. With
// burst, an external API takes requests only when the own exits are saturated. Over a pool of LLMs that may sleep,
// an autoscaler wakes as many exits, in order, as the demand needs at 70 % of their slots. A cascade sends a share of
// the requests to the first healthy exit (the small model) and escalates a share of its answers to the last one.
// What the router knows of an exit comes from ctx.routeInfo; a wake command goes to the exit's owner via ctx.wake.
// One decision reads each exit once through info(edge) and once more after waking it; a failover attempt is a new
// decision and reads afresh. Nothing is kept between decisions. Primary / standby sends every request to the exit
// its primary field names while that exit is available, otherwise to the standby; failover gives the standby a second
// attempt after a retryable error of the primary.
const field = require('./field.js');
const { noRetry } = require('../core/limits.js');
const { hashStr } = require('../core/random.js');

const SCALE_TARGET = 0.7;                 // the autoscaler keeps at most 70 % of the slots busy

function leastLoaded(ctx, info, cands) {
  let best = null, bl = Infinity;
  for (const c of cands) { const l = info(c).load + ctx.random() * 1e-6; if (l < bl) { bl = l; best = c; } }
  return best;
}

// Early spill before saturation: the pinned LLM against the least busy ready LLM with the same number of slots. The
// neighbor is picked by whole requests, the first exit in order on a tie: no random numbers are read. The request
// leaves only if the pinned node is busier than the neighbor by more than spillGap and more than spillRatio times.
function earlySpill(info, p, e, cands) {
  const pinned = info(e); if (pinned.family !== 'llm') return e;
  let o = null, b = Infinity;
  for (const c of cands) {
    if (c === e) continue;
    const m = info(c);
    if (m.family !== 'llm' || m.capacity !== pinned.capacity || m.asleep || m.waking) continue;
    if (m.busy < b) { b = m.busy; o = c; }
  }
  if (!o) return e;
  const a = pinned.busy;
  return a - b > p.spillGap && a > p.spillRatio * b ? o : e;
}

function byStrategy(ctx, info, p, state, req, cands) {
  if (!cands.length) return null;
  if (p.strategy === 'rr') return cands[state.rr++ % cands.length];
  if (p.strategy !== 'affinity') return leastLoaded(ctx, info, cands);
  const key = req.session != null ? 's' + req.session : 'p' + req.src + ':' + req.prefix;
  let best = -1, e = null;
  for (const c of cands) { const h = hashStr(key + '|' + c.to); if (h > best) { best = h; e = c; } }
  if (p.spill && info(e).saturated) e = leastLoaded(ctx, info, cands);
  else if (p.spill && p.spillGap > 0 && p.spillRatio > 0) e = earlySpill(info, p, e, cands);
  return e;
}

// The roles of a cascade's exits now: the first healthy exit in diagram order is the small model, the last the big one.
function cascadeRoles(ctx, id) {
  const ks = ctx.children(id).filter((e) => ctx.routeInfo(e.to).available);
  return ks.length ? { small: ks[0], big: ks[ks.length - 1], healthy: ks } : null;
}

function cascade(ctx, node, state, req, finish) {
  const p = node.p, roles = cascadeRoles(ctx, node.id);
  if (!roles) return finish(false, 'no_upstream');
  const { small, big } = roles, tp0 = req.tpot;
  if (small === big || ctx.random() >= p.easyPct / 100) return ctx.callEdge(big, req, finish);
  ctx.callEdge(small, req, (ok, err) => {
    if (req.dead) return finish(ok, err);
    if (ok && ctx.random() >= p.escalatePct / 100) return finish(true);
    if (!ok && (!p.failover || (noRetry(err) && err !== 'kv_oom'))) return finish(false, err);
    if (ok) state.cEsc++;
    req.tpot = tp0;                       // the big model gives the answer: the small model's generation does not count
    ctx.callEdge(big, req, finish);
  });
}

// Primary / standby: the exits the router's primary and standby fields name by node ID, in that order. A role that
// names no exit of this router, or the exit the primary already names, has none. Diagram order plays no part.
function standbyExits(ctx, node) {
  const ks = ctx.children(node.id), primary = ks.find((e) => e.to === node.p.primary) || null;
  const standby = ks.find((e) => e.to === node.p.standby && e !== primary) || null;
  return { primary, standby };
}
// The roles for the editor and check: the configured exits and the one a new request would take now.
function standbyRoles(ctx, node) {
  if (node.p.strategy !== 'standby') return null;
  const { primary, standby } = standbyExits(ctx, node);
  const active = [primary, standby].find((e) => e && ctx.routeInfo(e.to).available) || null;
  return { primary, standby, active };
}

function onRequest(ctx, node, state, req, finish) {
  const p = node.p; const tried = new Set(), tp0 = req.tpot; let lastErr = 'no_upstream';
  if (p.strategy === 'cascade') return cascade(ctx, node, state, req, finish);
  const pick = p.strategy === 'standby' ? () => {
    // Availability alone decides: a busy or saturated primary keeps the request. A failover attempt takes the standby.
    const { primary, standby } = standbyExits(ctx, node);
    return [primary, standby].find((e) => e && !tried.has(e.id) && ctx.routeInfo(e.to).available) || null;
  } : () => {
    const seen = new Map();               // this decision's reads by exit node
    const info = (c) => { let i = seen.get(c.to); if (i === undefined) { i = ctx.routeInfo(c.to); seen.set(c.to, i); } return i; };
    const cands = ctx.children(node.id).filter((e) => !tried.has(e.id) && info(e).available);
    if (!cands.length) return null;
    const apis = p.burst ? cands.filter((c) => info(c).family === 'api') : [];
    const own = apis.length ? cands.filter((c) => info(c).family !== 'api') : cands;
    if (!own.length) return byStrategy(ctx, info, p, state, req, apis);
    const sleepy = own.some((c) => { const i = info(c); return i.family === 'llm' && (i.sleeps || i.asleep || i.waking); });
    let set = own;
    if (sleepy) {                         // the autoscaler: wake as many exits as the demand needs
      let demand = 0, cap = 0;
      for (const c of own) { const i = info(c); demand += i.demand; cap += i.capacity; }
      const want = Math.min(own.length, Math.max(1, Math.ceil(demand / (SCALE_TARGET * cap / own.length))));
      set = own.slice(0, want);
      for (const c of set) if (info(c).asleep) { ctx.wake(c.to); seen.delete(c.to); }   // the woken exit has changed
    }
    const ready = set.filter((c) => { const i = info(c); return !i.waking && !i.asleep; });
    if (ready.some((c) => !info(c).saturated)) return byStrategy(ctx, info, p, state, req, ready);
    if (apis.length) return byStrategy(ctx, info, p, state, req, apis);
    if (!sleepy) return byStrategy(ctx, info, p, state, req, ready);
    return leastLoaded(ctx, info, set);
  };
  const go = () => {
    const e = pick(); if (!e) return finish(false, lastErr);
    tried.add(e.id);
    ctx.callEdge(e, req, (ok, err) => {
      if (ok || req.dead || !p.failover || (noRetry(err) && err !== 'kv_oom')) return finish(ok, err);
      lastErr = err; req.tpot = tp0; go();   // failover: the failed attempt's generation does not count
    });
  };
  go();
}

module.exports = {
  id: 'router',
  family: Object.freeze({ id: 'router', behavior: () => ({ onRequest, cascadeRoles, standbyRoles }) }),
  label: ['Router', 'Роутер'],
  group: ['Ingress', 'Вход'],
  icon: 'M2 9h14M7 9l4-5h5M7 9l4 5h5',
  actions: [],   // a router has no work of its own to slow down
  fields: [
    field('strategy', ['Routing strategy', 'Стратегия'], 'least', { options: [['rr', ['Round robin', 'По кругу']], ['least', ['Least loaded', 'Наименее загруженный']], ['affinity', ['Prefix and session affinity', 'По префиксу и сессии']], ['cascade', ['Cascade (small model, then large model)', 'Каскад: малая модель, потом большая']], ['standby', ['Primary / standby', 'Основной и резервный']]] }),
    field('primary', ['Primary destination', 'Основной узел'], '', { ref: 'child', showIf: (p) => p.strategy === 'standby' }),
    field('standby', ['Standby destination (used while the primary is offline)', 'Резервный узел (пока основной недоступен)'], '', { ref: 'child', showIf: (p) => p.strategy === 'standby' }),
    field('easyPct', ['Requests sent to small model, %', 'Запросов на малую модель, %'], 70, { min: 0, max: 100, showIf: (p) => p.strategy === 'cascade' }),
    field('escalatePct', ['Small-model requests escalated, %', 'Из них уходит на большую, %'], 10, { min: 0, max: 100, showIf: (p) => p.strategy === 'cascade' }),
    field('spill', ['Spill over when the preferred node is busy', 'Переливать на свободный узел, если свой занят'], true, { bool: true, showIf: (p) => p.strategy === 'affinity' }),
    field('spillGap', ['Early spillover load gap, requests (0 to disable)', 'Разница нагрузки для раннего перелива, запросов (0 — выкл.)'], 0, { min: 0, showIf: (p) => p.strategy === 'affinity' && p.spill }),
    field('spillRatio', ['Early spillover load ratio (0 to disable)', 'Отношение нагрузок для раннего перелива, раз (0 — выкл.)'], 0, { min: 0, showIf: (p) => p.strategy === 'affinity' && p.spill }),
    field('burst', ['Use the external API only when local nodes are overloaded', 'Внешний API только при перегрузке своих узлов'], true, { bool: true, showIf: (p) => p.strategy !== 'cascade' && p.strategy !== 'standby' }),
    field('failover', ['Try another node on error', 'При ошибке пробовать другой узел'], true, { bool: true }),
  ],
};
