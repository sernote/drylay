'use strict';
// drylay share: the scenario link the browser editor reads, written by the command line. The fragment is the one
// ui/share.js writes and reads: #s=1j.<base64url JSON> or, when shorter, #s=1g.<base64url gzip of the JSON>, behind the
// address of an editor page. The editor refuses a link past its limits before it opens one, so the same limits apply
// here; test/share.js checks both writers against each other at every limit.
//   link(graph, base) → {href, embedded, traceFiles}; throws ShareError {reason, limit} when the scenario is too large
//   checkBase(text) → the address as a URL string, or null when it is not an absolute http(s) address without
//                     credentials, query or fragment
const zlib = require('zlib');

const LIMITS = Object.freeze({ nodes: 256, edges: 512, events: 4096, rows: 32768, bytes: 1024 * 1024, chars: 128 * 1024 });

class ShareError extends Error {
  constructor(reason, limit) { super(`${reason} over ${limit}`); this.reason = reason; this.limit = limit; }
}

function checkGraph(graph) {
  const b = graph.ab?.graphB;
  if (b) graph = { nodes: graph.nodes.concat(b.nodes), edges: graph.edges.concat(b.edges), events: (graph.events || []).concat(b.events || []) };
  if (graph.nodes.length > LIMITS.nodes) throw new ShareError('nodes', LIMITS.nodes);
  if (graph.edges.length > LIMITS.edges) throw new ShareError('edges', LIMITS.edges);
  if ((graph.events ? graph.events.length : 0) > LIMITS.events) throw new ShareError('events', LIMITS.events);
  const rows = graph.nodes.reduce((n, node) => n + (Array.isArray(node.trace) ? node.trace.length : 0), 0);
  if (rows > LIMITS.rows) throw new ShareError('rows', LIMITS.rows);
  return rows;
}

// graph is a scenario as exportScenario writes it. A trace file is a path in it: its requests are never read here.
function link(graph, base) {
  const embedded = checkGraph(graph);
  let bytes = Buffer.from(JSON.stringify(graph), 'utf8'), encoding = 'j';
  if (bytes.length > LIMITS.bytes) throw new ShareError('bytes', LIMITS.bytes);
  const compressed = zlib.gzipSync(bytes);
  if (compressed.length < bytes.length) { bytes = compressed; encoding = 'g'; }
  if (Math.ceil(bytes.length * 4 / 3) + 7 > LIMITS.chars) throw new ShareError('chars', LIMITS.chars);
  const url = new URL(base);
  url.hash = '#s=1' + encoding + '.' + bytes.toString('base64url');
  const traceFiles = graph.nodes.filter((n) => typeof n.trace === 'string').map((n) => ({ node: n, path: n.trace }));
  return { href: url.href, embedded, traceFiles };
}

function checkBase(text) {
  let url;
  try { url = new URL(text); } catch (e) { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(text)) return null;
  return url.href;
}

module.exports = { LIMITS, ShareError, link, checkBase };
