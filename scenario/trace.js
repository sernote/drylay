'use strict';
// Traffic traces kept in files next to a scenario: text → rows on the file's own clock, then one time origin for the
// file-backed sources of a graph. The caller reads the file and words the problems; a trace embedded in the scenario
// belongs to the document and keeps its time.
const { normalizeTraceRow } = require('./document.js');

const isPlainObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

// Field names of common request logs map onto t, prompt, out, prefix, session and shared. A numeric timestamp above
// 1e11 is in milliseconds, a string one is parsed as a date. File time may precede the epoch.
function fileTraceRow(row) {
  if (!isPlainObj(row)) return normalizeTraceRow(row, true);
  let t = row.t;
  if (t == null) {
    const stamp = row.ts ?? row.timestamp ?? row.time;
    if (typeof stamp === 'number') t = stamp > 1e11 ? stamp / 1000 : stamp;
    else if (typeof stamp === 'string') t = Date.parse(stamp) / 1000;
  }
  const entry = {
    t, prompt: row.prompt ?? row.prompt_tokens ?? row.input_tokens,
    out: row.out ?? row.completion_tokens ?? row.output_tokens,
  };
  const prefix = row.prefix ?? row.prefix_id ?? row.system_hash;
  if (prefix != null) entry.prefix = prefix;
  const session = row.session ?? row.session_id ?? row.conversation_id, shared = row.shared ?? row.shared_tokens;
  if (session != null) entry.session = session;
  if (shared != null) entry.shared = shared;
  return normalizeTraceRow(entry, true);
}

// A problem that stops the whole file. code: invalid-array, invalid-line (with line, counted from 1 including blank
// lines) or no-usable-rows (with firstProblem when a row was rejected). An empty JSON array is a valid empty trace.
function traceProblem(code, source, text, fields) {
  return Object.assign(new Error(text), { code, source }, fields);
}

// Text of a JSON array or of JSON lines → {rows sorted by time, skipped, firstProblem: {row, reason} | undefined}.
// row counts parsed requests from 1; reason is the localized row rule.
function parseTrace(text, sourceName) {
  const arrayFile = text.trimStart().startsWith('[');
  let rows;
  if (arrayFile) {
    try { rows = JSON.parse(text); } catch { throw traceProblem('invalid-array', sourceName, `${sourceName}: invalid JSON array`); }
  } else {
    rows = [];
    for (const [i, line] of text.split('\n').entries()) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { throw traceProblem('invalid-line', sourceName, `${sourceName}, line ${i + 1}: invalid JSON`, { line: i + 1 }); }
    }
  }
  const out = [];
  let skipped = 0, firstProblem;
  for (const [i, row] of rows.entries()) {
    const normalized = fileTraceRow(row);
    if (typeof normalized === 'string') {
      skipped++;
      if (!firstProblem) firstProblem = { row: i + 1, reason: normalized };
    } else out.push(normalized);
  }
  if (!out.length && (!arrayFile || rows.length)) throw traceProblem('no-usable-rows', sourceName, `${sourceName}: no usable rows`, firstProblem ? { firstProblem } : {});
  out.sort((a, b) => a.t - b.t);
  return { rows: out, skipped, firstProblem };
}

// Time origin of rows read from files (nodes with traceFile and sorted rows). cfg.traceClock = shared: the earliest
// timestamp across all files becomes zero; otherwise each file starts at its own first request.
function alignTraceClock(g) {
  const fromFile = g.nodes.filter((n) => n.traceFile && Array.isArray(n.trace) && n.trace.length);
  if (!fromFile.length) return;
  const shared = g.cfg.traceClock === 'shared';
  const common = Math.min(...fromFile.map((n) => n.trace[0].t));
  for (const n of fromFile) {
    const t0 = shared ? common : n.trace[0].t;
    for (const e of n.trace) e.t -= t0;
  }
}

// Sources whose requests are only a file path: the editor keeps the path but cannot read the file, and a CLI graph
// loaded with noTraces holds no rows. Reading the document keeps a trace on a client of the source family only, so
// the node carrying one is that client, whatever its type. [{nodeId, path}] in graph order; a measured run needs this
// list empty.
function unresolvedTraceSources(g) {
  return g.nodes.filter((n) => !Array.isArray(n.trace) && (typeof n.trace === 'string' || typeof n.traceFile === 'string'))
    .map((n) => ({ nodeId: n.id, path: typeof n.traceFile === 'string' ? n.traceFile : n.trace }));
}

module.exports = { parseTrace, alignTraceClock, unresolvedTraceSources };
