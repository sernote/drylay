'use strict';
// A pool override copies edges literally. Only a selecting router turns those edges into alternatives.
const { kindOf } = require('../sim.js');
const { defaults } = require('../types.js');
const { cloneGraph, MAX_GRAPH_NODES, MAX_GRAPH_EDGES } = require('./variants.js');
const { invalid } = require('./review-plan.js');

const serial = (n) => n && ['source', 'gateway', 'agent', 'service', 'cache', 'classifier'].includes(kindOf(n.type));
const selecting = (n) => n && kindOf(n.type) === 'router' && ['rr', 'least', 'affinity'].includes(n.p.strategy);
function inputs(g) {
  const models = g.nodes.filter((n) => kindOf(n.type) === 'llm');
  const ids = new Set(models.map((n) => n.id));
  const parents = new Map();
  for (const e of g.edges) {
    if (!ids.has(e.to)) continue;
    if (!parents.has(e.from)) parents.set(e.from, new Set());
    parents.get(e.from).add(e.to);
  }
  const callers = g.nodes.filter((n) => parents.has(n.id));
  return { models, parents, callers };
}

// In a capacity search, cloning the selected LLM explicitly adds one more call at each parent.
function serialCallers(g, clone) {
  const { callers, parents } = inputs(g);
  return callers.filter((n) => serial(n) && (clone ? parents.get(n.id).has(clone.id) : parents.get(n.id).size > 1));
}

function replicaOptions(g) {
  const { models, callers, parents } = inputs(g);
  const direct = models.length === 1 && parents.size === 1 && !!serial(callers[0]);
  // Never silently merge independent pools, change cascade roles or add an unreachable standby.
  const routed = parents.size > 0 && parents.size === callers.length &&
    callers.every((n) => selecting(n) && parents.get(n.id).size === models.length);
  const fits = g.nodes.length + (direct ? 2 : 1) <= MAX_GRAPH_NODES &&
    g.edges.length + (direct ? 2 : parents.size) <= MAX_GRAPH_EDGES;
  // Introducing a router on a sleeping model would also introduce an autoscaler.
  const grow = fits && (routed || (direct && !(models[0].p.sleepAfter > 0)));
  return { models, callers, direct, grow, shrink: routed && models.length > 1 };
}

function affinity(g, first) {
  // Ignore agents and clients on unrelated branches.
  const upstream = new Set([first.id]);
  const incoming = new Map();
  for (const e of g.edges) {
    if (!incoming.has(e.to)) incoming.set(e.to, []);
    incoming.get(e.to).push(e.from);
  }
  for (const id of upstream) for (const parent of incoming.get(id) || []) upstream.add(parent);
  return g.nodes.some((n) => {
    if (!upstream.has(n.id)) return false;
    if (kindOf(n.type) === 'agent') return true;
    if (kindOf(n.type) !== 'source') return false;
    if (!Array.isArray(n.trace)) return n.p.sharedPct > 0;
    return n.trace.some((row) => row.session != null || row.shared > 0 ||
      (row.shared == null && row.prefix != null && n.p.sharedPct > 0));
  });
}

// Imported coordinates may be finite but too large for a card-sized increment to change them.
function place(nodes, n, axis, step) {
  for (let i = 0; i <= nodes.length * 2; i++) {
    n[axis] += step;
    if (!nodes.some((p) => p !== n && Math.abs(p.x - n.x) < 180 && Math.abs(p.y - n.y) < 120)) return;
  }
  invalid('--add-replica', { en: 'Move the LLM closer to the board origin.', ru: 'Переместите LLM ближе к началу координат.' });
}

// Names can be used as selectors too. Do not shadow an older node's name or ID.
function freeName(used, prefix, separator = ' ', k = 0) {
  let name;
  do {
    const suffix = k ? separator + k : '';
    name = prefix.slice(0, 40 - suffix.length) + suffix;
    k = k ? k + 1 : 2;
  } while (used.has(name));
  used.add(name);
  return name;
}

function freeId(used, id) {
  let candidate = id;
  for (let i = 2; used.has(candidate); i++) candidate = id + '~' + i;
  used.add(candidate);
  return candidate;
}

function addReplica(g) {
  const { models, callers, direct, grow } = replicaOptions(g);
  if (!grow) invalid('--add-replica', {
    en: 'Use one always-on LLM with a single caller or a common pool behind round-robin, least-loaded or affinity routers. Otherwise supply B explicitly.',
    ru: 'Нужна одна постоянно включённая LLM с одним вызывающим узлом или общий пул за роутерами rr, least или affinity. Для другой схемы укажите B явно.',
  }, 'replica_unavailable');
  const b = cloneGraph(g);
  const first = b.nodes.find((n) => n.id === models[0].id);
  const last = b.nodes.find((n) => n.id === models.at(-1).id);
  const vertical = b.dir === 'v';
  const nodeIds = new Set(b.nodes.flatMap((n) => [n.id, n.name]));
  const edgeIds = new Set(b.edges.map((e) => e.id));
  const connect = (from, to) => b.edges.push({ id: freeId(edgeIds, 'edge~' + b.edges.length), from, to });
  let routes = callers;
  if (direct) {
    // Keep the caller's exit in exactly the same position: coordinates determine call order.
    const sticky = first.p.cacheK > 0 && affinity(b, first);
    const router = {
      id: freeId(nodeIds, first.id + '~router'), type: 'router', name: freeName(nodeIds, 'Router'), x: first.x, y: first.y,
      p: { ...defaults('router'), strategy: sticky ? 'affinity' : 'rr', spill: sticky, failover: false, burst: false },
    };
    b.nodes.push(router);
    b.edges.find((e) => e.to === first.id).to = router.id;
    connect(router.id, first.id);
    routes = [router];
    place(b.nodes, first, vertical ? 'y' : 'x', vertical ? 160 : 240);
  }
  const k = models.length + 1;
  const numbered = first.name.endsWith('-1') && models[1]?.name === first.name.slice(0, -1) + '2';
  const prefix = numbered ? first.name.slice(0, -2) : first.name.replace(/ #\d+$/, '');
  const twin = {
    ...first, id: freeId(nodeIds, first.id + '~' + k),
    name: freeName(nodeIds, prefix, numbered ? '-' : ' #', k),
    p: { ...first.p }, x: last.x, y: last.y,
  };
  // Leave space for an API fallback already drawn next to the last LLM.
  place(b.nodes, twin, vertical ? 'x' : 'y', vertical ? 200 : 140);
  b.nodes.push(twin);
  for (const route of routes) connect(route.id, twin.id);
  if (direct || b.basis === 'validated') b.lowered = true;
  return b;
}

module.exports = { addReplica, replicaOptions, serialCallers };
