'use strict';
// Build time only, in Node: the bundled cases the page embeds. Each case directory under cases/ gives one record: its
// slug, its copy in every language its case.json translates, how the CLI measures it, the scenario with each trace file
// read into request rows, and the overrides and events of each variant. The page reads no files: build.js writes
// caseJSON() into the page's data block and ui/cases.js turns a record into the document the editor opens. The case
// directory stays the only source; nothing here is written to disk.
const fs = require('node:fs');
const path = require('node:path');
const { inspectDocument, userInputErrors, EVENTS, MAX_DOCUMENT_EVENTS, MAX_DOCUMENT_TRACE_ROWS } = require('../scenario/document.js');
const { parseTrace, alignTraceClock } = require('../scenario/trace.js');
const { registry } = require('../nodes/index.js');
const { parseDuration, plan, resolveSlo } = require('../experiments/run.js');
const { withSets } = require('../experiments/variants.js');
const { DEMO, parseGoals } = require('../experiments/review-plan.js');

const fail = (file, text) => { throw new Error(`${file}: ${text}`); };
const inside = (root, file) => {
  const rel = path.relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};

// Resolve a case input strictly inside its canonical caseRoot: rejects absolute paths, '..' escapes, escaping symlinks
// and non-regular files.
function caseInput(caseRoot, baseDir, ref, from) {
  if (typeof ref !== 'string' || !ref.trim()) fail(from, 'invalid file path.');
  if (path.isAbsolute(ref)) fail(from, `'${ref}' is outside the case directory.`);
  const candidate = path.resolve(baseDir, ref);
  if (!inside(caseRoot, candidate)) fail(from, `'${ref}' is outside the case directory.`);
  let real;
  try { real = fs.realpathSync.native(candidate); } catch { fail(from, `cannot read '${ref}'.`); }
  if (!inside(caseRoot, real)) fail(from, `'${ref}' is outside the case directory.`);
  if (!fs.statSync(real).isFile()) fail(from, `'${ref}' is not a regular file.`);
  return real;
}

// "second:action:node[:seconds]", as case.json and --event write an event.
function caseEvent(file, text) {
  const p = String(text).split(':');
  if (p.length < 3 || !/^\d+(\.\d+)?$/.test(p[0].trim()) || !EVENTS[p[1]] || (p[3] && !(+p[3] > 0))) fail(file, `invalid event "${text}". Use "second:action:node[:seconds]".`);
  return { t: +p[0], do: p[1], node: p[2], ...(p[3] ? { sec: +p[3] } : {}) };
}

// The scenario document of a case with its trace files read: a node keeps its rows on the time origin the CLI gives
// them, so the page replays what case run measures.
function scenarioDocument(caseRoot, name, from) {
  const file = caseInput(caseRoot, caseRoot, name, from), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { graph, diagnostics } = inspectDocument(raw, registry);
  if (userInputErrors(diagnostics).length) fail(file, 'has node types this build does not include.');
  const rows = new Map();
  let totalTraceRows = 0;
  for (const n of graph.nodes) if (Array.isArray(n.trace)) totalTraceRows += n.trace.length;
  for (const n of graph.nodes) {
    if (typeof n.trace !== 'string') continue;
    n.traceFile = n.trace;
    const tracePath = caseInput(caseRoot, path.dirname(file), n.traceFile, file);
    n.trace = parseTrace(fs.readFileSync(tracePath, 'utf8'), n.traceFile).rows;
    totalTraceRows += n.trace.length;
    if (totalTraceRows > MAX_DOCUMENT_TRACE_ROWS) fail(file, `embedded traffic traces exceed the limit (${MAX_DOCUMENT_TRACE_ROWS} rows).`);
  }
  alignTraceClock(graph);
  for (const n of graph.nodes) if (n.traceFile) rows.set(n.id, n.trace);
  // The document as written, each file path replaced by its rows: a scenario with embedded rows keeps their time.
  const doc = JSON.parse(JSON.stringify(raw));
  for (const node of doc.nodes) if (node && rows.has(String(node.id))) node.trace = rows.get(String(node.id));
  inspectDocument(doc, registry);
  return { doc, graph };
}

// Defaults as cli/case-files.js reads a case: variant A always exists, without overrides when case.json has none; B
// only when it is written; a variant without a label is A or B; only an authored label is translated.
function readCase(dir, slug) {
  const caseRoot = fs.realpathSync.native(dir);
  const file = caseInput(caseRoot, caseRoot, 'case.json', path.join(dir, 'case.json'));
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!c.title || !c.question) fail(file, 'title and question are required.');
  const { doc, graph } = scenarioDocument(caseRoot, c.scenario || 'scenario.json', file);
  const authored = c.variants || {}, variants = {}, labels = {};
  const baseEvents = graph.events ? graph.events.length : 0;
  for (const id of ['a', 'b']) {
    const v = authored[id];
    if (!v && id === 'b') continue;
    const rawSet = v && v.set != null ? v.set : [];
    const rawEvents = v && v.events != null ? v.events : [];
    if (!Array.isArray(rawSet) || !rawSet.every((s) => typeof s === 'string')) fail(file, `variants.${id}.set must be an array of strings.`);
    if (!Array.isArray(rawEvents)) fail(file, `variants.${id}.events must be an array.`);
    if (baseEvents + rawEvents.length > MAX_DOCUMENT_EVENTS) fail(file, `variants.${id} exceeds the event limit (${MAX_DOCUMENT_EVENTS}).`);
    variants[id] = { set: rawSet, events: rawEvents.map((e) => caseEvent(file, e)) };
    labels[id] = v && v.label;
  }
  const gA = withSets(graph, variants.a.set);
  const gB = variants.b && withSets(graph, variants.b.set);
  // A claim can predict a regression. Only an explicit review target can set the quality bar for B.
  if (slug === DEMO.slug && !c.reviewSlo) fail(file, 'The demo needs reviewSlo for the editor and CLI.');
  if (Object.hasOwn(c, 'reviewSlo')) {
    try {
      const goals = parseGoals(c.reviewSlo);
      resolveSlo(goals, gA);
      if (gB) resolveSlo(goals, gB);
    } catch (e) { fail(file, 'reviewSlo: ' + e.message); }
  }
  const run = c.run || {};
  const seconds = (field) => {
    if (run[field] == null) return null;
    const v = parseDuration(run[field]);
    if (v === undefined) fail(file, `run.${field} "${run[field]}" is not a duration: seconds, or a number with s, m, h or d.`);
    return v;
  };
  const window = plan(gA, { duration: seconds('duration'), warmup: seconds('warmup') });
  const rawClaims = Array.isArray(c.claims) ? c.claims.map((q) => ({ metric: q.metric, on: q.on || 'a', ...(q.min != null ? { min: q.min } : {}), ...(q.max != null ? { max: q.max } : {}), ...(q.text ? { text: q.text } : {}) })) : [];
  const golden = c.golden && c.golden.a ? { a: c.golden.a, ...(c.golden.b ? { b: c.golden.b } : {}) } : null;
  const copyIn = (dictionary) => {
    const t = (s) => (dictionary && typeof s === 'string' && Object.hasOwn(dictionary, s) ? dictionary[s] : s);
    return { title: t(c.title), question: t(c.question), answer: t(c.answer || ''),
      variants: Object.fromEntries(Object.keys(variants).map((id) => [id, labels[id] ? t(labels[id]) : id.toUpperCase()])),
      claims: rawClaims.map((q) => ({ ...q, ...(q.text ? { text: t(q.text) } : {}) })),
      ...(typeof doc.basisNote === 'string' ? { basisNote: t(doc.basisNote) } : {}) };
  };
  const copy = { en: copyIn(null) };
  for (const [lang, dictionary] of Object.entries(c.translations || {}).sort(([a], [b]) => (a < b ? -1 : 1))) copy[lang] = copyIn(dictionary);
  return { slug, copy, ...(c.reviewSlo ? { reviewSlo: c.reviewSlo } : {}), run: { ...window, ...(run.seed != null ? { seed: +run.seed } : {}), seeds: run.seeds != null ? Math.max(1, +run.seeds) : 5 }, ...(golden ? { golden } : {}), scenario: doc, variants };
}

// Every case directory under root/cases, in directory order.
function readCases(root) {
  const baseRoot = fs.realpathSync.native(root);
  const casesEntry = path.join(baseRoot, 'cases');
  const casesRoot = fs.realpathSync.native(casesEntry);
  if (!inside(baseRoot, casesRoot)) fail(casesEntry, 'is outside the build root.');
  const out = [];
  for (const d of fs.readdirSync(casesRoot).sort()) {
    const entry = path.join(casesRoot, d), lstat = fs.lstatSync(entry);
    if (lstat.isSymbolicLink()) {
      const target = fs.realpathSync.native(entry);
      if (!inside(casesRoot, target)) fail(entry, 'is outside the cases directory.');
      if (!fs.statSync(target).isDirectory()) continue;
      if (fs.existsSync(path.join(target, 'case.json'))) out.push(readCase(target, d));
      continue;
    }
    if (!lstat.isDirectory()) continue;
    if (fs.existsSync(path.join(entry, 'case.json'))) out.push(readCase(entry, d));
  }
  return out;
}

// The text of the page's JSON data block. < and / are escaped, so no text of a case can end the block or match a
// placeholder of the shell; JSON.parse reads the same value.
function caseJSON(root) {
  return JSON.stringify(readCases(root)).replace(/[</]/g, (c) => (c === '<' ? '\\u003c' : '\\/'));
}

module.exports = { readCases, caseJSON };
