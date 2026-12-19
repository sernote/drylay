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

const MAX_GRAPH_NODES = 1024;
const MAX_GRAPH_EDGES = 4096;
const parsePoolSize = (raw) => (/^\d+$/.test(raw) ? Number(raw) : NaN);

// Wildcard matcher where * matches any sequence of non-newline characters (matching legacy RegExp .* without /s),
// in bounded worst-case time without regex backtracking.
function matchWildcard(pattern, text) {
  let pi = 0, ti = 0, star = -1, match = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === '*') { star = pi++; match = ti; }
    else if (pi < pattern.length && pattern[pi] === text[ti]) { pi++; ti++; }
    else if (star !== -1 && text[match] !== '\n' && text[match] !== '\r') { pi = star + 1; ti = ++match; }
    else return false;
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

// Largest size of pool sel that stays within MAX_GRAPH_NODES and MAX_GRAPH_EDGES (at least the current pool size).
function maxPoolSize(g, sel) {
  const pool = selectNodes(g, sel);
  if (!pool.length) return 0;
  const proto = pool[0];
  const deg = g.edges.filter((e) => e.from === proto.id || e.to === proto.id).length;
  const byNodes = pool.length + Math.max(0, MAX_GRAPH_NODES - g.nodes.length);
  const byEdges = deg > 0 ? pool.length + Math.max(0, Math.floor((MAX_GRAPH_EDGES - g.edges.length) / deg)) : MAX_GRAPH_NODES;
  return Math.max(pool.length, Math.min(byNodes, byEdges));
}

// "@type" selects by type or kind, a pattern with * by name, anything else by name or ID.
function selectNodes(g, sel) {
  if (sel.startsWith('@')) { const t = sel.slice(1); return g.nodes.filter((n) => n.type === t || kindOf(n.type) === t); }
  if (sel.includes('*')) { const pat = sel.replace(/\*+/g, '*'); return g.nodes.filter((n) => matchWildcard(pat, String(n.name || ''))); }
  return g.nodes.filter((n) => n.name === sel || n.id === sel);
}

// Resize the selected pool: drop the extra nodes or clone the first one next to the last.
function setPool(g, sel, N) {
  const pool = selectNodes(g, sel); if (!pool.length) fail('pool_not_found', { selector: sel, available: nodeNames(g) });
  if (!Number.isSafeInteger(N) || N < 1) fail('pool_size', { size: N });
  if (N < pool.length) {
    const drop = new Set(pool.slice(N).map((n) => n.id));
    g.nodes = g.nodes.filter((n) => !drop.has(n.id)); g.edges = g.edges.filter((e) => !drop.has(e.from) && !drop.has(e.to));
    return;
  }
  const add = N - pool.length;
  if (!add) return;
  const proto = pool[0], last = pool[pool.length - 1];
  const incident = g.edges.filter((e) => e.from === proto.id || e.to === proto.id);
  const projectedNodes = g.nodes.length + add;
  const projectedEdges = g.edges.length + add * incident.length;
  if (projectedNodes > MAX_GRAPH_NODES || projectedEdges > MAX_GRAPH_EDGES) {
    fail('pool_too_large', { selector: sel, size: N, nodes: projectedNodes, edges: projectedEdges, maxNodes: MAX_GRAPH_NODES, maxEdges: MAX_GRAPH_EDGES });
  }
  for (let k = pool.length + 1; k <= N; k++) {
    const c = { ...proto, id: proto.id + '~' + k, name: proto.name.replace(/[-#]?\d+$/, '') + '#' + k, p: { ...proto.p },
      x: g.dir === 'v' ? last.x + 200 * (k - pool.length) : last.x, y: g.dir === 'v' ? last.y : last.y + 140 * (k - pool.length) };
    g.nodes.push(c);
    for (const e of incident) g.edges.push({ id: e.id + '~' + k, from: e.from === proto.id ? c.id : e.from, to: e.to === proto.id ? c.id : e.to });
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

const TRACE_SYNTHETIC_KEYS = new Set(['rps', 'prompt', 'sharedPct', 'prefixes', 'out', 'profile', 'nightPct']);
// A source node replays a trace whether its rows are loaded (array), a path string (editor/export), or unloaded (traceFile).
const hasTrace = (n) => Array.isArray(n.trace) || typeof n.trace === 'string' || typeof n.traceFile === 'string';
// A recorded trace drives arrivals and token counts from its rows instead of the synthetic source parameters.
// sharedPct still applies when at least one loaded row supplies prefix without an explicit shared token count;
// when rows are not loaded (noTraces), we cannot tell whether sharedPct is unused, so we do not false-warn on it.
function traceIgnoresOverride(n, key) {
  if (kindOf(n.type) !== 'source' || !hasTrace(n)) return false;
  if (!TRACE_SYNTHETIC_KEYS.has(key)) return false;
  if (key === 'sharedPct') return Array.isArray(n.trace) && !n.trace.some((r) => r.prefix != null && r.shared == null);
  return true;
}

// One override in place: "node.parameter=value", "traffic=1.5", "pool:@llm=6" or "cfg.thr=80". An override that changes
// the graph lowers its evidence to assumed when the evidence covers what it changes: validated evidence holds only for the
// scenario as measured, calibrated evidence for the calibration fields of its nodes.
function applySet(g, spec, { strict = false, warnings } = {}) {
  const eq = spec.indexOf('='); if (eq < 1) fail('override_syntax', { spec });
  const lhs = spec.slice(0, eq).trim(), raw = spec.slice(eq + 1).trim(), measured = g.basis === 'validated';
  // Agent-v1 and review use the literal proposed value. Interactive CLI commands still clamp overrides.
  const number = (limits) => {
    const x = +raw;
    if (!Number.isFinite(x) || (strict && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)))
      fail('expected_number', { target: lhs });
    if (!limits) return x;
    const v = T.clamp(x, limits);
    if (strict && v !== x) fail('override_range', { target: lhs, min: limits.min ?? 0, max: limits.max ?? 1e9 });
    return v;
  };
  if (lhs === 'traffic') {
    const f = strict ? number() : +raw; if (!(f > 0)) fail('traffic_factor', { value: raw });
    for (const n of g.nodes) if (kindOf(n.type) === 'source') { if (hasTrace(n)) n.traceRate = (n.traceRate || 1) * f; else n.p.rps *= f; }
    if (measured && f !== 1) g.lowered = true;
    return;
  }
  if (lhs.startsWith('pool:')) {
    const sel = lhs.slice(5), N = parsePoolSize(raw), before = selectNodes(g, sel).length;
    setPool(g, sel, N); if (measured && N !== before) g.lowered = true;
    return;
  }
  if (lhs.startsWith('cfg.')) {
    const k = lhs.slice(4);
    if (strict && k !== 'thr') fail('unknown_parameter', { node: 'cfg', type: 'cfg', key: k, available: ['thr'] });
    const v = number(strict ? { min: 10, max: 100 } : null);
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
    else v = number(f);
    if (warnings && traceIgnoresOverride(n, key)) warnings.push({ code: 'trace_override_noop', node: n.name, nodeId: n.id, key, spec });
    if (v !== n.p[key] && (measured || f.calibration)) g.lowered = true;
    n.p[key] = v;
  }
}

// A copy of the prepared graph with the overrides applied in order.
const withSets = (g, sets, options) => { const c = cloneGraph(g); for (const s of sets || []) applySet(c, s, options); return c; };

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
    try { setPool(p, sel, parsePoolSize(spec.slice(eq + 1).trim())); } catch (e) { if (e instanceof InputError) break; throw e; }
  }
  return p;
}

module.exports = { InputError, MAX_GRAPH_NODES, MAX_GRAPH_EDGES, maxPoolSize, cloneGraph, selectNodes, setPool, applySet, withSets, projectPools };
