'use strict';
// Explain effective inputs, including call order. A cosmetic move and a move that changes the primary
// branch of a cascade have different consequences. Never expose trace rows or paths in a report.
const { callOrder, kindOf } = require('../sim.js');
const { planOf } = require('../types.js');
const { sources, basis } = require('./review-plan.js');
const { serialCallers } = require('./review-replicas.js');

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const traceKeys = ['t', 'prompt', 'out', 'shared', 'prefix', 'session'];
function sameTrace(x, y) {
  if (x === y) return true;
  if (!x || !y || x.length !== y.length) return false;
  return x.every((row, i) => traceKeys.every((k) => row[k] === y[i][k]));
}
const fields = {
  source: ['rps', 'prompt', 'out', 'sharedPct', 'profile', 'klass'],
  llm: ['maxSeqs', 'cacheK', 'prefillTps', 'decodeTps', 'costHour', 'billing'],
  api: ['priceIn', 'priceCached', 'priceOut', 'tps', 'limit'],
  agent: ['steps', 'stepOut', 'toolTokens'],
  router: ['strategy', 'spill', 'burst', 'failover'],
  gateway: ['limit', 'retries', 'retryBudget'],
};
function assumptions(g) {
  const nodes = [];
  for (const n of g.nodes) {
    const family = kindOf(n.type),
      keys = fields[family];
    if (!Array.isArray(keys)) continue;
    const values = n.trace
      ? { rows: n.trace.length, traceRate: n.traceRate || 1 }
      : Object.fromEntries(keys.filter((k) => n.p[k] != null).map((k) => [k, n.p[k]]));
    nodes.push({ id: n.id, type: n.type, values });
  }
  const serialCalls = serialCallers(g).length > 0;
  return { basis: basis(g), nodes, events: planOf(g), ...(serialCalls ? { serialCalls } : {}) };
}

function diff(a, b) {
  const changes = [],
    newRouterSettings = [],
    traffic = new Set();
  const A = callOrder(a),
    B = callOrder(b);
  const add = (node, field, from, to) => changes.push({ node, field, from, to });
  const order = (side, id) => (side.kids.get(id) || []).map((e) => e.to);
  const client = (n) => n && kindOf(n.type) === 'source';
  const ids = (g) => sources(g).map((n) => n.id);
  if (!equal(ids(a), ids(b))) traffic.add('clients');
  for (const id of new Set([...A.byId.keys(), ...B.byId.keys()])) {
    const x = A.byId.get(id),
      y = B.byId.get(id);
    if (!x || !y || x.type !== y.type) {
      add(id, 'type', x?.type ?? null, y?.type ?? null);
      // In bounded reports, show the new nodes and connections before the added router's settings.
      if (y && kindOf(y.type) === 'router') newRouterSettings.push(y);
      if (client(x) || client(y)) traffic.add('clients');
    } else {
      for (const k of new Set([...Object.keys(x.p), ...Object.keys(y.p)])) {
        if (x.p[k] === y.p[k]) continue;
        add(id, k, x.p[k] ?? null, y.p[k] ?? null);
        if (client(x)) traffic.add('parameters');
      }
      if (!sameTrace(x.trace, y.trace)) {
        add(id, 'trace', x.trace?.length ?? null, y.trace?.length ?? null);
        traffic.add('trace');
      }
      if ((x.traceRate || 1) !== (y.traceRate || 1)) {
        add(id, 'traceRate', x.traceRate || 1, y.traceRate || 1);
        traffic.add('traceRate');
      }
    }
    const left = order(A, id),
      right = order(B, id);
    if (!equal(left, right)) add(id, 'calls', left, right);
  }
  const common = (side, other) => [...side.byId.keys()].filter((k) => other.byId.has(k));
  const before = common(A, B),
    after = common(B, A);
  if (!equal(before, after)) add(null, 'nodeOrder', before, after);
  const ea = planOf(a),
    eb = planOf(b);
  if (!equal(ea, eb)) add(null, 'events', ea, eb);
  // Cache busting changes the reuse policy, not arrival times or request sizes.
  const inputs = (events, side) => events.filter((e) => client(side.byId.get(e.id)) && !(e.m === 'flag' && e.a[0] === 'bust'));
  if (!equal(inputs(ea, A), inputs(eb, B))) traffic.add('events');
  if (a.cfg.thr !== b.cfg.thr) add(null, 'cfg.thr', a.cfg.thr, b.cfg.thr);
  for (const router of newRouterSettings)
    for (const k of fields.router) if (router.p[k] != null) add(router.id, k, null, router.p[k]);
  return { changes, trafficReasons: [...traffic] };
}
module.exports = { diff, assumptions };
