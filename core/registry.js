'use strict';
// The node catalog: an ordered list of type definitions, checked once and frozen. A type takes the behavior of its
// family, may replace any part of it, and must end up with onRequest(ctx, node, state, req, finish). Types and fields
// are shared by every node and run; queues and counters belong to the run. Lookups go through a Map, so keys such
// as constructor or __proto__ are never types.
//
// What the scenario, the editor and the CLI know of a type comes from its definition too: terminal (it answers itself
// and calls no other node), role ('tool' for the tools of an agent), actions (the failure actions besides going down
// that change it, by default slow) and, per field, calibration (a manual edit drops the scenario to assumed).
// billsOwnHours (true or false, absent means false): the type adds costHour to state.cost in its own onStep for the
// time it pays for, and the core does not bill it; otherwise the core bills costHour once per step.

// Failure actions a type may declare: a slowdown, a cache flush, a traffic spike and the two prompt antipatterns.
const ACTIONS = Object.freeze(['slow', 'flush', 'spike', 'bust', 'bloat']);
const DEFAULT_ACTIONS = Object.freeze(['slow']);

// A field with ref names another node of the scenario by its ID: a string, '' when no node is named. ref says which
// node it may name; the scenario keeps the ID, so moving or renaming the node keeps the reference.
// A number is limited to [min, max]; without them, to [0, 1e9].
const clamp = (v, f) => Math.min(f.max != null ? f.max : 1e9, Math.max(f.min != null ? f.min : 0, v));
const isText = (v) => (typeof v === 'string' && v !== '') || (Array.isArray(v) && v.length === 2 && v.every((s) => typeof s === 'string'));
const frozen = (v) => (Array.isArray(v) ? Object.freeze(v.map(frozen)) : v);
const shown = (v) => (typeof v === 'string' ? JSON.stringify(v) : v === null ? 'null' : typeof v);

// The kinds of node a reference field may name: 'child', a node this one calls.
const REF_KINDS = Object.freeze(['child']);

function validDefault(f) {
  if (f.ref !== undefined) return f.def === '';
  if (f.bool) return typeof f.def === 'boolean';
  if (f.options) return Array.isArray(f.options) && f.options.some((o) => Array.isArray(o) && o[0] === f.def);
  return typeof f.def === 'number' && Number.isFinite(f.def) && clamp(f.def, f) === f.def;
}

function createType(def) {
  const id = def && def.id;
  if (typeof id !== 'string' || id === '') throw new Error(`Node type ${shown(id)}: the id must be a non-empty string`);
  const fail = (text) => { throw new Error(`Node type "${id}": ${text}`); };
  const family = def.family;
  if (!family || typeof family !== 'object' || typeof family.id !== 'string' || typeof family.behavior !== 'function') fail(`unknown family ${shown(family)}`);
  for (const key of ['label', 'group', 'icon']) if (!isText(def[key])) fail(`${key} is missing`);
  if (!Array.isArray(def.fields)) fail('fields must be a list');
  const keys = new Set();
  const fields = Object.freeze(def.fields.map((f) => {
    if (!f || typeof f.k !== 'string' || f.k === '') fail('every field needs a key k');
    if (keys.has(f.k)) fail(`field "${f.k}" repeats an earlier field`);
    keys.add(f.k);
    if (!isText(f.label)) fail(`field "${f.k}" has no label`);
    if (f.ref !== undefined && !REF_KINDS.includes(f.ref)) fail(`field "${f.k}": unknown ref ${shown(f.ref)}. Known: ${REF_KINDS.join(', ')}`);
    if (!validDefault(f)) fail(`field "${f.k}" has an invalid default ${shown(f.def)}`);
    if (f.calibration !== undefined && typeof f.calibration !== 'boolean') fail(`field "${f.k}": calibration must be true or false`);
    if (f.advanced !== undefined && typeof f.advanced !== 'boolean') fail(`field "${f.k}": advanced must be true or false`);
    return Object.freeze(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, frozen(v)])));
  }));
  if (def.terminal !== undefined && typeof def.terminal !== 'boolean') fail('terminal must be true or false');
  const actions = def.actions === undefined ? DEFAULT_ACTIONS : def.actions;
  if (!Array.isArray(actions)) fail('actions must be a list');
  for (const a of actions) if (!ACTIONS.includes(a)) fail(`unknown action ${shown(a)}. Known actions: ${ACTIONS.join(', ')}`);
  let inherited;
  try { inherited = family.behavior(def) || {}; } catch (e) { fail(e.message); }
  const type = Object.freeze({ ...inherited, ...def, id, family: family.id, label: frozen(def.label), group: frozen(def.group), fields, terminal: def.terminal === true, actions: Object.freeze([...new Set(actions)]) });
  if (typeof type.onRequest !== 'function') fail(`no onRequest handler: neither the type nor the family "${family.id}" provides one`);
  if (type.billsOwnHours !== undefined && typeof type.billsOwnHours !== 'boolean') fail('billsOwnHours must be true or false');
  return type;
}

function createRegistry(definitions) {
  const types = new Map();
  for (const def of definitions) {
    const type = createType(def);
    if (types.has(type.id)) throw new Error(`Node type "${type.id}": the id repeats an earlier type`);
    types.set(type.id, type);
  }
  return Object.freeze({
    ids: Object.freeze([...types.keys()]),
    get: (id) => types.get(id),
    has: (id) => types.has(id),
  });
}

module.exports = { createRegistry, clamp, DEFAULT_ACTIONS };
