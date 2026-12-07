'use strict';
// Build time only, in Node: the bundled cases the page embeds. Each case directory under cases/ gives one record: its
// slug, its copy in every language its case.json translates, how the CLI measures it, the scenario with each trace file
// read into request rows, and the overrides and events of each variant. The page reads no files: build.js writes
// caseJSON() into the page's data block and ui/cases.js turns a record into the document the editor opens. The case
// directory stays the only source; nothing here is written to disk.
const fs = require('node:fs');
const path = require('node:path');
const { inspectDocument, userInputErrors, EVENTS } = require('../scenario/document.js');
const { parseTrace, alignTraceClock } = require('../scenario/trace.js');
const { registry } = require('../nodes/index.js');
const { parseDuration, plan } = require('../experiments/run.js');
const { withSets } = require('../experiments/variants.js');

const fail = (file, text) => { throw new Error(`${file}: ${text}`); };

// "second:action:node[:seconds]", as case.json and --event write an event.
function caseEvent(file, text) {
  const p = String(text).split(':');
  if (p.length < 3 || !/^\d+(\.\d+)?$/.test(p[0].trim()) || !EVENTS[p[1]] || (p[3] && !(+p[3] > 0))) fail(file, `invalid event "${text}". Use "second:action:node[:seconds]".`);
  return { t: +p[0], do: p[1], node: p[2], ...(p[3] ? { sec: +p[3] } : {}) };
}

// The scenario document of a case with its trace files read: a node keeps its rows on the time origin the CLI gives
// them, so the page replays what case run measures.
function scenarioDocument(dir, name) {
  const file = path.join(dir, name), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { graph, diagnostics } = inspectDocument(raw, registry);
  if (userInputErrors(diagnostics).length) fail(file, 'has node types this build does not include.');
  const rows = new Map();
  for (const n of graph.nodes) {
    if (typeof n.trace !== 'string') continue;
    n.traceFile = n.trace;
    n.trace = parseTrace(fs.readFileSync(path.resolve(dir, n.traceFile), 'utf8'), n.traceFile).rows;
  }
  alignTraceClock(graph);
  for (const n of graph.nodes) if (n.traceFile) rows.set(n.id, n.trace);
  // The document as written, each file path replaced by its rows: a scenario with embedded rows keeps their time.
  const doc = JSON.parse(JSON.stringify(raw));
  for (const node of doc.nodes) if (rows.has(node.id)) node.trace = rows.get(node.id);
  return { doc, graph };
}

// Defaults as cli/case-files.js reads a case: variant A always exists, without overrides when case.json has none; B
// only when it is written; a variant without a label is A or B; only an authored label is translated.
function readCase(dir, slug) {
  const file = path.join(dir, 'case.json'), c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!c.title || !c.question) fail(file, 'title and question are required.');
  const { doc, graph } = scenarioDocument(dir, c.scenario || 'scenario.json');
  const authored = c.variants || {}, variants = {}, labels = {};
  for (const id of ['a', 'b']) {
    const v = authored[id];
    if (!v && id === 'b') continue;
    variants[id] = { set: (v && v.set) || [], events: ((v && v.events) || []).map((e) => caseEvent(file, e)) };
    labels[id] = v && v.label;
  }
  const run = c.run || {};
  const seconds = (field) => {
    if (run[field] == null) return null;
    const v = parseDuration(run[field]);
    if (v === undefined) fail(file, `run.${field} "${run[field]}" is not a duration: seconds, or a number with s, m, h or d.`);
    return v;
  };
  const window = plan(withSets(graph, variants.a.set), { duration: seconds('duration'), warmup: seconds('warmup') });
  const copyIn = (dictionary) => {
    const t = (s) => (dictionary && typeof s === 'string' && Object.hasOwn(dictionary, s) ? dictionary[s] : s);
    return { title: t(c.title), question: t(c.question), answer: t(c.answer || ''),
      variants: Object.fromEntries(Object.keys(variants).map((id) => [id, labels[id] ? t(labels[id]) : id.toUpperCase()])),
      ...(typeof doc.basisNote === 'string' ? { basisNote: t(doc.basisNote) } : {}) };
  };
  const copy = { en: copyIn(null) };
  for (const [lang, dictionary] of Object.entries(c.translations || {}).sort(([a], [b]) => (a < b ? -1 : 1))) copy[lang] = copyIn(dictionary);
  return { slug, copy, run: { ...window, seeds: run.seeds != null ? Math.max(1, +run.seeds) : 5 }, scenario: doc, variants };
}

// Every case directory under root/cases, in directory order.
function readCases(root) {
  const base = path.join(root, 'cases');
  return fs.readdirSync(base).sort().filter((d) => fs.existsSync(path.join(base, d, 'case.json'))).map((d) => readCase(path.join(base, d), d));
}

// The text of the page's JSON data block. < and / are escaped, so no text of a case can end the block or match a
// placeholder of the shell; JSON.parse reads the same value.
function caseJSON(root) {
  return JSON.stringify(readCases(root)).replace(/[</]/g, (c) => (c === '<' ? '\\u003c' : '\\/'));
}

module.exports = { readCases, caseJSON };
