'use strict';
// Scenario files for the CLI: reads the JSON and the traffic traces beside it, applies the document and trace rules
// and words the result. loadScenario(file, options) → {g, warn, diagnostics}; an unreadable input stops with Fail.
// loadMeasured is the same reader for a command that runs or rewrites the scenario: a node it cannot read stops it too.
// While a recipe is wanted, track(list) records every input file this process reads: its role, its absolute path and
// the SHA-256 of the very bytes the reader got, so the fingerprint never comes from a second read. cli/recipe.js turns
// the paths into references within the input set.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { registry } = require('../nodes/index.js');
const { inspectDocument, userInputErrors } = require('../scenario/document.js');
const { parseTrace, alignTraceClock } = require('../scenario/trace.js');
const { msg, die } = require('./message.js');

const DROPPED_NODE = new Set(['invalid-node', 'unknown-type', 'missing-id', 'duplicate-id']);

let journal = null;
const track = (list) => { journal = list; };
// The text of file, read once. input = {role, variant?, scenario?, node?, reference?, base?} describes it in the list,
// scenario being the absolute path of the scenario a trace belongs to. reference is the path as another file names it:
// a trace path as its scenario holds it, or a case file name joined to the case directory base. The file's identity is
// kept beside it for the CLI. Throws what the read throws.
function readText(file, input, captureIdentity) {
  let id = null, bytes;
  if (captureIdentity) {
    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      id = { dev: stat.dev, ino: stat.ino };
      captureIdentity(id);
      bytes = fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  } else {
    if (journal) try { const st = fs.statSync(file); id = { dev: st.dev, ino: st.ino }; } catch (e) { /* the read reports it */ }
    bytes = fs.readFileSync(file);
  }
  if (journal) journal.push({ ...input, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), file: path.resolve(file), id });
  return bytes.toString('utf8');
}

function readJSON(file, input = { role: 'input' }, captureIdentity) {
  let txt; try { txt = readText(file, input, captureIdentity); } catch (e) { die(msg("Could not read file {0}", file), { code: 'file_unreadable', field: input.role }); }
  try { return JSON.parse(txt); } catch (e) { die(msg("{0}: invalid JSON ({1})", file, e.message), { code: 'invalid_json', field: input.role }); }
}

const rowProblem = (p) => msg("row {0}: {1}", p.row, p.reason);
function loadTrace(file, input) {
  const named = (code) => ({ code, field: 'trace', node: input.node });
  let txt; try { txt = readText(file, input); } catch (e) { die(msg("Could not read traffic trace {0}", file), named('trace_unreadable')); }
  try { return parseTrace(txt, file); } catch (e) {
    if (e.code === 'invalid-array') die(msg("{0}: invalid JSON array in traffic trace", file), named('trace_invalid'));
    if (e.code === 'invalid-line') die(msg("{0}, line {1}: invalid JSON", file, e.line), named('trace_invalid'));
    if (e.code === 'no-usable-rows') die(msg("{0}: no usable rows. Required fields are t (or ts), prompt_tokens and completion_tokens", file) + (e.firstProblem ? '. ' + rowProblem(e.firstProblem) : ''), named('trace_invalid'));
    throw e;
  }
}

// A trace path is relative to the scenario file. The node keeps it in traceFile, so export writes the path back;
// trace holds the prepared rows, or null with noTraces. o.strict refuses the user input errors before reading a trace;
// o.explain words each of them for the check report. o.input describes the scenario file in the list of inputs.
function read(file, o) {
  const input = { role: 'scenario', ...o.input }, raw = readJSON(file, input); let g, diagnostics;
  if (o.validate) o.validate(raw);
  try { ({ graph: g, diagnostics } = inspectDocument(raw, registry)); } catch (e) { die(`${file}: ${e.message}`, { code: 'invalid_scenario', field: 'scenario' }); }
  const errors = userInputErrors(diagnostics), id = (d) => (d.nodeId != null ? d.nodeId : '—');
  if (o.strict && errors.length) die(errors.map((d) => msg("{0}: node \"{1}\" at {2} has type \"{3}\", which this build does not include. Run it with a build that includes this type, or remove the node.", file, id(d), d.path, d.type)).join('\n'), { code: 'unsupported_node_type', field: errors[0].path });
  const worded = diagnostics.filter((d) => d.message);
  const warn = worded.filter((d) => d.code !== 'event').map((d) => d.message).concat(worded.filter((d) => d.code === 'event').map((d) => d.message + '.'));
  const droppedNodes = diagnostics.filter((d) => DROPPED_NODE.has(d.code)).length, droppedEdges = diagnostics.filter((d) => d.code === 'dropped-edge').length;
  if (o.explain) for (const d of errors) warn.push(msg("Node \"{0}\" at {1} has type \"{2}\", which this build does not include. Commands that run or rewrite the scenario refuse this file.", id(d), d.path, d.type));
  if (droppedNodes) warn.push(msg("Dropped {0} nodes with unknown types or duplicate IDs", droppedNodes));
  if (droppedEdges) warn.push(msg("Dropped {0} edges due to missing nodes, cycles or disallowed connections", droppedEdges));
  for (const n of g.nodes) {
    if (!n.trace || typeof n.trace !== 'string') continue;
    n.traceFile = n.trace;
    if (o.noTraces) { n.trace = null; continue; }
    const tr = loadTrace(path.resolve(path.dirname(file), n.trace), { role: 'trace', scenario: path.resolve(file), reference: n.trace, node: n.id, ...(input.variant ? { variant: input.variant } : {}) });
    n.trace = tr.rows;
    if (tr.skipped) warn.push(msg("{0}: skipped {1} invalid rows. First problem at {2}", n.traceFile, tr.skipped, rowProblem(tr.firstProblem)));
  }
  alignTraceClock(g);
  return { g, warn, diagnostics };
}
const loadScenario = (file, o = {}) => { const { g, warn } = read(file, { noTraces: o.noTraces }); return { g, warn }; };
// For run, compare, sweep, capacity, backtest, calibrate --apply and the case commands: no number and no write
// from a scenario that lost a node.
const loadMeasured = (file, o = {}) => { const { g, warn } = read(file, { noTraces: o.noTraces, strict: true, input: o.input, validate: o.validate }); return { g, warn }; };
// For check: the same report as loadScenario, with a line naming each node the measuring commands refuse.
const checkScenario = (file) => read(file, { explain: true });

module.exports = { loadScenario, loadMeasured, checkScenario, readJSON, track };
