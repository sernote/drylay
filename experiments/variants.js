'use strict';
// Variants of a prepared graph: a defensive copy, node selection and overrides in the --set syntax. The CLI parses
// arguments and words the errors; this module reports a bad override as an InputError with a code and details.
const { kindOf } = require('../sim.js');
const T = require('../types.js');

class InputError extends Error {
  constructor(code, details = {}) {
    super(`${code} ${JSON.stringify(details)}`);
    this.name = 'InputError'; this.code = code; this.details = details;
  }
}
const fail = (code, details) => { throw new InputError(code, details); };
const nodeNames = (g) => g.nodes.map((n) => n.name);

const cloneGraph = (g) => ({ dir: g.dir, basis: g.basis, basisNote: g.basisNote, lowered: g.lowered, cfg: { ...g.cfg }, events: (g.events || []).map((e) => ({ ...e })), nodes: g.nodes.map((n) => ({ ...n, p: { ...n.p } })), edges: g.edges.map((e) => ({ ...e })) });

// "@type" selects by type or kind, a pattern with * by name, anything else by name or ID.
function selectNodes(g, sel) {
  if (sel.startsWith('@')) { const t = sel.slice(1); return g.nodes.filter((n) => n.type === t || kindOf(n.type) === t); }
  if (sel.includes('*')) { const re = new RegExp('^' + sel.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'); return g.nodes.filter((n) => re.test(n.name)); }
  return g.nodes.filter((n) => n.name === sel || n.id === sel);
}

// Resize the selected pool: drop the extra nodes or clone the first one next to the last.
function setPool(g, sel, N) {
  const pool = selectNodes(g, sel); if (!pool.length) fail('pool_not_found', { selector: sel, available: nodeNames(g) });
  if (!(N >= 1)) fail('pool_size', { size: N });
  if (N < pool.length) {
    const drop = new Set(pool.slice(N).map((n) => n.id));
    g.nodes = g.nodes.filter((n) => !drop.has(n.id)); g.edges = g.edges.filter((e) => !drop.has(e.from) && !drop.has(e.to));
    return;
  }
  const proto = pool[0], last = pool[pool.length - 1];
  for (let k = pool.length + 1; k <= N; k++) {
    const c = { ...proto, id: proto.id + '~' + k, name: proto.name.replace(/[-#]?\d+$/, '') + '#' + k, p: { ...proto.p },
      x: g.dir === 'v' ? last.x + 200 * (k - pool.length) : last.x, y: g.dir === 'v' ? last.y : last.y + 140 * (k - pool.length) };
    g.nodes.push(c);
    for (const e of g.edges.filter((e) => e.from === proto.id || e.to === proto.id)) g.edges.push({ id: e.id + '~' + k, from: e.from === proto.id ? c.id : e.from, to: e.to === proto.id ? c.id : e.to });
  }
}

// The node a reference field names: an exact ID, else the name of exactly one node; '' clears the reference. A name
// that several nodes share names none of them. → the node ID
function nodeRef(g, target, raw) {
  if (raw === '' || g.nodes.some((n) => n.id === raw)) return raw;
  const named = g.nodes.filter((n) => n.name === raw);
  if (named.length > 1) fail('ambiguous_node', { target, name: raw, ids: named.map((n) => n.id) });
  if (!named.length) fail('node_not_found', { selector: raw, available: nodeNames(g) });
  return named[0].id;
}

// One override in place: "node.parameter=value", "traffic=1.5", "pool:@llm=6" or "cfg.thr=80". An override that changes
// the graph lowers its evidence to assumed when the evidence covers what it changes: validated evidence holds only for the
// scenario as measured, calibrated evidence for the calibration fields of its nodes.
function applySet(g, spec) {
  const eq = spec.indexOf('='); if (eq < 1) fail('override_syntax', { spec });
  const lhs = spec.slice(0, eq).trim(), raw = spec.slice(eq + 1).trim(), measured = g.basis === 'validated';
  if (lhs === 'traffic') {
    const f = +raw; if (!(f > 0)) fail('traffic_factor', { value: raw });
    for (const n of g.nodes) if (kindOf(n.type) === 'source') { if (n.trace) n.traceRate = (n.traceRate || 1) * f; else n.p.rps *= f; }
    if (measured && f !== 1) g.lowered = true;
    return;
  }
  if (lhs.startsWith('pool:')) {
    const sel = lhs.slice(5), N = parseInt(raw, 10), before = selectNodes(g, sel).length;
    setPool(g, sel, N); if (measured && N !== before) g.lowered = true;
    return;
  }
  if (lhs.startsWith('cfg.')) {
    const v = +raw, k = lhs.slice(4); if (!isFinite(v)) fail('expected_number', { target: lhs });
    if (measured && g.cfg[k] !== v) g.lowered = true;
    g.cfg[k] = v; return;
  }
  const dot = lhs.lastIndexOf('.'); if (dot < 1) fail('override_target', { spec });
  const sel = lhs.slice(0, dot), key = lhs.slice(dot + 1), nodes = selectNodes(g, sel);
  if (!nodes.length) fail('node_not_found', { selector: sel, available: nodeNames(g) });
  for (const n of nodes) {
    const f = T.TYPES[n.type].fields.find((x) => x.k === key);
    if (!f) fail('unknown_parameter', { node: n.name, type: n.type, key, available: T.TYPES[n.type].fields.map((x) => x.k) });
    let v;
    if (f.ref !== undefined) v = nodeRef(g, lhs, raw);
    else if (f.bool) { if (raw !== 'true' && raw !== 'false') fail('expected_boolean', { target: lhs }); v = raw === 'true'; }
    else if (f.options) { if (!f.options.some((o) => o[0] === raw)) fail('allowed_values', { target: lhs, allowed: f.options.map((o) => o[0]) }); v = raw; }
    else { const x = +raw; if (!isFinite(x)) fail('expected_number', { target: lhs }); v = T.clamp(x, f); }
    if (v !== n.p[key] && (measured || f.calibration)) g.lowered = true;
    n.p[key] = v;
  }
}

// A copy of the prepared graph with the overrides applied in order.
const withSets = (g, sets) => { const c = cloneGraph(g); for (const s of sets || []) applySet(c, s); return c; };

// The nodes the overrides leave, as withSets would, without their parameters, edges or state: only the pool: changes
// rename or add nodes, so each is applied by setPool to nodes that keep their id, name and type. sized(selector, n)
// sees the pool each change selects, n nodes, before it is resized. A change withSets refuses ends the projection there,
// for withSets to report. → the graph of those nodes.
function projectPools(g, sets, sized) {
  const p = { dir: g.dir, nodes: g.nodes.map((n) => ({ id: n.id, name: n.name, type: n.type })), edges: [] };
  for (const spec of sets || []) {
    const eq = spec.indexOf('='), lhs = spec.slice(0, eq).trim();
    if (eq < 1 || !lhs.startsWith('pool:')) continue;
    const sel = lhs.slice(5), n = selectNodes(p, sel).length;
    if (n) sized(sel, n);
    try { setPool(p, sel, parseInt(spec.slice(eq + 1).trim(), 10)); } catch (e) { if (e instanceof InputError) break; throw e; }
  }
  return p;
}

module.exports = { InputError, cloneGraph, selectNodes, setPool, applySet, withSets, projectPools };
