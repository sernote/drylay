'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { spawnSync } = require('node:child_process');
const { fromLink } = require('../review/portable.js');
const { review } = require('../experiments/review.js');
const root = path.join(__dirname, '..');
const file = path.join(root, 'cases', 'gpu-burst-to-api', 'scenario.json');
const command = path.join(root, 'cli.js');
const agent = ['--format', 'agent-v1'];
const fast = ['--duration', '20', '--warmup', '0', '--seeds', '1', '--loads', '1'];
const change = ['--set-b', '@router.strategy=least', '--slo', 'arr>=1'];
function call(args, status = 0, cwd = root, lang = 'en') {
  const result = spawnSync(process.execPath, [command, 'review', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, DRYLAY_LANG: lang },
  });
  assert.equal(result.status, status, JSON.stringify(args) + '\n' + result.stderr + result.stdout.slice(0, 350));
  if (status !== 2) assert.equal(result.stderr, '');
  return result.stdout;
}
const ask = (args, ...rest) => JSON.parse(call([...args, ...agent], ...rest));
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the bundled example produces a short actionable failure, a full record only when asked', (t) => {
  const dir = temp(t),
    report = path.join(dir, 'detail.json');
  const text = call(['--demo', '--report-file', report, ...agent], 1, dir);
  const answer = JSON.parse(text),
    full = JSON.parse(fs.readFileSync(report));
  assert.ok(Buffer.byteLength(text) < 6000, Buffer.byteLength(text));
  assert.equal(answer.operation, 'review');
  assert.equal(answer.status, 'failed');
  assert.deepEqual([answer.error.code, answer.error.seed, answer.error.load, answer.error.condition], ['slo_violated', 10, 1, 1]);
  assert.deepEqual(
    answer.result.points.map((p) => p.required),
    [false, true, false, false]
  );
  assert.deepEqual(answer.result.points[1].passed, [0, 3]);
  assert.deepEqual(answer.recipe.schedule, { loads: [1], stress: [0.5, 1.5, 2] });
  assert.deepEqual(
    answer.recipe.inputs.map((x) => x.role),
    ['case', 'scenario']
  );
  assert.ok(answer.recipe.inputs.every((x) => /^[0-9a-f]{64}$/.test(x.sha256)));
  assert.ok(!text.includes(dir) && !text.includes(root) && !text.includes('"nodes"'));
  assert.ok(!('link' in answer.result));
  assert.deepEqual(full.result, answer.result);
  assert.equal(full.detail.points[1].b.runs[3].metrics.perHour.toFixed(2), '24.32');
  assert.equal(full.detail.buildId, answer.recipe.build.buildId);
  assert.deepEqual(fs.readdirSync(dir), ['detail.json']);
});

test('a plan replays as portable input. The verdict, if forged, is ignored', (t) => {
  const dir = temp(t),
    pathA = path.join(dir, 'a.json'),
    other = path.join(dir, 'other');
  fs.mkdirSync(other);
  call(['--demo', '--export-plan', '--loads', '1', '-o', pathA]);
  const plan = JSON.parse(fs.readFileSync(pathA));
  assert.equal(plan.kind, 'drylay-review');
  assert.ok(!('verdict' in plan));
  fs.writeFileSync(pathA, JSON.stringify({ ...plan, verdict: 'pass' }));
  const first = ask(['--spec', pathA], 1);
  assert.equal(first.result.verdict, 'fail');
  assert.deepEqual(first.recipe.argv, ['review', '--spec', 'a.json', ...agent]);
  assert.deepEqual(
    first.recipe.variants.map((v) => v.scenario),
    ['a.json', 'a.json']
  );
  assert.equal(first.recipe.inputs.length, 1);
  fs.copyFileSync(pathA, path.join(other, first.recipe.inputs[0].ref));
  assert.deepEqual(JSON.parse(call(first.recipe.argv.slice(1), 1, other)), first);
  const rerun = ask(['--spec', pathA, '--seed', '10', '--seeds', '1'], 1);
  assert.equal(rerun.result.points[0].checks[1].worst, first.result.points[0].checks[1].worst);
  assert.equal(ask(['--spec', pathA, '--slo', 'perHour<=25,ttft95<=1']).result.verdict, 'pass');
});

test('browser link is opt-in and carries the plan, with the same per-seed numbers', () => {
  const args = [file, ...change, ...fast, '--link', '--base', 'https://example.org/tool/'];
  const r = JSON.parse(call([...args, '--json']));
  const url = new URL(r.link);
  assert.equal(url.origin + url.pathname, 'https://example.org/tool/');
  const compressed = url.hash.startsWith('#s=1g.');
  const bytes = Buffer.from(url.hash.slice(6), 'base64url');
  const doc = JSON.parse(compressed ? require('node:zlib').gunzipSync(bytes) : bytes);
  const plan = fromLink(doc);
  assert.equal(plan.buildId, r.buildId);
  assert.deepEqual(review(plan.a, plan.b, plan.run).points, r.points);
  assert.equal(ask([...args, '--base', 'https://example.org'], 2).error.code, 'duplicate_flag');
});

test('errors stay machine readable in both languages. Missing samples have their own exit', () => {
  const bad = [
    [[], 'scenario'],
    [[file, ...change, '--loads', '1,Infinity'], '--loads'],
    [[file, ...change, '--loads', '1', '--stress', '1'], '--stress'],
    [[file, ...change, '--seeds', '2.5'], '--seeds'],
    [['--demo', '--seed', '0'], '--seed'],
    [['--demo', '--slo', 'xxx>4'], '--slo'],
    [['--demo', '--slo', 'source:ghost.ttft95<5'], '--slo'],
    [['--demo', '--export-plan'], '--export-plan'],
    [[file, ...change, '--event', '2:kill:invalid'], '--event'],
    [['--demo', '--set-b', '@bad.foo=1'], '--set-b'],
    [['--demo', '--base', 'file:///tmp'], '--base'],
    [['--demo', '--duration', '999d'], 'run'],
  ];
  for (const [args, field] of bad) {
    const a = ask(args, 2),
      b = ask(args, 2, root, 'ru');
    assert.equal(a.error.field, field);
    assert.equal(b.error.code, a.error.code);
    assert.equal(b.status, 'error');
    assert.ok(/[а-я]/i.test(b.error.message), JSON.stringify(b.error));
  }
  const x = ask(['--demo', '--loads', '1', '--duration', '0.01', '--seeds', '1'], 3);
  assert.equal(x.error.code, 'missing_metric');
  assert.equal(x.result.verdict, 'missing');
  assert.equal(x.result.points[0].checks[0].margin, null);
});

test('plain and agent outputs protect trace bytes, specs and scenarios even via hard links', (t) => {
  const dir = temp(t),
    f = (name) => path.join(dir, name);
  const doc = JSON.parse(fs.readFileSync(file));
  delete doc.events;
  doc.nodes[0].trace = 'local.jsonl';
  fs.writeFileSync(f('local.jsonl'), '{"t":0,"prompt_tokens":44,"completion_tokens":10,"session":"keep-it-local"}\n');
  fs.writeFileSync(f('a.json'), JSON.stringify(doc));
  fs.linkSync(f('local.jsonl'), f('alias'));
  const args = [f('a.json'), ...change, ...fast];
  const text = call([...args, ...agent]);
  assert.ok(!text.includes('keep-it-local') && !text.includes(dir));
  assert.equal(ask([...args, '--link'], 2).error.code, 'trace_unavailable');
  for (const name of ['alias', 'a.json']) {
    const before = fs.readFileSync(f(name));
    assert.equal(ask([...args, '--report-file', f(name)], 2).error.code, 'report_collision');
    call([...args, '--json', '-o', f(name)], 2);
    assert.deepEqual(fs.readFileSync(f(name)), before);
  }
  call([...args, '--export-plan', '-o', f('plan.json')], 2);
  assert.ok(!fs.existsSync(f('plan.json')));
  call(['--demo', '--export-plan', '-o', f('plan.json')]);
  const input = fs.readFileSync(f('plan.json'));
  call(['--spec', f('plan.json'), ...fast, '-o', f('plan.json')], 2);
  assert.deepEqual(fs.readFileSync(f('plan.json')), input);
});

test('the Markdown describes B, preserves units and shows the worst seed in either language', () => {
  const args = ['--demo', '--loads', '1'];
  const en = call(args, 1),
    ru = call(args, 1, root, 'ru');
  for (const s of [en, ru]) {
    assert.match(s, s === ru ? /seed 10 .*24,32.*4,32/ : /seed 10 .*24\.32.*4\.32/);
    assert.match(s, /3\/5/);
    assert.match(s, /TTFT p95/);
    assert.match(s, /r1.strategy.*standby → least/);
    assert.ok(!s.includes('#s='));
  }
  assert.match(en, /B misses/);
  assert.match(ru, /B не проходит/);
});

test('review refuses silent override repairs, including edits after a pool resize', () => {
  for (const [flag, spec] of [
    ['--set-b', '@llm.costHour='],
    ['--set-b', 'cfg.typo=9'],
    ['--set-b', '@llm.costHour=0x10'],
    ['--set-b', 'l1~2.maxSeqs=-1'],
    ['--set', 'cfg.thr=101'],
    ['--set', 'traffic=Infinity'],
    ['--event', '0:spike:c1:5:unexpected'],
    ['--event', '0:spike:c1:'],
    ['--event', '0:kill:l1:5'],
  ]) {
    const a = ask([file, ...fast, ...change, '--set-b', 'pool:@llm=2', flag, spec], 2);
    assert.equal(a.error.field, flag, spec);
  }
  const result = ask([file, ...fast, ...change, '--set', '@llm.costHour=2e-1', '--set-b', '@llm.costHour=0']);
  assert.equal(result.result.verdict, 'pass');
});

test('a malformed event or utilization target cannot disappear on a review input path', (t) => {
  const dir = temp(t),
    name = path.join(dir, 'input.json');
  const doc = JSON.parse(fs.readFileSync(file));
  const plan = JSON.parse(call(['--demo', '--export-plan', ...fast]));
  for (const edit of [
    { cfg: { thr: 999 } },
    { events: 'not a list' },
    { events: [{ t: 1, do: 'spkie', node: 'c1' }] },
    { events: [{ t: 0, do: 'spike', node: 'c1', sec: 0 }] },
    { events: [{ do: 'spike', node: 'c1' }] },
    { events: [{ t: null, do: 'spike', node: 'c1' }] },
    { events: [{ t: 1, do: 'kill', node: 'l1', sec: 1 }] },
  ]) {
    fs.writeFileSync(name, JSON.stringify({ ...doc, ...edit }));
    assert.equal(ask([file, name, ...fast, '--slo', 'arr>=1'], 2).error.field, 'b');
    fs.writeFileSync(name, JSON.stringify({ ...plan, a: { ...plan.a, ...edit } }));
    assert.equal(ask(['--spec', name], 2).error.field, 'a');
  }
});

test('review help is self-contained and names each accepted flag in either language', () => {
  const { OPERATIONS } = require('../cli/operations.js');
  const op = OPERATIONS.find((o) => o.name === 'review');
  for (const lang of ['en', 'ru']) {
    const text = call(['--help'], 0, root, lang);
    assert.match(text, /node cli\.js review --demo --export-plan -o review.json/);
    assert.match(text, /review --spec review.json --format agent-v1/);
    assert.match(text, /review A\.json B\.json --slo/);
    assert.match(text, lang === 'ru' ? /Коды выхода/ : /Exit codes/);
    for (const f of [...op.flags, ...op.agent.flags]) assert.ok(text.includes(f.flag), f.flag);
    assert.ok(!text.includes('case record') && !text.includes('--find'));
    const fromHelp = spawnSync(process.execPath, [command, 'help', 'review'], {
      encoding: 'utf8',
      env: { ...process.env, DRYLAY_LANG: lang },
    });
    assert.equal(fromHelp.stdout, text);
  }
});

test('an agent can stream one compact decision per invocation, including input errors', () => {
  for (const [args, code] of [
    [[file, ...fast, ...change], 0],
    [['--demo', ...fast, '--seed', '10', '--slo', 'arr<1'], 1],
    [['--demo', '--seed', '0'], 2],
    [['--demo', ...fast.slice(2), '--duration', '0.01'], 3],
  ]) {
    const answer = call([...args, ...agent], code);
    assert.equal(answer, JSON.stringify(JSON.parse(answer)) + '\n');
  }
});

test('agent reports a success collapse even if only successful latency is gated', () => {
  const result = ask([file, '--set-b', '@gateway.limit=0.001', '--slo', 'ttft95<=1', ...fast]);
  assert.equal(result.result.verdict, 'pass');
  assert.equal(result.result.points[0].transition, 'success_drop');
  assert.ok(result.result.points[0].successDrop.b < 0.1);
  assert.match(result.warnings[0], /okShare/);
  assert.match(ask(['--demo', '--set-b', 'cfg.thr=101'], 2).error.hint, /range/);
  assert.match(ask(['--demo', '--set-b', '@gateway.limit=0.2', ...fast], 1).error.hint, /replay/);
});
