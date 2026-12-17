'use strict';
// A change review judges each observation, never a mean of percentiles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadMeasured } = require('../cli/load-scenario.js');
const { withSets } = require('../experiments/variants.js');
const { review, reviewSteps, transition } = require('../experiments/review.js');
const { makePlan, readPlan } = require('../review/portable.js');
const { parseGoals, parseLoads } = require('../experiments/review-plan.js');
const { runSeeds } = require('../experiments/run.js');

const example = () => loadMeasured('cases/gpu-burst-to-api/scenario.json').g;
const pair = (g = example()) => [g, withSets(g, ['@router.strategy=least'])];
const opts = { loads: [1], duration: 120, warmup: 0, seed: 7, seeds: 5, slo: 'ttft95<=1,perHour<=20' };
const short = { ...opts, duration: 30, seeds: 1, slo: 'arr>=1' };

test('every SLO has a readable name in both languages and the assumptions describe the traffic', () => {
  const i18n = require('../i18n.js'), { METRICS } = require('../metrics/catalog.js');
  const { label, assumptionsText } = require('../review/report.js');
  const side = {
    nodes: [{ id: 'chat', type: 'source', values: { profile: 'flat', rps: 2, prompt: 20, out: 5 } }],
    events: [{ id: 'chat', m: 'spike', t: 30, a: 20 }],
  };
  const old = i18n.lang;
  try {
    for (const lang of ['en', 'ru']) {
      i18n.set(lang);
      const keys = METRICS.filter((m) => m.slo).map((m) => m.key);
      assert.deepEqual(keys.filter((k) => !label(k) || label(k) === k), [], lang);
      assert.equal(new Set(keys.map(label)).size, keys.length, 'distinct goals have distinct names');
      const text = assumptionsText(side);
      if (lang === 'ru') {
        assert.match(label('hit'), /кэш/);
        const day = assumptionsText({ nodes: [{ ...side.nodes[0], values: { ...side.nodes[0].values, profile: 'day' } }],
          events: [{ id: 'chat', m: 'flag', a: ['bust', true], t: 5 }, { id: 'llm', m: 'setSlow', a: true, t: 9 }] });
        assert.match(day, /пик днём.*префикс.*замедление/);
        assert.doesNotMatch(day, /day|flag|setSlow/);
        assert.match(text, /ровн.*всплеск.*×3.*20/iu);
        assert.doesNotMatch(text, /flat|spike/);
      } else assert.match(text, /steady.*spike.*×3.*20/i);
    }
  } finally { i18n.set(old); }
});

test('replica routing splits every recorded request exactly once and preserves the original graph and evidence', () => {
  const { Sim, STEP } = require('../sim.js');
  const { addReplica } = require('../experiments/review-replicas.js');
  const a = loadMeasured('cases/inferencex-glm5-decode/scenario.json').g;
  const before = JSON.stringify(a);
  const counts = (g) => {
    const s = new Sim(g, 7);
    for (let i = 0; i < 102 / STEP; i++) s.step(STEP);
    return g.nodes.filter((n) => n.type === 'llm').map((n) => s.R(n.id).nIn);
  };
  const b = addReplica(a);
  assert.deepEqual(counts(a), [160]);
  assert.deepEqual(counts(withSets(a, ['pool:@llm=2'])), [160, 160]);
  assert.deepEqual(counts(b), [80, 80]);
  assert.throws(() => makePlan(a, b, short), (e) => e.code === 'trace_unavailable');
  // A user can choose to embed rows. A private file is never transferred automatically.
  const embedded = withSets(a, []);
  delete embedded.nodes[0].traceFile;
  assert.deepEqual(counts(readPlan(makePlan(embedded, addReplica(embedded), short)).b), [80, 80]);
  assert.equal(JSON.stringify(a), before);
  assert.equal(b.lowered, true);
  assert.deepEqual(addReplica(a), b);
  const third = addReplica(b);
  assert.equal(third.nodes.filter((n) => n.type === 'router').length, 1);
  assert.deepEqual(counts(third), [54, 53, 53]);
  const vertical = addReplica({ ...a, dir: 'v' });
  const models = vertical.nodes.filter((n) => n.type === 'llm');
  assert.ok(Math.abs(models[0].x - models[1].x) >= 180);
  assert.deepEqual(counts(vertical), [80, 80]);
});

test('automatic replication respects router strategies, mixed paths, graph limits and occupied IDs', () => {
  const { addReplica, replicaOptions } = require('../experiments/review-replicas.js');
  const bare = loadMeasured('cases/inferencex-glm5-decode/scenario.json').g;
  const routed = loadMeasured('scenarios/gateway.json').g;
  for (const strategy of ['least', 'affinity', 'rr']) {
    const a = withSets(routed, ['@router.strategy=' + strategy]);
    assert.equal(replicaOptions(a).shrink, true);
    assert.equal(addReplica(a).nodes.filter((n) => n.type === 'router').length, 1);
  }
  const mixed = withSets(routed, []);
  mixed.edges.at(-1).from = mixed.nodes[0].id;
  for (const g of [mixed, withSets(bare, ['pool:@llm=2']), withSets(routed, ['@router.strategy=standby']), withSets(routed, ['@router.strategy=cascade'])]) {
    assert.equal(replicaOptions(g).grow, false);
    assert.equal(replicaOptions(g).shrink, false);
    assert.throws(() => addReplica(g), (e) => e.field === '--add-replica');
  }
  const occupied = withSets(bare, []);
  occupied.nodes[0].id = occupied.edges[0].from = 'model~2';
  const result = addReplica(occupied);
  assert.equal(new Set(result.nodes.map((n) => n.id)).size, result.nodes.length);
  assert.equal(new Set(result.edges.map((e) => e.id)).size, result.edges.length);
  const named = withSets(bare, []);
  named.nodes[0].name = 'Router';
  const renamed = addReplica(named);
  assert.equal(new Set(renamed.nodes.map((n) => n.name)).size, renamed.nodes.length);
  const sparse = withSets(routed, []);
  sparse.nodes.filter((n) => n.type === 'llm').forEach((n,i) => { n.name = 'LLM-' + [1,2,4][i]; });
  const appended = addReplica(sparse);
  assert.equal(new Set(appended.nodes.map((n) => n.name)).size, appended.nodes.length);
  const big = withSets(bare, []);
  for (let i = 2; i < 1023; i++) big.nodes.push({ ...bare.nodes[0], id: 'client' + i });
  assert.equal(replicaOptions(big).grow, false);
  assert.throws(() => addReplica(big), (e) => e.field === '--add-replica');
});

test('direct routing preserves call order, cache affinity and support for shared pools', () => {
  const { callOrder } = require('../sim.js');
  const { addReplica, replicaOptions, serialCallers } = require('../experiments/review-replicas.js');
  const bare = loadMeasured('cases/inferencex-glm5-decode/scenario.json').g;
  const cached = withSets(bare, ['@llm.cacheK=50']);
  cached.nodes[0].trace = [{ t: 0, prompt: 100, out: 20, session: 'same' }];
  const affinity = addReplica(cached).nodes.find((n) => n.type === 'router');
  assert.equal(affinity.p.strategy, 'affinity');
  assert.equal(affinity.p.spill, true);
  assert.equal(replicaOptions(withSets(bare, ['@llm.sleepAfter=90'])).grow, false);
  const third = { id: 'nearby', name: 'Other', x: 560, y: 200, type: 'api', p: {} };
  const g = { ...bare, nodes: [...bare.nodes, third], edges: [...bare.edges, { id: 'extra', from: 'source', to: third.id }] };
  const b = addReplica(g);
  assert.equal(callOrder(b).kids.get('source')[1].to, third.id);
  assert.equal(new Set(b.nodes.map((n) => [n.x, n.y].join())).size, b.nodes.length);
  const shared = withSets(loadMeasured('scenarios/gateway.json').g, ['pool:@router=2']);
  const more = addReplica(shared);
  for (const router of shared.nodes.filter((n) => n.type === 'router')) {
    assert.equal(more.edges.filter((e) => e.from === router.id).length, 4);
  }
  for (const type of ['source', 'gateway', 'agent', 'classifier', 'cache', 'tools', 'guardrails', 'embedder']) {
    const serial = withSets(bare, ['pool:@llm=2']);
    serial.nodes[0].type = type;
    assert.deepEqual(serialCallers(serial), [serial.nodes[0]], type);
  }
});

test('the cheaper-looking mean hides two budget misses and the exact seed is reproducible', () => {
  const [a, b] = pair();
  const x = review(a, b, opts);
  const point = x.points[0];
  assert.equal(x.verdict, 'fail');
  assert.equal(point.b.passed, 3);
  assert.equal(point.a.passed, 0);
  assert.equal(point.b.mean.perHour.toFixed(2), '19.28');
  const budget = point.b.checks[1];
  assert.equal(budget.misses, 2);
  assert.equal(budget.seed, 10);
  assert.equal(budget.worst.toFixed(2), '24.32');
  assert.equal(budget.worst, runSeeds(b, { ...opts, seed: 10, seeds: 1 }).mean.perHour);
  assert.deepEqual(
    point.b.runs.filter((r) => r.violations.length).map((r) => r.seed),
    [10, 11]
  );
});

test('a broken baseline does not block a good candidate, and loads start from the original graphs', () => {
  const [a, b] = pair(),
    before = JSON.stringify([a, b]),
    progress = [];
  const x = review(a, b, { ...opts, loads: [0.5, 1], slo: 'ttft95<=1,perHour<=25' }, (p) => progress.push(p));
  assert.equal(x.verdict, 'pass');
  assert.equal(x.points[1].a.passed, 0);
  assert.equal(x.points[1].b.passed, 5);
  assert.equal(x.points[1].b.mean.ttft95, runSeeds(b, opts).mean.ttft95);
  assert.equal(JSON.stringify([a, b]), before);
  assert.equal(progress.at(-1).done, 20);
  assert.equal(progress.at(-1).total, 20);
});

test('typed limits reject bad data before running the simulator', () => {
  for (const s of ['', '0', '-1', '1,,2', '1,1.0', '1,0.5', 'Infinity', '2x', '1e100', '.'])
    assert.throws(() => parseLoads(s), { code: 'invalid_loads' }, s);
  for (const s of ['', 'ttft95<..', 'ttft95<=1.2.3', 'foo<5', 'okShare>=120%', 'ttft95<=2%', 'okShare>=Infinity', 'source:foo.peak<1'])
    assert.throws(() => parseGoals(s), { code: 'invalid_condition' }, s);
  assert.equal(parseGoals('okShare>=0.5%')[0].v, 0.005);
  assert.equal(parseGoals('okShare>=0.5')[0].v, 0.5);
  assert.equal(parseGoals('okShare>=99.5')[0].v, 0.995);
  for (const extra of [
    { seeds: 0 },
    { seed: 0 },
    { seeds: 1.5 },
    { duration: 0 },
    { warmup: -1 },
    { duration: 1e12 },
    { seed: NaN },
    { loads: [Infinity] },
  ]) {
    let called = false;
    assert.throws(() =>
      review(...pair(), { ...short, ...extra }, () => {
        called = true;
      })
    );
    assert.equal(called, false);
  }
});

test('stress points are informative, even when the candidate misses a target there', () => {
  const x = review(...pair(), { ...opts, stress: [0.5, 1.5], slo: 'ttft95<=1,perHour<=25' });
  assert.equal(x.verdict, 'pass');
  assert.deepEqual(
    x.points.map((p) => [p.load, p.required, p.transition]),
    [
      [0.5, false, 'fixed'],
      [1, true, 'fixed'],
      [1.5, false, 'both_fail'],
    ]
  );
  assert.equal(x.points[2].checks[1], 'both_fail');
  assert.equal(x.points[1].b.checks[1].margin, 25 - x.points[1].b.checks[1].worst);
  assert.deepEqual(
    [
      ['pass', 'pass'],
      ['fail', 'pass'],
      ['pass', 'fail'],
      ['fail', 'fail'],
      ['missing', 'fail'],
    ].map((p) => transition(...p, true)),
    ['both_pass', 'fixed', 'regression', 'both_fail', 'missing']
  );
});

test('a tiny sample, no client or cost alone never fabricates a pass', () => {
  const [a, b] = pair();
  const x = review(a, b, { ...short, duration: 0.01, slo: 'perHour<=500' });
  assert.equal(x.verdict, 'missing');
  assert.equal(x.points[0].b.checks[0].missing, 1);
  assert.equal(x.points[0].b.checks[0].margin, null);
  assert.throws(() => review({ ...a, nodes: [] }, b, short), { code: 'no_source' });
  assert.throws(() => review(a, b, { ...short, stress: [1] }), { code: 'invalid_loads' });
  assert.throws(() => review(a, b, { ...short, duration: 9e6 }), { code: 'review_limit' });
  assert.throws(() => review(a, b, { ...short, slo: 'source:typo.okShare>0' }), { code: 'unknown_source' });
});

test('structural matching, client targets and the effective branch order matter', () => {
  const [a, b] = pair();
  const x = review(a, b, { ...short, slo: 'source:c1.okShare>=99' });
  assert.equal(x.trafficMatched, true);
  assert.equal(x.verdict, 'pass');
  assert.deepEqual(x.changes, [{ node: 'r1', field: 'strategy', from: 'standby', to: 'least' }]);
  const moved = withSets(a, []);
  for (const n of moved.nodes) {
    n.x += 1024;
    n.y += 21;
  }
  assert.deepEqual(review(a, moved, short).changes, []);
  moved.nodes.find((n) => n.id === 'a1').y = -500;
  assert.equal(review(a, moved, short).changes[0].field, 'calls');
  for (const set of ['@source.out=128', '@source.prompt=777', 'traffic=0.5']) {
    const y = review(a, withSets(a, [set]), short);
    assert.equal(y.trafficMatched, false, set);
    assert.equal(y.points[0].transition, 'different_workloads');
    if (set !== 'traffic=0.5') assert.equal(y.points[0].a.mean.arr, y.points[0].b.mean.arr);
  }
  const other = withSets(a, []);
  other.nodes[0].id = 'somebody-else';
  other.edges[0].from = 'somebody-else';
  assert.throws(() => review(a, other, short), { code: 'invalid_event' });
  for (const e of other.events) if (e.node === 'c1') e.node = other.nodes[0].id;
  assert.ok(review(a, other, short).points[0].trafficReasons.includes('clients'));
  const spiked = withSets(a, []);
  spiked.events.push({ t: 2, do: 'spike', node: 'c1', sec: 2 });
  assert.ok(review(a, spiked, short).points[0].trafficReasons.includes('events'));
});

test('portable replay and chunked stepping reproduce every observation without carrying the verdict', () => {
  const [a, b] = pair();
  const run = { ...short, seeds: 2, loads: [0.75, 1], warmup: 2, duration: 12 };
  const spec = JSON.parse(JSON.stringify(makePlan(a, b, run, 'test-build')));
  assert.equal(spec.verdict, undefined);
  const restored = readPlan(spec);
  const job = reviewSteps(restored.a, restored.b, restored.run, 17);
  let next,
    chunks = 0;
  do {
    next = job.next();
    chunks++;
  } while (!next.done);
  assert.ok(chunks > 500);
  assert.deepEqual(next.value, review(a, b, run));
  assert.throws(() => readPlan({ ...spec, v: 2 }), { code: 'invalid_review' });
  spec.b.nodes[0].p.rps = '4rps';
  assert.throws(() => readPlan(spec), { code: 'invalid_scenario' });
});

test('trace multipliers change the window and evidence, not the original rows', () => {
  const g = example(),
    client = g.nodes[0];
  delete g.events;
  client.trace = [
    { t: 0, prompt: 50, out: 10, session: 'sensitive' },
    { t: 4, prompt: 40, out: 10 },
  ];
  g.basis = 'validated';
  const b = withSets(g, ['traffic=2']);
  const spec = makePlan(g, b, { ...short, loads: [0.5, 1], duration: null });
  const restored = readPlan(spec);
  const r = review(restored.a, restored.b, restored.run);
  assert.equal(r.trafficMatched, false);
  assert.deepEqual(
    r.points.map((p) => [p.a.duration, p.b.duration, p.a.basis, p.b.basis]),
    [
      [38, 34, 'assumed', 'assumed'],
      [34, 32, 'validated', 'assumed'],
    ]
  );
  assert.ok(!JSON.stringify(r).includes('sensitive'));
  assert.equal(client.trace[1].t, 4);
  assert.throws(() => makePlan({ ...g, nodes: [{ ...client, traceFile: 'raw.secret' }] }, b, short), { code: 'trace_unavailable' });
  assert.throws(() => readPlan({ ...spec, a: { ...spec.a, nodes: [{ ...client, trace: 'local.secret' }] } }), {
    code: 'trace_unavailable',
  });
});

test('a client name can move to a different source without changing the arrivals', () => {
  const a = withSets(example(), ['pool:@source=2']);
  const b = withSets(a, []);
  const client = b.nodes.find((n) => n.id === 'c1~2');
  [client.name, b.nodes[0].name] = [b.nodes[0].name, client.name];
  const r = review(a, b, { ...short, slo: 'source:Chat.arr>=1' });
  assert.equal(r.trafficMatched, false);
  assert.equal(r.points[0].transition, 'different_workloads');
  assert.ok(r.points[0].trafficReasons.includes('sourceTarget'));
  assert.deepEqual(r.conditions[0].sourceIds, { a: 'c1', b: 'c1~2' });
  assert.equal(review(a, b, { ...short, slo: 'source:c1.arr>=1' }).trafficMatched, true);
});

test('an equality on the strict side is a real regression even when its displayed margin is zero', () => {
  const [a, b] = pair();
  const options = { ...opts, seed: 10, seeds: 1 };
  const cost = review(a, b, options).points[0].b.mean.perHour;
  const exact = review(a, b, { ...options, slo: 'perHour<' + cost });
  assert.equal(exact.points[0].transition, 'regression');
  assert.equal(exact.verdict, 'fail');
  assert.equal(exact.points[0].b.checks[0].margin, 0);
  const incl = review(a, b, { ...options, slo: 'perHour<=' + cost });
  assert.equal(incl.points[0].transition, 'both_pass');
  assert.equal(incl.verdict, 'pass');
});

test('exact decimal percent thresholds use the same ratio as 999 successful requests in 1000', () => {
  const g = withSets(example(), ['@gateway.limit=999']);
  g.nodes = g.nodes.filter((n) => ['g1', 'a1', 'c1'].includes(n.id));
  g.edges = [
    { id: '1', from: 'c1', to: 'g1' },
    { id: '2', from: 'g1', to: 'a1' },
  ];
  g.events = [];
  g.nodes[0].trace = Array.from({ length: 1000 }, () => ({ t: 0, prompt: 1, out: 1 }));
  const p = review(g, g, { ...short, duration: 5, slo: 'okShare>=99.9,okShare<=99.9%,okShare>0.999,okShare<99.9%' }).points[0].b;
  assert.equal(p.runs[0].completed, 1000);
  assert.equal(p.runs[0].errors['429'], 1);
  assert.deepEqual(
    p.checks.map((c) => [c.status, c.margin]),
    [
      ['pass', 0],
      ['pass', 0],
      ['fail', 0],
      ['fail', 0],
    ]
  );
  for (let n = 1; n <= 10000; n++) assert.equal(parseGoals('okShare>=' + n / 100 + '%')[0].v, n / 10000);
});

test('a faster failing gateway does not get credit for fixing latency', () => {
  const { warnings, markdown } = require('../review/report.js');
  const g = example(),
    b = withSets(g, ['@gateway.limit=0.2']);
  const r = review(g, b, { ...opts, seeds: 3 });
  assert.equal(r.verdict, 'pass', 'only explicit conditions gate a custom experiment');
  const p = r.points[0];
  assert.equal(p.transition, 'success_drop');
  assert.equal(p.successDrop.a, 1);
  assert.ok(p.successDrop.b < 0.08);
  assert.match(warnings(r)[0], /[Ss]uccess.*100%.*%.*okShare/);
  assert.match(markdown(r).split('| Load')[0], /okShare/);
  const guarded = review(g, b, { ...opts, seeds: 3, slo: require('../cases/gpu-burst-to-api/case.json').reviewSlo });
  assert.equal(guarded.verdict, 'fail');
  assert.equal(guarded.points[0].b.checks[2].misses, 3);
});

test('headline highlights the tightest relative pass across all required targets, excluding stress', () => {
  const { focus } = require('../review/report.js');
  const r = review(...pair(), { ...opts, loads: [0.5, 1], stress: [2], slo: 'ttft95<=1,perHour<=25,okShare>=99' });
  const f = focus(r);
  assert.equal(r.verdict, 'pass');
  assert.equal(f.point.load, 1);
  assert.equal(f.condition.metric, 'perHour');
  assert.equal(f.check.seed, 10);
});

test('a small client can lose most requests even when the overall success rate barely changes', () => {
  const { cautions, markdown } = require('../review/report.js');
  const a = loadMeasured('cases/percentiles-keep-outcomes/scenario.json').g;
  const b = withSets(a, ['LLM-1.maxSeqs=1', 'LLM-1.queueMax=0']);
  const r = review(a, b, { ...short, seeds: 3, duration: 60, warmup: 10, slo: 'ttft95<=100' });
  const p = r.points[0];
  assert.equal(r.verdict, 'pass');
  assert.ok(Math.abs(p.a.mean.okShare - p.b.mean.okShare) < 0.01);
  assert.equal(p.transition, 'success_drop');
  assert.equal(p.successDrop.client, 'n3');
  assert.equal(p.successDrop.seed, 7);
  assert.equal(p.successDrop.a, 1);
  assert.ok(p.successDrop.b < 0.31);
  assert.match(cautions(r)[0], /Chat.*100%.*30\.25%.*okShare/);
  p.successDrop.client = '<i>c|d</i>';
  assert.doesNotMatch(markdown(r), /<i>|c\|d/);
});

test('review presets keep natural auto windows for trace and daily sources in pin, baseline and shared choices', () => {
  const prev = { document: globalThis.document, location: globalThis.location, history: globalThis.history };
  globalThis.document = { querySelectorAll: () => [], documentElement: { lang: 'en' } };
  globalThis.location = { href: 'https://drylay.tech/', protocol: 'https:' };
  globalThis.history = { state: null };
  try {
    const { choices } = require('../ui/review-presets.js');
    const { sanitize } = require('../types.js');
    const flat = example();
    delete flat.events;
    const withTrace = withSets(flat, []);
    withTrace.nodes[0].trace = [{ t: 0, prompt: 100, out: 10 }, { t: 600, prompt: 100, out: 10 }];
    const withDay = withSets(flat, ['@source.profile=day']);
    const cases = { copy: () => null, has: () => false, document: () => null };
    const makeCtx = (board, { baseline = null, pair = null } = {}) => ({
      session: { graph: board, baseline: baseline ? { graph: baseline } : null },
      cases,
      open: (doc) => sanitize(doc),
      caseInfo: null,
      pair,
    });
    const pick = (items, id) => { const x = items.find((i) => i.id === id); assert.ok(x, `choice ${id}`); return x.run; };

    // Flat synthetic A and B keep standard 120s/30s window.
    const flatItems = choices(makeCtx(flat, { baseline: flat }), flat, null);
    assert.deepEqual([pick(flatItems, 'pin').duration, pick(flatItems, 'pin').warmup, pick(flatItems, 'pin').stress], [120, 30, [0.5, 1.5, 2]]);
    assert.deepEqual([pick(flatItems, 'baseline').duration, pick(flatItems, 'baseline').warmup], [120, 30]);

    // Trace on A (pin/baseline) or on B (board) switches pin & baseline to automatic natural window.
    for (const [label, a, b] of [
      ['trace on A', withTrace, flat],
      ['trace on B', flat, withTrace],
      ['day on A', withDay, flat],
      ['day on B', flat, withDay],
    ]) {
      const items = choices(makeCtx(b, { baseline: a }), a, null);
      for (const id of ['pin', 'baseline']) {
        const r = pick(items, id);
        assert.deepEqual([r.duration, r.warmup, r.stress], [null, null, []], `${label} (${id})`);
      }
    }

    // Shared pair without pair.review checks sources of both A and B, including reviewIssue, edited board and fallback.
    const sharedTraceA = choices(makeCtx(flat, { pair: { baseDoc: withTrace, docB: flat, setA: [], setB: [], edited: false } }), null, null);
    assert.deepEqual([pick(sharedTraceA, 'shared').duration, pick(sharedTraceA, 'shared').warmup, pick(sharedTraceA, 'shared').stress], [null, null, []]);
    const sharedDayB = choices(makeCtx(flat, { pair: { baseDoc: flat, docB: null, setA: [], setB: ['@source.profile=day'], edited: false } }), null, null);
    assert.deepEqual([pick(sharedDayB, 'shared').duration, pick(sharedDayB, 'shared').warmup, pick(sharedDayB, 'shared').stress], [null, null, []]);
    const sharedEditedBoardTrace = choices(makeCtx(withTrace, { pair: { baseDoc: flat, docB: flat, reviewIssue: 'unsupported', setA: [], setB: [], edited: true } }), null, null);
    assert.deepEqual([pick(sharedEditedBoardTrace, 'shared').duration, pick(sharedEditedBoardTrace, 'shared').warmup, pick(sharedEditedBoardTrace, 'shared').stress], [null, null, []]);
    const sharedInvalidSetB = choices(makeCtx(flat, { pair: { baseDoc: flat, docB: null, setA: [], setB: ['@nosuch.profile=day'], edited: false } }), null, null);
    assert.deepEqual([pick(sharedInvalidSetB, 'shared').duration, pick(sharedInvalidSetB, 'shared').warmup], [120, 30]);
    // Explicit pair.review.run is preserved as-is.
    const explicitRun = { loads: [1], stress: [], slo: 'okShare>=99', seed: 1, seeds: 2, duration: 90, warmup: 10 };
    const sharedPlan = choices(makeCtx(withTrace, { pair: { baseDoc: withTrace, docB: withTrace, review: { run: explicitRun }, setA: [], setB: [], edited: false } }), null, null);
    assert.deepEqual(pick(sharedPlan, 'shared'), explicitRun);
  } finally {
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
  }
});
