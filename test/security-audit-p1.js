'use strict';
// Security audit Group 1 regressions (findings 1, 2, 7, 8, 9):
// wildcard ReDoS, synthetic prefix allocation, case-pack path containment,
// graph validation complexity & bounds, and pool expansion bounds.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { Sim, STEP } = require('../sim.js');
const i18n = require('../i18n.js');
const { registry } = require('../nodes/index.js');
const {
  inspectDocument,
  reaches,
  MAX_DOCUMENT_NODES,
  MAX_DOCUMENT_EDGES,
  MAX_DOCUMENT_EVENTS,
  MAX_DOCUMENT_TRACE_ROWS,
} = require('../scenario/document.js');
const {
  InputError,
  MAX_GRAPH_NODES,
  MAX_GRAPH_EDGES,
  maxPoolSize,
  selectNodes,
  setPool,
  withSets,
  projectPools,
} = require('../experiments/variants.js');
const { evaluateCase } = require('../experiments/cases.js');
const { readCases, caseJSON } = require('../ui/case-pack.js');
const { createCaseCatalog } = require('../ui/cases.js');
const { loadScenario } = require('../cli.js');
const { template, exportScenario } = require('../types.js');

const repo = path.join(__dirname, '..');
const cliFile = path.join(repo, 'cli.js');
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-sec-p1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (dir, rel, value) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 1));
  return file;
};
const runCli = (lang, ...args) => spawnSync(process.execPath, [cliFile, ...args], {
  cwd: repo,
  encoding: 'utf8',
  env: { ...process.env, DRYLAY_LANG: lang },
});

/* ---------- Finding 1: wildcard ReDoS in selectNodes ---------- */

test('selectNodes wildcard matching handles adversarial patterns in bounded time and keeps semantics', () => {
  const g = {
    nodes: [
      { id: '1', type: 'llm', name: 'a'.repeat(40) },
      { id: '2', type: 'llm', name: 'LLM-primary-1' },
      { id: '3', type: 'llm', name: 'LLM-secondary-2' },
      { id: '4', type: 'source', name: 'Client' },
    ],
  };
  assert.deepEqual(selectNodes(g, 'LLM*').map((n) => n.id), ['2', '3']);
  assert.deepEqual(selectNodes(g, '*primary*').map((n) => n.id), ['2']);
  assert.deepEqual(selectNodes(g, 'LLM-*-2').map((n) => n.id), ['3']);
  assert.deepEqual(selectNodes(g, '***').map((n) => n.id), ['1', '2', '3', '4']);
  assert.deepEqual(selectNodes(g, 'LLM*3'), []);
  // Newline parity with legacy RegExp .* without /s: * does not match \n or \r.
  assert.deepEqual(selectNodes({ nodes: [{ id: 'nl', type: 'llm', name: 'LLM\n2' }] }, 'LLM*'), []);
  assert.deepEqual(selectNodes({ nodes: [{ id: 'cr', type: 'llm', name: 'LLM\r2' }] }, 'LLM*'), []);

  const adversarial = '*a'.repeat(20) + '*b';
  const t0 = performance.now();
  const matched = selectNodes(g, adversarial);
  const elapsed = performance.now() - t0;
  assert.deepEqual(matched, []);
  assert.ok(elapsed < 100, `expected <100 ms, took ${elapsed.toFixed(1)} ms`);
});

/* ---------- Finding 2: bounded synthetic source prefixes ---------- */

test('source prefixes are clamped by schema and capped at allocation even if sanitize is bypassed', () => {
  const raw = {
    nodes: [
      { id: 's', type: 'source', name: 'Client', p: { rps: 100, prefixes: 1e9 } },
      { id: 'l', type: 'llm', name: 'LLM', p: {} },
    ],
    edges: [{ from: 's', to: 'l' }],
  };
  const { graph, diagnostics } = inspectDocument(raw, registry);
  assert.equal(graph.nodes[0].p.prefixes, 10000);
  assert.ok(diagnostics.some((d) => d.code === 'out-of-range' && d.path === '/nodes/0/p/prefixes'));

  // Bypass sanitize and force an extreme prefixes value directly on the graph passed to Sim.
  graph.nodes[0].p.prefixes = 1e9;
  const sim = new Sim(graph, 1);
  for (let i = 0; i < 20; i++) sim.step(STEP);
  const srcState = sim.R('s');
  assert.ok(srcState.prefixWeights instanceof Float64Array);
  assert.equal(srcState.prefixWeights.length, 10000);
});

/* ---------- Finding 7: case packaging containment ---------- */

function makePackRoot(t, caseObj, scenarioObj) {
  const root = temp(t);
  const slugDir = path.join(root, 'cases', 'sample');
  fs.mkdirSync(slugDir, { recursive: true });
  write(slugDir, 'case.json', caseObj);
  if (scenarioObj) write(slugDir, 'scenario.json', scenarioObj);
  return { root, slugDir };
}

test('case packaging rejects scenarios, traces and case directories outside the case root', (t) => {
  const baseDoc = exportScenario(template('gateway', 'h'));
  const secretDoc = JSON.parse(JSON.stringify(baseDoc));
  secretDoc.nodes[0].name = 'SECRET-PRIVATE-NODE';

  // 1. Valid in-case scenario and trace still pack cleanly.
  const okDoc = JSON.parse(JSON.stringify(baseDoc));
  okDoc.nodes[0].trace = 'traffic.jsonl';
  const ok = makePackRoot(t, { title: 'Ok', question: 'Q?' }, okDoc);
  write(ok.slugDir, 'traffic.jsonl', '{"t":0,"prompt_tokens":10,"completion_tokens":5}\n');
  const packed = readCases(ok.root);
  assert.equal(packed.length, 1);
  assert.equal(packed[0].scenario.nodes[0].trace.length, 1);

  // 2. Relative traversal in case.json scenario.
  const escScenario = makePackRoot(t, { title: 'T', question: 'Q?', scenario: '../../private/secret.json' }, null);
  write(escScenario.root, 'private/secret.json', secretDoc);
  assert.throws(() => readCases(escScenario.root), /outside the case directory/);

  // 3. Absolute path in case.json scenario.
  const absFile = write(escScenario.root, 'private/abs.json', secretDoc);
  const absScenario = makePackRoot(t, { title: 'T', question: 'Q?', scenario: absFile }, null);
  assert.throws(() => readCases(absScenario.root), /outside the case directory/);

  // 4. Symlinked scenario escaping the case directory.
  const symScenario = makePackRoot(t, { title: 'T', question: 'Q?', scenario: 'link.json' }, null);
  const outside = write(symScenario.root, 'private/secret.json', secretDoc);
  fs.symlinkSync(outside, path.join(symScenario.slugDir, 'link.json'));
  assert.throws(() => readCases(symScenario.root), /outside the case directory/);

  // 5. Relative traversal, absolute path, and escaping symlink in node.trace.
  for (const [label, setupTrace] of [
    ['relative', (r) => { write(r.root, 'private/secret.jsonl', '{"t":0,"prompt_tokens":10,"completion_tokens":5}\n'); return '../../private/secret.jsonl'; }],
    ['absolute', (r) => write(r.root, 'private/secret.jsonl', '{"t":0,"prompt_tokens":10,"completion_tokens":5}\n')],
    ['symlink', (r) => {
      const target = write(r.root, 'private/secret.jsonl', '{"t":0,"prompt_tokens":10,"completion_tokens":5}\n');
      fs.symlinkSync(target, path.join(r.slugDir, 'trace-link.jsonl'));
      return 'trace-link.jsonl';
    }],
  ]) {
    const doc = JSON.parse(JSON.stringify(baseDoc));
    const r = makePackRoot(t, { title: 'T', question: 'Q?' }, null);
    doc.nodes[0].trace = setupTrace(r);
    write(r.slugDir, 'scenario.json', doc);
    assert.throws(() => caseJSON(r.root), /outside the case directory/, `trace ${label}`);
  }

  // 6. Symlinked case directory escaping cases/.
  const symDirRoot = temp(t);
  fs.mkdirSync(path.join(symDirRoot, 'cases'), { recursive: true });
  const privCase = path.join(symDirRoot, 'private', 'secret-case');
  write(privCase, 'case.json', { title: 'Secret', question: 'Q?' });
  write(privCase, 'scenario.json', secretDoc);
  fs.symlinkSync(privCase, path.join(symDirRoot, 'cases', 'escaped'));
  assert.throws(() => readCases(symDirRoot), /outside the cases directory/);

  // 7. Standalone readCases(root) rejects a top-level cases/ symlink escaping root.
  const topSymRoot = temp(t);
  const externalCases = path.join(temp(t), 'ext-cases');
  write(path.join(externalCases, 'leak'), 'case.json', { title: 'Leak', question: 'Q?' });
  write(path.join(externalCases, 'leak'), 'scenario.json', secretDoc);
  fs.symlinkSync(externalCases, path.join(topSymRoot, 'cases'));
  assert.throws(() => readCases(topSymRoot), /outside the build root/);

  // 8. Numeric node ID trace substitution and nested scenario with relative trace inside the case dir.
  const nestedRoot = temp(t);
  const nestedCase = path.join(nestedRoot, 'cases', 'nested');
  write(nestedCase, 'case.json', { title: 'Nested', question: 'Q?', scenario: 'sub/scenario.json' });
  const nestedDoc = JSON.parse(JSON.stringify(baseDoc));
  nestedDoc.nodes[0].id = 1;
  nestedDoc.nodes[0].trace = 'trace.jsonl';
  nestedDoc.edges[0].from = 1;
  write(nestedCase, 'sub/scenario.json', nestedDoc);
  write(nestedCase, 'sub/trace.jsonl', '{"t":0,"prompt_tokens":10,"completion_tokens":5}\n');
  const [nestedPacked] = readCases(nestedRoot);
  assert.ok(Array.isArray(nestedPacked.scenario.nodes[0].trace), 'numeric node ID receives embedded trace rows');
  assert.equal(nestedPacked.scenario.nodes[0].trace.length, 1);
  assert.equal(createCaseCatalog([nestedPacked]).document('nested').nodes[0].trace.length, 1);

  // 9. File-backed trace exceeding MAX_DOCUMENT_TRACE_ROWS is rejected at packaging time.
  const bigTraceDoc = JSON.parse(JSON.stringify(baseDoc));
  bigTraceDoc.nodes[0].trace = 'big.jsonl';
  const bigTrace = makePackRoot(t, { title: 'Big trace', question: 'Q?' }, bigTraceDoc);
  write(bigTrace.slugDir, 'big.jsonl', '{"t":0,"prompt_tokens":10,"completion_tokens":5}\n'.repeat(MAX_DOCUMENT_TRACE_ROWS + 1));
  assert.throws(() => readCases(bigTrace.root), /exceed the limit/);
});

/* ---------- Finding 8: graph validation complexity & bounds ---------- */

test('inspectDocument enforces document size limits in both languages', (t) => {
  const prev = i18n.lang;
  t.after(() => i18n.set(prev));

  const tooManyNodes = { nodes: Array.from({ length: MAX_DOCUMENT_NODES + 1 }, (_, i) => ({ id: `n${i}`, type: 'service' })) };
  const tooManyEdges = { nodes: [{ id: 'a', type: 'service' }], edges: Array.from({ length: MAX_DOCUMENT_EDGES + 1 }, () => ({ from: 'a', to: 'a' })) };
  const tooManyEvents = { nodes: [{ id: 'a', type: 'service' }], events: Array.from({ length: MAX_DOCUMENT_EVENTS + 1 }, () => ({ t: 0, do: 'kill', node: 'a' })) };
  const tooManyTraceRows = {
    nodes: [{ id: 's', type: 'source', trace: new Array(MAX_DOCUMENT_TRACE_ROWS + 1).fill({ t: 0, prompt: 1, out: 1 }) }],
  };

  i18n.set('en');
  assert.throws(() => inspectDocument(tooManyNodes, registry), (e) => e.code === 'document_limit' && /nodes \(limit:/.test(e.message));
  assert.throws(() => inspectDocument(tooManyEdges, registry), (e) => e.code === 'document_limit' && /edges \(limit:/.test(e.message));
  assert.throws(() => inspectDocument(tooManyEvents, registry), (e) => e.code === 'document_limit' && /events \(limit:/.test(e.message));
  assert.throws(() => inspectDocument(tooManyTraceRows, registry), (e) => e.code === 'document_limit' && /Embedded traffic traces/.test(e.message));

  i18n.set('ru');
  assert.throws(() => inspectDocument(tooManyNodes, registry), (e) => e.code === 'document_limit' && /слишком много узлов/.test(e.message));
  assert.throws(() => inspectDocument(tooManyEdges, registry), (e) => e.code === 'document_limit' && /слишком много вызовов/.test(e.message));
  assert.throws(() => inspectDocument(tooManyEvents, registry), (e) => e.code === 'document_limit' && /слишком много событий/.test(e.message));
  assert.throws(() => inspectDocument(tooManyTraceRows, registry), (e) => e.code === 'document_limit' && /встроенных записях трафика/.test(e.message));
});

test('inspectDocument validates a dense DAG quickly and drops cycle/invalid edges in exact order', () => {
  const V = 200;
  const nodes = Array.from({ length: V }, (_, i) => ({ id: `n${i}`, type: 'service', name: `S${i}` }));
  const edges = [];
  // Build 3997 forward DAG edges (i < j), then a duplicate, a self-loop, and a cycle-closing back-edge.
  for (let i = 0; i < V && edges.length < 3997; i++) {
    for (let j = i + 1; j < V && edges.length < 3997; j++) {
      edges.push({ from: `n${i}`, to: `n${j}` });
    }
  }
  const dupIdx = edges.length;
  edges.push({ from: 'n0', to: 'n1' });
  const selfIdx = edges.length;
  edges.push({ from: 'n5', to: 'n5' });
  const cycleIdx = edges.length;
  edges.push({ from: 'n199', to: 'n0' });

  const t0 = performance.now();
  const { graph, diagnostics } = inspectDocument({ nodes, edges }, registry);
  const elapsed = performance.now() - t0;

  assert.equal(graph.edges.length, 3997);
  assert.deepEqual(
    diagnostics.filter((d) => d.code === 'dropped-edge').map((d) => d.path),
    [`/edges/${dupIdx}`, `/edges/${selfIdx}`, `/edges/${cycleIdx}`],
  );
  assert.ok(elapsed < 200, `expected <200 ms, took ${elapsed.toFixed(1)} ms`);

  // Standalone reaches() agrees on chains and non-paths.
  assert.equal(reaches(graph, 'n0', 'n199'), true);
  assert.equal(reaches(graph, 'n199', 'n0'), false);

  // Reference oracle equivalence across reverse/mixed insertion orders (forcing deep traversal).
  const refValidate = (ns, es) => {
    const accepted = [], dropped = [];
    const byId = new Map(ns.map((n) => [n.id, n]));
    const reach = (from, to) => {
      const seen = new Set([from]), st = [from];
      while (st.length) {
        const c = st.pop();
        if (c === to) return true;
        for (const e of accepted) if (e.from === c && !seen.has(e.to)) { seen.add(e.to); st.push(e.to); }
      }
      return false;
    };
    es.forEach((e, i) => {
      const a = byId.get(e.from), b = byId.get(e.to);
      if (!a || !b || e.from === e.to || b.type === 'source' || a.type === 'llm' || accepted.some((x) => x.from === e.from && x.to === e.to) || reach(e.to, e.from)) {
        dropped.push(`/edges/${i}`);
      } else accepted.push(e);
    });
    return { accepted: accepted.map((e) => `${e.from}->${e.to}`), dropped };
  };
  const chainNodes = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, type: 'service', name: `C${i}` }));
  const reverseEdges = [];
  for (let i = 10; i >= 0; i--) reverseEdges.push({ from: `c${i}`, to: `c${i + 1}` });
  reverseEdges.push({ from: 'c11', to: 'c0' }, { from: 'c8', to: 'c2' }, { from: 'c2', to: 'c8' }, { from: 'c5', to: 'c6' });
  const got = inspectDocument({ nodes: chainNodes, edges: reverseEdges }, registry);
  const want = refValidate(chainNodes, reverseEdges);
  assert.deepEqual(got.graph.edges.map((e) => `${e.from}->${e.to}`), want.accepted);
  assert.deepEqual(got.diagnostics.filter((d) => d.code === 'dropped-edge').map((d) => d.path), want.dropped);
});

/* ---------- Finding 9: pool expansion bounds ---------- */

test('setPool and withSets reject oversized or non-integer pool expansions before allocating', (t) => {
  const g = loadScenario(path.join(repo, 'scenarios', 'gateway.json')).g;

  assert.throws(
    () => withSets(g, ['pool:@llm=5000']),
    (e) => e instanceof InputError && e.code === 'pool_too_large' && e.details.maxNodes === MAX_GRAPH_NODES,
  );
  assert.throws(
    () => withSets(g, ['pool:@llm=1.5']),
    (e) => e instanceof InputError && e.code === 'pool_size',
  );
  assert.throws(
    () => setPool({ ...g, nodes: [...g.nodes], edges: [...g.edges] }, '@llm', Number.MAX_SAFE_INTEGER + 1),
    (e) => e instanceof InputError && e.code === 'pool_size',
  );

  // Edge-limit rejection: a node with 20 incident edges cloned 210 times exceeds MAX_GRAPH_EDGES (4096) even though nodes <= 1024.
  const fan = {
    dir: 'h',
    cfg: { thr: 75 },
    nodes: [
      { id: 'p0', type: 'llm', name: 'P-1', x: 0, y: 0, p: {} },
      ...Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, type: 'router', name: `R-${i}`, x: 0, y: 0, p: {} })),
    ],
    edges: Array.from({ length: 20 }, (_, i) => ({ id: `e${i}`, from: `r${i}`, to: 'p0' })),
  };
  assert.throws(
    () => setPool(fan, '@llm', 210),
    (e) => e instanceof InputError && e.code === 'pool_too_large' && e.details.maxEdges === MAX_GRAPH_EDGES,
  );
  assert.equal(fan.nodes.length, 21, 'no nodes were allocated before refusal');
  assert.equal(fan.edges.length, 20, 'no edges were allocated before refusal');

  // CLI reports localized errors in EN/RU and agent-v1 returns pool_too_large with a hint.
  const en = runCli('en', 'run', 'scenarios/gateway.json', '--set', 'pool:@llm=5000', '--duration', '10', '--seeds', '1');
  assert.equal(en.status, 2);
  assert.match(en.stderr, /limit: 1024 nodes, 4096 edges/);

  const ru = runCli('ru', 'run', 'scenarios/gateway.json', '--set', 'pool:@llm=5000', '--duration', '10', '--seeds', '1');
  assert.equal(ru.status, 2);
  assert.match(ru.stderr, /лимит: 1024 узлов, 4096 вызовов/);

  const agent = runCli('en', 'run', 'scenarios/gateway.json', '--set', 'pool:@llm=5000', '--duration', '10', '--seeds', '1', '--format', 'agent-v1');
  assert.equal(agent.status, 2);
  const parsed = JSON.parse(agent.stdout);
  assert.equal(parsed.error.code, 'pool_too_large');
  assert.ok(parsed.error.hint.length > 0);

  // Case packaging also refuses oversized pool expansion in BOTH variant A and variant B at build time.
  const packedCaseA = makePackRoot(
    t,
    { title: 'Big pool A', question: 'Q?', variants: { a: { label: 'A', set: ['pool:@llm=5000'] } } },
    exportScenario(template('gateway', 'h')),
  );
  assert.throws(() => readCases(packedCaseA.root), (e) => e instanceof InputError && e.code === 'pool_too_large');

  const packedCaseB = makePackRoot(
    t,
    { title: 'Big pool B', question: 'Q?', variants: { a: { label: 'A', set: [] }, b: { label: 'B', set: ['pool:@llm=5000'] } } },
    exportScenario(template('gateway', 'h')),
  );
  assert.throws(() => readCases(packedCaseB.root), (e) => e instanceof InputError && e.code === 'pool_too_large');

  // evaluateCase validates variant B before running variant A's seeds (even with a huge A duration).
  assert.throws(
    () => evaluateCase({
      case: { title: 'T', question: 'Q', claims: [] },
      graph: g,
      run: { duration: 1e7, warmup: 0, seed: 1, seeds: 100 },
      a: { set: [], events: [] },
      b: { set: ['pool:@llm=5000'], events: [] },
      calibration: null,
      observed: null,
    }),
    (e) => e instanceof InputError && e.code === 'pool_too_large',
  );

  // projectPools uses the same whole-number parser as applySet (4.5 does not grow pool to 4).
  const proj = projectPools(g, ['pool:@llm=4.5'], () => {});
  assert.equal(proj.nodes.filter((n) => n.type === 'llm').length, 3);

  // Exact-limit pool expansion succeeds at MAX_GRAPH_NODES, while +1 is refused.
  const exactMax = MAX_GRAPH_NODES - (g.nodes.length - 3);
  const atLimit = withSets(g, [`pool:@llm=${exactMax}`]);
  assert.equal(atLimit.nodes.length, MAX_GRAPH_NODES);
  assert.throws(() => withSets(g, [`pool:@llm=${exactMax + 1}`]), (e) => e instanceof InputError && e.code === 'pool_too_large');
});

test('capacity with --event on a high-fanout pool succeeds when small sizes pass and returns agent-v1 error if limit is hit', (t) => {
  const dir = temp(t);
  // 1 source -> 20 routers -> 1 LLM (20 incident edges on LLM: maxPoolSize is 204 < 256).
  const nodes = [
    { id: 's', type: 'source', name: 'Client', x: 0, y: 0, p: { rps: 2, prompt: 100, out: 20 } },
    ...Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, type: 'router', name: `R-${i}`, x: 200, y: i * 10, p: {} })),
    { id: 'l1', type: 'llm', name: 'LLM-1', x: 400, y: 0, p: {} },
  ];
  const edges = [
    ...Array.from({ length: 20 }, (_, i) => ({ from: 's', to: `r${i}` })),
    ...Array.from({ length: 20 }, (_, i) => ({ from: `r${i}`, to: 'l1' })),
  ];
  const scenFile = write(dir, 'fanout.json', { dir: 'h', basis: 'assumed', cfg: { thr: 75 }, nodes, edges });
  const loaded = loadScenario(scenFile).g;
  assert.ok(maxPoolSize(loaded, '@llm') < 256, `expected feasible max < 256, got ${maxPoolSize(loaded, '@llm')}`);

  // Feasible search with an event: must succeed cleanly without throwing on hypothetical pool.hi = 256.
  const ok = runCli(
    'en', 'capacity', scenFile, '--find', 'nodes', '--pool', '@llm',
    '--slo', 'perHour>=0', '--event', '5:kill:LLM-1',
    '--duration', '10', '--warmup', '0', '--seed', '1', '--seeds', '1',
    '--format', 'agent-v1',
  );
  assert.equal(ok.status, 0, ok.stderr);
  const okJson = JSON.parse(ok.stdout);
  assert.equal(okJson.status, 'ok');
  assert.equal(okJson.result.search.smallestPassing, 1);

  // Impossible SLO forces doubling past maxPoolSize -> clean agent-v1 pool_too_large error, not a stack trace.
  const hitLimit = runCli(
    'en', 'capacity', scenFile, '--find', 'nodes', '--pool', '@llm',
    '--slo', 'perHour<=0', '--event', '5:kill:LLM-1',
    '--duration', '10', '--warmup', '0', '--seed', '1', '--seeds', '1',
    '--format', 'agent-v1',
  );
  assert.equal(hitLimit.status, 2);
  const errJson = JSON.parse(hitLimit.stdout);
  assert.equal(errJson.status, 'error');
  assert.equal(errJson.error.code, 'pool_too_large');
});
