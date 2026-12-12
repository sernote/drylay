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

test('review --add-replica routes the GLM trace once and exports an actual alternative to the original', (t) => {
  const bare = 'cases/inferencex-glm5-decode/scenario.json';
  const args = [bare, '--add-replica', '--slo', 'e2e95<=19,okShare>=99.5'];
  assert.equal(ask([...args, '--link'], 2).error.code, 'trace_unavailable');
  const doc = JSON.parse(fs.readFileSync(bare));
  doc.nodes[0].trace = fs.readFileSync(path.join(path.dirname(bare), 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const inline = path.join(temp(t), 'embedded.json');
  fs.writeFileSync(inline, JSON.stringify(doc));
  const plan = JSON.parse(call([inline, ...args.slice(1), '--export-plan']));
  const forward = (graph, id) => graph.edges.filter((e) => e.from === id).map((e) => e.to);
  assert.deepEqual(forward(plan.a, 'source'), ['model']);
  const router = plan.b.nodes.find((n) => n.type === 'router');
  assert.equal(router.p.strategy, 'rr');
  assert.equal(router.p.failover, false);
  assert.deepEqual(forward(plan.b, 'source'), [router.id]);
  assert.deepEqual(forward(plan.b, router.id), plan.b.nodes.filter((n) => n.type === 'llm').map((n) => n.id));
  assert.equal(plan.b.basis, 'assumed');
  assert.deepEqual(plan.b.nodes[0].trace, plan.a.nodes[0].trace);
  const r = JSON.parse(call([...args, '--json']));
  const { a, b } = r.points[0];
  assert.ok(b.mean.e2e95 < a.mean.e2e95 * 1.1);
  assert.equal(b.mean.perHour, 2 * a.mean.perHour);
  assert.equal(b.mean.arr, a.mean.arr);
  const answer = ask(args);
  assert.ok(answer.recipe.argv.includes('--add-replica'));
  assert.equal(answer.recipe.variants[0].derive, undefined);
  assert.equal(answer.recipe.variants[1].derive, 'add-replica');
  assert.deepEqual(answer.recipe.variants[1].overrides, []);
  for (const [field, to] of Object.entries({ strategy: 'rr', burst: false, spill: false, failover: false })) {
    assert.ok(answer.result.changes.some((c) => c.node === router.id && c.field === field && c.to === to), field);
  }
  assert.equal(answer.result.omittedChanges, 0);
  const created = answer.result.changes.filter((c) => c.field === 'type').map((c) => c.to);
  assert.deepEqual(created, ['router', 'llm']);
  const out = path.join(temp(t), 'review.md');
  call([...args, '-o', out]);
  const note = fs.readFileSync(out, 'utf8');
  assert.equal(call(args), note);
  assert.ok(note.includes('model\\~2.type  ∅ → llm'));
  assert.ok(note.includes('model\\~router.calls') && note.includes('model\\~router.failover'));
  assert.ok(note.indexOf('model\\~2.type') < note.indexOf('model\\~router.spill'));
  assert.doesNotMatch(note, /more changes/);
  const shared = ask([...args, '--set', '@llm.costHour=12']);
  for (const v of shared.recipe.variants) assert.deepEqual(v.overrides, ['@llm.costHour=12']);
  assert.equal(shared.recipe.variants[1].derive, 'add-replica');
  assert.deepEqual(JSON.parse(call(shared.recipe.argv.slice(1), 0, path.resolve(path.dirname(bare)))), shared);
  assert.deepEqual(answer.warnings, []);
  assert.equal(answer.result.points[0].checks[0].mean, b.mean.e2e95);
  const routed = JSON.parse(call(['scenarios/gateway.json', '--add-replica', '--slo', 'arr>=1', '--export-plan']));
  assert.equal(routed.b.nodes.filter((n) => n.type === 'router').length, 1);
  assert.equal(routed.b.nodes.filter((n) => n.type === 'llm').length, 4);
  for (const flags of [[], ['--demo'], [bare, file], [bare, '--set-b', 'traffic=2']]) {
    assert.equal(ask([...flags, '--add-replica', '--slo', 'arr>=1'], 2).error.field, '--add-replica');
  }
  assert.equal(ask([file, '--set', '@router.strategy=standby', '--add-replica', '--slo', 'arr>=1'], 2).error.field, '--add-replica');
});

test('Markdown and agent-v1 both bound long change lists and account for every omission', () => {
  const args = ['scenarios/gateway.json', '--set-b', 'pool:@llm=12', '--slo', 'arr>=1', ...fast];
  const { result } = ask(args);
  const full = JSON.parse(call([...args, '--json']));
  const note = call(args);
  assert.equal(full.changes.length, 10);
  assert.deepEqual(result.changes, full.changes.slice(0, 8));
  assert.equal(result.omittedChanges, 2);
  assert.match(note, /\+2 more changes/);
  assert.ok(note.includes('n4\\~10.type') && !note.includes('n4\\~11.type'));
});

test('review keeps literal pool cloning visible as a serial call, including in agent-v1', () => {
  const args = ['cases/inferencex-glm5-decode/scenario.json', '--set-b', 'pool:@llm=2', '--slo', 'arr>=1'];
  const result = ask(args);
  assert.match(result.warnings.join(' '), /B.+in sequence/);
  assert.match(call(args, 0, root, 'ru'), /B.+последовательно/);
  const literal = JSON.parse(call([...args, '--json']));
  const { a, b } = literal.points[0];
  assert.ok(b.mean.e2e95 > a.mean.e2e95 * 1.9);
  assert.deepEqual(literal.warnings, result.warnings);
});

test('the bundled example produces a short actionable failure, a full record only when asked', (t) => {
  const dir = temp(t),
    report = path.join(dir, 'detail.json');
  const text = call(['--demo', '--report-file', report, ...agent], 1, dir);
  const answer = JSON.parse(text),
    full = JSON.parse(fs.readFileSync(report));
  assert.ok(Buffer.byteLength(text) < 6000, Buffer.byteLength(text));
  assert.equal(answer.operation, 'review');
  assert.equal(answer.status, 'failed');
  assert.deepEqual([answer.error.code, answer.error.seed, answer.error.load, answer.error.condition], ['slo_violated', 10, 1.5, 1]);
  assert.deepEqual(
    answer.result.points.map((p) => p.required),
    [false, true, true, false]
  );
  assert.deepEqual(answer.result.points[1].passed, [0, 5]);
  assert.deepEqual(answer.result.points[2].passed, [0, 0]);
  assert.deepEqual(answer.recipe.schedule, { loads: [1, 1.5], stress: [0.5, 2] });
  assert.ok(answer.recipe.variants.every((v) => !Object.hasOwn(v, 'derive')));
  assert.deepEqual(
    answer.recipe.inputs.map((x) => x.role),
    ['case', 'scenario']
  );
  assert.ok(answer.recipe.inputs.every((x) => /^[0-9a-f]{64}$/.test(x.sha256)));
  assert.ok(!text.includes(dir) && !text.includes(root) && !text.includes('"nodes"'));
  assert.ok(!('link' in answer.result));
  assert.deepEqual(full.result, answer.result);
  assert.equal(full.detail.points[1].b.runs[3].metrics.perHour.toFixed(2), '24.32');
  assert.equal(full.detail.points[2].b.runs[3].metrics.perHour.toFixed(2), '46.75');
  assert.equal(full.detail.points[1].b.runs[4].metrics.perHour.toFixed(2), '21.57');
  // Lock the guide's range, including the cheapest 1.5× run. A lone outlier would tell a different story.
  const range = full.detail.points.slice(1).map(({ a, b }) => {
    const costs = b.runs.map((r) => r.metrics.perHour);
    return [a.mean.ttft95, b.mean.ttft95, b.mean.perHour, Math.min(...costs), Math.max(...costs)].map((x) => x.toFixed(2));
  });
  assert.deepEqual(range, [
    ['2.58', '0.45', '19.28', '15.31', '24.32'],
    ['2.73', '0.55', '40.56', '36.28', '46.75'],
    ['2.97', '0.56', '74.62', '70.07', '83.23'],
  ]);
  assert.equal(full.detail.buildId, answer.recipe.build.buildId);
  assert.deepEqual(fs.readdirSync(dir), ['detail.json']);
});

test('the CLI takes the demo targets from the bundled case. The current load alone fits the budget', () => {
  const { reviewSlo } = require('../cases/gpu-burst-to-api/case.json');
  assert.equal(reviewSlo, 'ttft95<=1,perHour<=25,okShare>=99');
  assert.equal(JSON.parse(call(['--demo', '--export-plan'])).run.slo, reviewSlo);
  const current = ask(['--demo', '--loads', '1']);
  assert.equal(current.result.verdict, 'pass');
  assert.deepEqual(current.result.points.map((p) => p.passed), [[0, 5]]);
});

test('a plan replays as portable input. The verdict, if forged, is ignored', (t) => {
  const dir = temp(t),
    pathA = path.join(dir, 'a.json'),
    other = path.join(dir, 'other');
  fs.mkdirSync(other);
  call(['--demo', '--export-plan', '--loads', '1', '--slo', 'ttft95<=1,perHour<=20,okShare>=99', '-o', pathA]);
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
  assert.equal(ask(args).result.link, r.link, 'the agent can hand off the same comparison');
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
  const args = ['--demo', '--loads', '1', '--slo', 'ttft95<=1,perHour<=20,okShare>=99'];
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
    assert.match(text, lang === 'ru' ? /\$25\/ч.*1,5×/ : /\$25\/h.*1\.5×/);
    assert.doesNotMatch(text, /Two seeds miss|В двух прогонах/);
    assert.match(text, /1\.5.*1,5.*1×.*5×/);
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

test('an interactive review fits the terminal while pipes, files and agents keep their formats', (t) => {
  const dir = temp(t);
  const args = ['--demo', '--seed', '10', '--seeds', '1', '--loads', '1.5'];
  const terminal = (cols, lang, other = [], color = false) => {
    const r = spawnSync(
      process.execPath,
      [
        '-e',
        [
          'const cli = require("./cli.js");',
          'Object.defineProperties(process.stdout, {isTTY:{value:true}, columns:{value:' + cols + '}, hasColors:{value:()=>true}});',
          'console.log(cli.main(process.argv.slice(1))); process.exitCode=cli.lastExit();',
        ].join('\n'),
        'review',
        ...args,
        ...other,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, TERM: 'xterm-256color', DRYLAY_LANG: lang, NO_COLOR: color ? '' : '1' },
      }
    );
    assert.equal(r.status, 1, r.stderr);
    return r.stdout;
  };
  for (const [width, lang] of [
    [80, 'en'],
    [60, 'ru'],
    [44, 'en'],
  ]) {
    const screen = terminal(width, lang);
    assert.doesNotMatch(screen, /##|\x1b/);
    assert.match(screen, /46[.,]75/);
    assert.match(screen, /--loads 1\.5 --seed 10 --seeds 1/);
    assert.match(screen, /TTFT p95/);
    assert.match(screen, /0\/1/);
    for (const row of screen.split('\n')) assert.ok(row.length <= width, JSON.stringify(row));
  }
  assert.match(terminal(80, 'en', [], true), /\x1b\[/);
  assert.equal(JSON.parse(terminal(80, 'en', agent)).result.verdict, 'fail');
  const file = path.join(dir, 'change.md');
  terminal(80, 'en', ['-o', file]);
  assert.equal(fs.readFileSync(file, 'utf8'), call(args, 1));
  assert.match(fs.readFileSync(file, 'utf8'), /^## /);
});

test('a review language error is a single agent record even before normal argument parsing', () => {
  const r = spawnSync(process.execPath, [command, '--lang', 'invalid', 'review', '--demo', ...agent], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  const packet = JSON.parse(r.stdout);
  assert.equal(packet.error.code, 'invalid_language');
  assert.equal(r.stdout, JSON.stringify(packet) + '\n');
});

test('a missing goal gives an actionable flag and example instead of a raw value', () => {
  for (const lang of ['en', 'ru']) {
    const answer = ask([file, file, ...fast], 2, root, lang);
    assert.equal(answer.error.field, '--slo');
    assert.match(answer.error.message, /--slo.*ttft95/);
    assert.doesNotMatch(answer.error.message, /undefined/);
  }
});

test('replay options are accepted even when the load would normally print as an exponent', () => {
  const base = ['--demo', '--duration', '1', '--warmup', '0'];
  const note = call([...base, '--loads', '0.0000001', '--seeds', '1'], 3);
  const flags = note.match(/`(--loads [^`]+)`/)[1].split(' ');
  assert.equal(flags[1], '0.0000001');
  assert.equal(call([...base, ...flags], 3), note);
});

test('when a client lost requests, a system-wide success floor does not hide the scoped advice', () => {
  const options = [
    'cases/percentiles-keep-outcomes/scenario.json',
    '--set-b',
    'LLM-1.maxSeqs=1',
    '--set-b',
    'LLM-1.queueMax=0',
    '--duration',
    '60',
    '--warmup',
    '10',
    '--seeds',
    '1',
    '--slo',
  ];
  const global = 'ttft95<=100,okShare>=40';
  for (const lang of ['en', 'ru']) {
    const r = ask([...options, global], 0, root, lang);
    assert.equal(r.result.points[0].successDrop.client, 'n3');
    assert.match(r.warnings[0], /Chat.*source:n3\.okShare/);
    const scoped = ask([...options, global + ',source:Chat.okShare>=99'], 1, root, lang);
    assert.match(scoped.warnings[0], /Chat/);
    assert.doesNotMatch(scoped.warnings[0], /okShare/);
    assert.equal(scoped.error.condition, 2);
  }
});
