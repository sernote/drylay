'use strict';
// schema --json: the machine catalog an agent reads before it runs anything. Without a topic the answer is brief: the
// contract version, the build, each operation with its formats and writes, and the topic names. One topic gives the
// details of one command, node type or metric. Every answer is a new object; the catalogs it reads stay unchanged.
// A command that answers with --format agent-v1 lists that format, its own flags, its result fields and what else it
// declares for that format, such as the limits and outcomes of capacity.
//   describe(topic, catalog, edition) → object; an unknown topic gives {v, error: {code: 'unknown_topic', ...}}
//   catalog = {operations, types, metrics, conditions, messages}, built by cli.js from the tables it validates with
const V = 1;
const copy = (x) => JSON.parse(JSON.stringify(x));
const writeFlags = (o) => o.writes.filter((w) => w.flag).map((w) => w.flag);
const publicFlag = ({ key, kind, help, ...f }) => f;
// The answer of --format agent-v1, the same for every command that gives it.
const AGENT = { format: 'agent-v1', envelope: ['v', 'operation', 'status', 'basis', 'result', 'warnings', 'recipe', 'error'], statuses: ['ok', 'failed', 'error'] };

function brief(catalog, edition) {
  return {
    v: V, editionId: edition.editionId, buildId: edition.buildId,
    ...(catalog.skill ? { skill: copy(catalog.skill) } : {}),
    operations: catalog.operations.map((o) => ({ id: o.id, topic: 'command.' + o.id, summary: o.summary, formats: o.formats.map((f) => f.id),
      writes: o.writes.some((w) => w.always) ? 'always' : 'on-flag', writeFlags: writeFlags(o),
      ...(o.agent && o.agent.available === false ? { unavailableFormats: [o.agent.format] } : {}) })),
    agent: AGENT,
    topics: { command: catalog.operations.map((o) => o.id), node: Object.keys(catalog.types), metric: catalog.metrics.map((m) => m.key) },
    next: 'schema --json --topic command.<id> | node.<type> | metric.<key>',
  };
}

function conditionsFor(o, catalog) {
  if (!o.flags.some((f) => f.key === 'slo')) return null;
  const base = catalog.conditions || {};
  const { notes, ...shared } = base;
  const mode = o.conditions;
  const note = (notes && mode && notes[mode]) || base.note;
  return {
    ...shared,
    ...(mode ? { evaluation: mode === 'every_seed_required_load' ? 'every_seed' : mode } : {}),
    ...(mode === 'every_seed_required_load' ? { scope: 'variant_b_required_loads' } : {}),
    ...(note ? { note } : {}),
  };
}

function command(o, catalog) {
  const flags = o.flags.map(publicFlag);
  flags.push({ flag: '-o', value: 'file', description: catalog.messages.out });
  const agent = !o.agent ? null : o.agent.available === false ? o.agent : (({ format, flags, ...more }) => ({ ...AGENT, flags: flags.map(publicFlag), ...more }))(o.agent);
  const conditions = conditionsFor(o, catalog);
  return {
    id: o.id, usage: [o.name, ...o.args.map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)), ...o.flags.filter((f) => f.required).map((f) => `${f.flag} "${f.value}"`)].join(' '), summary: o.summary,
    args: o.args, flags, formats: o.formats, writes: o.writes,
    ...(conditions ? { conditions } : {}),
    ...(agent ? { agent } : {}),
  };
}

function node(type, d) {
  const field = (f) => ({
    key: f.k, label: f.label, default: f.def,
    ...(f.ref !== undefined ? { type: 'node', ref: f.ref } : f.bool ? { type: 'boolean' } : f.options ? { options: f.options.map(([value, label]) => ({ value, label })) } : { ...(f.min != null ? { min: f.min } : {}), ...(f.max != null ? { max: f.max } : {}) }),
  });
  const first = d.fields[0];
  return { type, label: d.label, group: d.group, fields: d.fields.map(field), ...(first ? { set: `--set "@${type}.${first.k}=${first.def}"` } : {}) };
}

function metric(m) {
  const { key, label, unit, displayUnit, displayScale, nullable, better, slo, note } = m;
  return { key, label, unit, displayUnit, displayScale, nullable, better, slo, ...(note ? { note } : {}) };
}

// Edit distance, for close topic names.
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
// Up to five known topics close to the asked one: a near spelling of the whole topic or its name, or a topic whose name
// starts with what was asked.
function near(asked, topics) {
  const q = asked.toLowerCase(), name = q.includes('.') ? q.slice(q.indexOf('.') + 1) : q;
  const scored = topics.map((t, i) => {
    const lower = t.toLowerCase(), own = lower.slice(lower.indexOf('.') + 1);
    const d = Math.min(distance(q, lower), distance(name, own), name.length >= 3 && (own.startsWith(name) || lower.startsWith(q)) ? 1 : Infinity);
    return { t, i, d, limit: Math.max(2, Math.floor(own.length / 3)) };
  });
  return scored.filter((s) => s.d <= s.limit).sort((a, b) => a.d - b.d || a.i - b.i).slice(0, 5).map((s) => s.t);
}

function describe(topic, catalog, edition) {
  if (topic == null) return brief(catalog, edition);
  const dot = topic.indexOf('.'), kind = topic.slice(0, dot), id = topic.slice(dot + 1);
  let found = null;
  if (dot > 0 && kind === 'command') { const o = catalog.operations.find((x) => x.id === id); if (o) found = command(o, catalog); }
  if (dot > 0 && kind === 'node' && Object.prototype.hasOwnProperty.call(catalog.types, id)) found = node(id, catalog.types[id]);
  if (dot > 0 && kind === 'metric') { const m = catalog.metrics.find((x) => x.key === id); if (m) found = metric(m); }
  if (found) return copy({ v: V, topic, ...found });
  const all = [...catalog.operations.map((o) => 'command.' + o.id), ...Object.keys(catalog.types).map((t) => 'node.' + t), ...catalog.metrics.map((m) => 'metric.' + m.key)];
  return { v: V, error: { code: 'unknown_topic', field: 'topic', topic, message: catalog.messages.unknown(topic), hint: catalog.messages.hint, near: near(topic, all) } };
}

module.exports = { describe, near };
