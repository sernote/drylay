'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { template, sanitize, exportScenario } = require('../types.js');
const share = require('../ui/share.js');

test('a shared scenario round-trips in the editor, including Unicode, traces and events', async () => {
  const g = template('gateway', 'v');
  g.nodes[0].name = 'Команда Ω 🧪';
  g.nodes[0].trace = [{ t: 0, prompt: 100, out: 10, shared: 20, prefix: 'π' }];
  g.events = [{ t: 120, do: 'kill', node: 'n4' }];
  g.cfg.traceClock = 'shared';
  const snapshot = exportScenario(g);
  const fragment = await share.encode(snapshot);
  assert.match(fragment, /^#s=1[jg]\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(exportScenario(sanitize(await share.decode(fragment))), snapshot);
});

test('plain links work without compression APIs and support an empty canvas', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'CompressionStream');
  Object.defineProperty(globalThis, 'CompressionStream', { configurable: true, value: undefined });
  try {
    const graph = { nodes: [], edges: [] };
    const fragment = await share.encode(graph);
    assert.match(fragment, /^#s=1j\./);
    assert.deepEqual(await share.decode(fragment), graph);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'CompressionStream', descriptor);
    else delete globalThis.CompressionStream;
  }
});

test('unknown, invalid and oversized links fail before applying a scenario', async () => {
  assert.equal(await share.decode('#section'), null);
  await assert.rejects(share.decode('#s=2j.e30'), /version|верси/);
  for (const hash of ['#s=', '#s=1j.??', '#s=1j.e30', '#s=1g.YQ']) {
    await assert.rejects(share.decode(hash), /invalid|повреждена/);
  }
  await assert.rejects(share.encode({ nodes: [], edges: [], note: 'x'.repeat(1024 * 1024) }), /large|больш/);
});


test('graph size limits apply before creating a link or handing it to the editor', async () => {
  const graph = { nodes: Array.from({ length: 257 }, (_, n) => ({ type: 'service', id: String(n) })), edges: [] };
  await assert.rejects(share.encode(graph), /large|больш/);
  const fragment = '#s=1j.' + Buffer.from(JSON.stringify(graph)).toString('base64url');
  await assert.rejects(share.decode(fragment), /large|больш/);
});
