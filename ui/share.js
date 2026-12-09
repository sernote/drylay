'use strict';

// The fragment stays in the browser. Version and encoding are explicit so
// existing links can still be read when a future version changes the writer.
const DrylayShare = (() => {
  const maxBytes = 1024 * 1024;
  const maxChars = 128 * 1024;
  const locale = require('../i18n.js');
  const msg = (en, ru) => new Error(locale.t(en, ru));
  const tooLarge = () => msg('This scenario is too large for a link. Use JSON export.', 'Схема слишком большая для ссылки. Экспортируйте её в JSON.');
  const invalid = () => msg('This scenario link is incomplete or invalid.', 'Ссылка на схему неполная или повреждена.');

  // Links open automatically. Keep graph traversal and rendering bounded as well as bytes.
  // Larger diagrams can still be exchanged as JSON files.
  function graphCounts(graph) {
    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) throw invalid();
    let rows = 0;
    for (const node of graph.nodes) {
      if (Array.isArray(node?.trace)) rows += node.trace.length;
      if (rows > 32768) throw tooLarge();
    }
    return { nodes: graph.nodes.length, edges: graph.edges.length, events: graph.events?.length || 0, rows };
  }

  function checkGraph(graph) {
    const a = graphCounts(graph);
    let nodes = a.nodes, edges = a.edges, events = a.events, rows = a.rows;
    if (graph.ab && graph.ab.graphB !== undefined) {
      const b = graphCounts(graph.ab.graphB);
      nodes += b.nodes; edges += b.edges; events += b.events; rows += b.rows;
    }
    if (nodes > 256 || edges > 512 || events > 4096 || rows > 32768) throw tooLarge();
  }

  async function readBytes(stream, limit) {
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) { await reader.cancel(); throw tooLarge(); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  }

  async function encode(graph) {
    checkGraph(graph);
    let bytes = new TextEncoder().encode(JSON.stringify(graph));
    if (bytes.length > maxBytes) throw tooLarge();
    let encoding = 'j';
    if (typeof CompressionStream !== 'undefined') {
      const compressed = await readBytes(new Blob([bytes]).stream()
        .pipeThrough(new CompressionStream('gzip')), maxBytes + 1024);
      if (compressed.length < bytes.length) { bytes = compressed; encoding = 'g'; }
    }
    if (Math.ceil(bytes.length * 4 / 3) + 7 > maxChars) throw tooLarge();
    const parts = [];
    for (let i = 0; i < bytes.length; i += 8192) {
      parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
    }
    return '#s=1' + encoding + '.' + btoa(parts.join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // The link as the editor received it: {text, graph}, where text is the decoded JSON character for character, so a
  // scenario the editor refuses can still be copied as sent. null when the fragment is not a scenario link.
  async function read(hash) {
    if (!hash.startsWith('#s=')) return null;
    if (hash.length > maxChars) throw tooLarge();
    const version = /^#s=(\d+)[a-z]\./.exec(hash);
    if (version && version[1] !== '1') {
      throw msg('This link needs a different version of drylay. Open it in the latest simulator.', 'Для этой ссылки нужна другая версия drylay. Откройте её в последней версии симулятора.');
    }
    const match = /^#s=1([jg])\.([A-Za-z0-9_-]+)$/.exec(hash);
    if (!match) throw invalid();
    if (match[1] === 'g' && typeof DecompressionStream === 'undefined') {
      throw msg('Open this compressed link in a browser with gzip support.', 'Откройте сжатую ссылку в браузере с поддержкой gzip.');
    }
    let text, graph;
    try {
      const binary = atob(match[2].replace(/-/g, '+').replace(/_/g, '/'));
      let bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      if (match[1] === 'g') {
        bytes = await readBytes(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')), maxBytes);
      }
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      graph = JSON.parse(text);
    } catch { throw invalid(); }
    checkGraph(graph);
    return { text, graph };
  }
  async function decode(hash) {
    const link = await read(hash);
    return link && link.graph;
  }

  // The address a scenario link starts with. A served page links to itself: its origin and installation path, without
  // query or fragment. A page opened from disk links to the address of its edition, offlineShareBase. Without one it
  // has no address to give: null, and the scenario travels as JSON.
  function linkBase(href, offlineShareBase) {
    const url = new URL(href);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      url.search = ''; url.hash = '';
      return url.href;
    }
    return offlineShareBase || null;
  }

  return { encode, decode, read, linkBase };
})();
module.exports = DrylayShare;
