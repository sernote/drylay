/* Сверка загрузки реплик по интервалам: node test/replicas.js */
'use strict';
// These regressions assert the original Russian diagnostics verbatim.
process.env.DRYLAY_LANG = 'ru';
const path = require('path'), assert = require('assert');
const fs = require('fs'), os = require('os');
const { main, lastExit, resetExit } = require('../cli.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-rep-'));
const J = (...a) => JSON.parse(main([...a, '--json']));
const near = (x, want, tol, what) => assert(Math.abs(x - want) <= tol, `${what || ''}: ${x}, ожидали ${want} ± ${tol}`);
let n = 0, failed = 0;
const ok = (name, f) => {
  try { f(); n++; console.log('ok  ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message.split('\n')[0]); }
};

const WARMUP = 10, INTERVAL = 300;
// Два LLM-узла за роутером по кругу. Десять запросов приходят в первую секунду, во время разогрева,
// и делятся 5/5. Decode — 1 ток/с без просадки, таймаут 1800 с: при out = 2000 все десять помещаются
// в KV-пул по умолчанию (cacheK = 128) и заняты до конца двух окон, давая ровно 5/5. При out = 460
// запросы заканчиваются около 461 с, посреди второго окна (310–610 с), и во втором окне остаётся около 2,5/2,5.
function scenario({ ids = ['a', 'b'], out = 2000, basis = 'calibrated', requests = 10, dir = tmp() } = {}) {
  const trace = Array.from({ length: requests }, (_, i) => ({ t: 0.1 * (i + 1), prompt: 10, out, prefix: i }));
  const llm = (id, i) => ({ id, type: 'llm', name: 'LLM-' + (i + 1), x: 400, y: 100 * i,
    p: { maxSeqs: 32, queueMax: 64, decodeTps: 1, batchPenalty: 0, warmup: 0, sleepAfter: 0, prefillTps: 12000 } });
  const g = {
    dir: 'h', basis, cfg: { thr: 75 },
    nodes: [
      { id: 'src', type: 'source', name: 'Клиент', x: 0, y: 0, p: { rps: 0, timeout: 1800 }, ...(requests ? { trace } : {}) },
      { id: 'rt', type: 'router', name: 'Роутер', x: 200, y: 0, p: { strategy: 'rr', burst: false, failover: false } },
      ...ids.map(llm),
    ],
    edges: [{ from: 'src', to: 'rt' }, ...ids.map((id) => ({ from: 'rt', to: id }))],
  };
  const f = path.join(dir, 'scenario.json'); fs.writeFileSync(f, JSON.stringify(g)); return f;
}
function observed(windows, extra = {}, dir = tmp()) {
  const f = path.join(dir, 'observed.json');
  fs.writeFileSync(f, JSON.stringify({ replicas: { intervalSeconds: INTERVAL, windows }, ...extra })); return f;
}
const backtest = (sc, obs, ...extra) => J('backtest', sc, '--obs', obs, '--seeds', '1', '--warmup', String(WARMUP), ...extra);
const basisOf = (f) => JSON.parse(fs.readFileSync(f, 'utf8')).basis;
const row = (w, id) => w.rows.find((r) => r.id === id);

ok('факт 8/2 против модели 5/5: −3/+3, обе реплики худшие, ошибка 60 %, метки нет', () => {
  const sc = scenario(), obs = observed([{ a: 8, b: 2 }]);
  const r = backtest(sc, obs, '--mark');
  const w = r.replicas.windows[0];
  near(row(w, 'a').fact, 8, 0); near(row(w, 'a').model, 5, 1e-6, 'модель a'); near(row(w, 'a').diff, -3, 1e-6, 'a');
  near(row(w, 'b').model, 5, 1e-6, 'модель b'); near(row(w, 'b').diff, 3, 1e-6, 'b');
  assert.deepStrictEqual(w.worst.slice().sort(), ['a', 'b']);
  near(w.error, 0.6, 1e-6, 'ошибка окна');
  assert(/не ставлю/.test(r.mark), r.mark);
  assert.strictEqual(basisOf(sc), 'calibrated');
  const txt = main(['backtest', sc, '--obs', obs, '--seeds', '1', '--warmup', String(WARMUP)]);
  assert(/−3\.00/.test(txt) && /\+3\.00/.test(txt), txt);
  assert(/Худшие реплики: a, b/.test(txt), txt);
  assert(/60(\.0)? %/.test(txt), txt);
});
ok('окна идут одним прогоном: запросы из первого окна доживают во втором', () => {
  const r = backtest(scenario({ out: 460 }), observed([{ a: 5, b: 5 }, { a: 2.5, b: 2.5 }]));
  const [w1, w2] = r.replicas.windows;
  near(row(w1, 'a').model, 5, 1e-6, 'окно 1'); near(row(w1, 'b').model, 5, 1e-6, 'окно 1');
  near(row(w2, 'a').model, 2.5, 0.1, 'окно 2'); near(row(w2, 'b').model, 2.5, 0.1, 'окно 2');
  assert.strictEqual(r.duration, 2 * INTERVAL, 'длину прогона задают окна');
});
ok('5/5 сходится: метка ставится только на откалиброванный сценарий', () => {
  const obs = observed([{ a: 5, b: 5 }, { a: 5, b: 5 }]);
  const good = scenario(), r = backtest(good, obs, '--mark');
  near(r.replicas.windows[1].error, 0, 1e-6); assert.strictEqual(basisOf(good), 'validated', r.mark);
  const raw = scenario({ basis: 'assumed' }); backtest(raw, obs, '--mark');
  assert.strictEqual(basisOf(raw), 'assumed');
});
ok('--mark сохраняет встроенную запись трафика: повторная сверка даёт те же числа', () => {
  const sc = scenario(), obs = observed([{ a: 5, b: 5 }, { a: 5, b: 5 }]);
  const before = JSON.parse(fs.readFileSync(sc, 'utf8')).nodes.find((x) => x.id === 'src').trace;
  const first = backtest(sc, obs, '--mark'); assert.strictEqual(basisOf(sc), 'validated', first.mark);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(sc, 'utf8')).nodes.find((x) => x.id === 'src').trace, before);
  assert.deepStrictEqual(backtest(sc, obs).replicas, first.replicas);
});
ok('метрики и окна проверяются вместе: плохой агрегат не даёт метку при точных окнах', () => {
  const sc = scenario(), r = backtest(sc, observed([{ a: 5, b: 5 }], { metrics: { tokPerSec: 1000 } }), '--mark');
  near(r.replicas.windows[0].error, 0, 1e-6); assert(r.worstError > 0.3);
  assert.strictEqual(basisOf(sc), 'calibrated');
});
ok('факт — простой, модель занята: отклонения в запросах без процентов, метки нет', () => {
  const sc = scenario(), r = backtest(sc, observed([{ a: 0, b: 0 }]), '--mark');
  const w = r.replicas.windows[0];
  assert.strictEqual(w.error, null); near(row(w, 'a').diff, 5, 1e-6); assert.strictEqual(w.ok, false);
  assert.strictEqual(basisOf(sc), 'calibrated');
  const txt = main(['backtest', sc, '--obs', observed([{ a: 0, b: 0 }]), '--seeds', '1', '--warmup', String(WARMUP)]);
  assert(/\+5\.00/.test(txt) && !/ошибка окна \d/.test(txt), txt);
});
ok('ровно 15 % и ровно 30 % — на своей стороне порога, несмотря на погрешность суммы slotT', () => {
  const at15 = observed([{ a: 5 / 1.15, b: 5 / 1.15 }]), at30 = observed([{ a: 5 / 1.3, b: 5 / 1.3 }]);
  const sc = scenario(), r = backtest(sc, at15, '--mark'), w = r.replicas.windows[0];
  near(w.error, 0.15, 1e-9); assert.strictEqual(w.ok, true); assert.strictEqual(w.verdict, 'сходится');
  assert(/в пределах 15 %/.test(r.verdict), r.verdict); assert.strictEqual(basisOf(sc), 'validated', r.mark);
  const q = backtest(scenario(), at30), v = q.replicas.windows[0];
  near(v.error, 0.3, 1e-9); assert.strictEqual(v.verdict, 'осторожно'); assert(/до 30 %/.test(q.verdict), q.verdict);
  assert(J('case', 'run', validatedCase([{ a: 5 / 1.15, b: 5 / 1.15 }])).ok, 'case check на границе 15 %');
  resetExit();
});
ok('общий вердикт при простое по факту и занятой модели говорит об этом, а не о процентах', () => {
  const sc = scenario(), obs = observed([{ a: 0, b: 0 }]);
  const r = backtest(sc, obs);
  assert(/простой/.test(r.verdict) && !/30 %/.test(r.verdict), r.verdict);
  const txt = main(['backtest', sc, '--obs', obs, '--seeds', '1', '--warmup', String(WARMUP)]);
  assert(!/Расхождение больше 30 %/.test(txt), txt);
});
ok('пустой пул с обеих сторон совпал', () => {
  const sc = scenario({ requests: 0 }), r = backtest(sc, observed([{ a: 0, b: 0 }]), '--mark');
  const w = r.replicas.windows[0];
  assert.strictEqual(w.error, null); assert.strictEqual(w.ok, true);
  assert.strictEqual(basisOf(sc), 'validated', r.mark);
});
ok('сравниваются только указанные узлы', () => {
  const r = backtest(scenario({ ids: ['a', 'b', 'c'] }), observed([{ a: 4 }]));
  const w = r.replicas.windows[0];
  assert.deepStrictEqual(w.rows.map((x) => x.id), ['a']); near(w.error, 0, 1e-6);
});
ok('любые допустимые id реплик, включая служебные имена объектов', () => {
  const ids = ['__proto__', 'constructor', 'a|b'], win = {};
  for (const id of ids) Object.defineProperty(win, id, { value: id === 'a|b' ? 3 : 4, enumerable: true });
  const sc = scenario({ ids, requests: 11 }), r = backtest(sc, observed([win]));
  const w = r.replicas.windows[0];
  assert.deepStrictEqual(w.rows.map((x) => x.id), ids);
  near(w.error, 0, 1e-6);
  const txt = main(['backtest', sc, '--obs', observed([win]), '--seeds', '1', '--warmup', String(WARMUP)]);
  assert(txt.includes('a\\|b'), 'вертикальная черта в id не ломает таблицу');
});
ok('ошибочные наблюдения — понятная ошибка до изменения файла', () => {
  const sc = scenario();
  const bad = [
    [{ replicas: { intervalSeconds: 300, windows: [] } }, /окон нет/],
    [{ replicas: { intervalSeconds: 300, windows: [{}] } }, /окно 1 пустое/],
    [{ replicas: { intervalSeconds: 300, windows: [[5]] } }, /окно 1/],
    [{ replicas: { intervalSeconds: 300, windows: [{ a: 5, x: 1 }] } }, /нет LLM-реплики «x»/],
    [{ replicas: { intervalSeconds: 300, windows: [{ rt: 1 }] } }, /нет LLM-реплики «rt»/],
    [{ replicas: { intervalSeconds: 300, windows: [{ a: -1 }] } }, /отрицательн|неотрицательн/],
    [{ replicas: { intervalSeconds: 300, windows: [{ a: '5' }] } }, /число/],
    [{ replicas: { intervalSeconds: 300, windows: [{ a: null }] } }, /число/],
    [{ replicas: { intervalSeconds: 0, windows: [{ a: 5 }] } }, /intervalSeconds/],
    [{ replicas: { intervalSeconds: -300, windows: [{ a: 5 }] } }, /intervalSeconds/],
    [{ replicas: { intervalSeconds: 0.005, windows: [{ a: 5 }] } }, /intervalSeconds/],
    [{ replicas: { intervalSeconds: '300', windows: [{ a: 5 }] } }, /intervalSeconds/],
    [{ replicas: { intervalSeconds: 1e308, windows: [{ a: 5 }, { a: 5 }] } }, /intervalSeconds|длин/],
    [{ replicas: { intervalSeconds: 300 } }, /windows/],
    [{ replicas: [] }, /replicas/],
    [{ replicas: null }, /replicas/],
    [{ duration: 500, replicas: { intervalSeconds: 300, windows: [{ a: 5 }, { a: 5 }] } }, /500.*600|600.*500/],
  ];
  for (const [o, re] of bad) {
    const f = path.join(tmp(), 'o.json'); fs.writeFileSync(f, JSON.stringify(o));
    assert.throws(() => main(['backtest', sc, '--obs', f, '--seeds', '1', '--mark']), re, JSON.stringify(o));
    assert.strictEqual(basisOf(sc), 'calibrated', JSON.stringify(o));
  }
  assert.throws(() => main(['backtest', sc, '--obs', observed([{ a: 5 }]), '--duration', '100', '--mark']), /100.*300|300.*100/);
  const own = path.join(tmp(), 'o.json');   // duration файла противоречит его же окнам — ошибка и при верном --duration
  fs.writeFileSync(own, JSON.stringify({ duration: 500, replicas: { intervalSeconds: 300, windows: [{ a: 5 }, { a: 5 }] } }));
  assert.throws(() => main(['backtest', sc, '--obs', own, '--duration', '600', '--mark']), /500.*600|600.*500/);
  assert.strictEqual(basisOf(sc), 'calibrated');
});
ok('большие конечные наблюдения дают измеримую ошибку и не разрешают метку', () => {
  const sc = scenario();
  const r = backtest(sc, observed([{ a: 1e308, b: 1e308 }]), '--mark');
  assert.strictEqual(r.replicas.windows[0].error, 1);
  assert.strictEqual(r.worstError, 1);
  assert.strictEqual(basisOf(sc), 'calibrated');
});
ok('явная длительность сверки совпадает с суммой окон до округления к шагу', () => {
  const sc = scenario();
  const obs = observed([{ a: 5 }]);
  assert.throws(() => backtest(sc, obs, '--duration', '300.004', '--mark'), /300\.004.*300/);
  assert.strictEqual(basisOf(sc), 'calibrated');
});
ok('средние по seed берутся до сравнения с фактом', () => {
  const R = require('../replicas.js');
  const mean = R.meanWindows([[[5, 5]], [[7, 3]]]);
  assert.deepStrictEqual(mean, [[6, 4]]);
  const rep = R.parseReplicas({ intervalSeconds: 1, windows: [{ a: 6, b: 4 }] }, new Set(['a', 'b']), 0.01);
  const w = R.compareWindows(rep, mean)[0];
  assert.strictEqual(w.error, 0); assert.strictEqual(w.ok, true);
});
ok('погрешность суммирования не сдвигает ровно 15 % и 30 % через порог', () => {
  const R = require('../replicas.js');
  for (const [limit, k] of [[0.15, 1.15], [0.3, 1.3]]) for (const m of [5 + 2e-12, 5, 5 - 2e-12]) {
    const rep = R.parseReplicas({ intervalSeconds: 1, windows: [{ a: 5 / k, b: 5 / k }] }, new Set(['a', 'b']), 0.01);
    const w = R.compareWindows(rep, [[m, m]])[0];
    assert.strictEqual(w.error, limit, `${limit} при модели ${m}`); assert.strictEqual(w.ok, limit === 0.15);
  }
});
ok('сотни тысяч окон и реплик: сравнение без переполнения стека', () => {
  const R = require('../replicas.js'), N = 200000, ids = Array.from({ length: N }, (_, i) => 'r' + i);
  const win = Object.fromEntries(ids.map((id) => [id, 1]));
  const rep = R.parseReplicas({ intervalSeconds: 1, windows: [win] }, new Set(ids), 0.01);
  const w = R.compareWindows(rep, [ids.map(() => 1)])[0];
  assert.strictEqual(w.error, 0); assert.strictEqual(w.worst.length, N);
  assert.strictEqual(R.worstScore(Array.from({ length: N }, (_, i) => ({ score: i === 7 ? 0.5 : 0 }))), 0.5);
});
ok('прежний отчёт backtest без окон не меняется', () => {
  const src = path.join(__dirname, '..', 'scenarios', 'gateway.json'), obs = path.join(__dirname, '..', 'examples', 'observed-window.json');
  const r = J('backtest', src, '--obs', obs, '--seeds', '1');
  assert.deepStrictEqual(Object.keys(r), ['command', 'scenario', 'obs', 'basis', 'duration', 'seeds', 'metrics', 'worstError', 'verdict', 'mark']);
  assert(!/реплик/i.test(main(['backtest', src, '--obs', obs, '--seeds', '1'])));
});
ok('синтетический пример окон читается', () => {
  const obs = path.join(__dirname, '..', 'examples', 'observed-replicas.json');
  const o = JSON.parse(fs.readFileSync(obs, 'utf8'));
  assert(o.replicas && o.replicas.windows.length >= 2 && o.replicas.intervalSeconds > 0);
});

ok('формат окон описан в schema, docs/SCHEMA.ru.md и справке', () => {
  const sch = main(['schema']);
  assert(/`replicas`: `\{ intervalSeconds, windows \}`/.test(sch) && /занятые слото-секунды/.test(sch), 'schema');
  assert.strictEqual(fs.readFileSync(path.join(__dirname, '..', 'docs', 'SCHEMA.ru.md'), 'utf8').trim(), sch.trim(), 'SCHEMA.ru.md совпадает с выводом schema');
  assert(/backtest.*replicas/.test(main(['help'])), 'help');
});

/* ---------- case check подтверждает «сверено» теми же окнами ---------- */
function validatedCase(windows, { node = '@llm', requests } = {}) {
  const d = tmp(); scenario({ basis: 'validated', dir: d, requests });
  fs.writeFileSync(path.join(d, 'node.json'), JSON.stringify({ decode: [{ concurrency: 1, tok_per_sec: 1 }, { concurrency: 4, tok_per_sec: 1 }] }));
  observed(windows, {}, d);
  fs.writeFileSync(path.join(d, 'case.json'), JSON.stringify({ title: 'Окна', question: 'Сходятся ли реплики?', scenario: 'scenario.json',
    run: { seeds: 1, warmup: String(WARMUP), duration: '30' }, calibration: { obs: 'node.json', node }, observed: 'observed.json' }));
  return d;
}
// Неподтверждённое основание проваливает кейс в обеих формах: case run и case check дают ok:false, причину и код 1.
function caseFails(d, what) {
  resetExit(); const r = J('case', 'run', d);
  assert.strictEqual(r.ok, false, what); assert(r.proof.length && r.proof.every((x) => typeof x === 'string' && x.length), what + ': ' + JSON.stringify(r.proof));
  assert.strictEqual(r.basis, 'validated', what); assert.strictEqual(lastExit(), 1, what);
  resetExit(); assert(/Итог: кейс НЕ держится/.test(main(['case', 'run', d])), what); assert.strictEqual(lastExit(), 1, what);
  const root = tmp(); fs.cpSync(d, path.join(root, 'c'), { recursive: true });
  resetExit(); const all = J('case', 'check', root);
  assert.strictEqual(all.ok, false, what); assert(all.cases[0].proof.length, what); assert.strictEqual(lastExit(), 1, what);
  resetExit(); assert(/- основание: /.test(main(['case', 'check', root])), what); assert.strictEqual(lastExit(), 1, what);
  resetExit();
  return r.proof;
}
const GOOD = [{ a: 5, b: 5 }, { a: 5, b: 5 }];
const put = (d, name, text) => fs.writeFileSync(path.join(d, name), text);
ok('case: пустые или непригодные калибровка и факт не подтверждают «сверено»', () => {
  let d = validatedCase(GOOD); put(d, 'node.json', '{}');
  assert(caseFails(d, 'пустая калибровка').some((x) => /decode|prefill/.test(x)));
  d = validatedCase(GOOD); put(d, 'observed.json', '{}');
  assert(caseFails(d, 'пустой факт').some((x) => /нет ни известных метрик, ни окон/.test(x)));
  d = validatedCase(GOOD); put(d, 'node.json', '{}'); put(d, 'observed.json', '{}');
  assert.strictEqual(caseFails(d, 'оба пустые').length, 2);
  d = validatedCase(GOOD); put(d, 'observed.json', '{"metrics":{"extra_guess":1}}');
  caseFails(d, 'неизвестная метрика');
  d = validatedCase(GOOD); put(d, 'node.json', '{"costHour":0}');
  caseFails(d, 'только настройка costHour');
});
ok('case: селектор калибровки без нод или без замеренного поля не подтверждает «сверено»', () => {
  assert(caseFails(validatedCase(GOOD, { node: 'LLM-9' }), 'нет такой ноды').some((x) => /LLM-9/.test(x)));
  assert(caseFails(validatedCase(GOOD, { node: '@router' }), 'у роутера нет decodeTps').some((x) => /У «Роутер» нет поля decodeTps/.test(x)));
});
ok('case: переполненное число факта не подтверждает «сверено» ни с окнами, ни без них', () => {
  for (const [what, text] of [['с окнами', `{"replicas":{"intervalSeconds":${INTERVAL},"windows":[{"a":5,"b":5}]},"metrics":{"tokPerSec":1e999}}`],
    ['плюс бесконечность', '{"metrics":{"tokPerSec":1e999}}'], ['минус бесконечность', '{"metrics":{"perHour":-1e999}}']]) {
    const d = validatedCase(GOOD); put(d, 'observed.json', text); caseFails(d, what);
  }
});
ok('case: простой по факту при занятой модели и превышенный порог не подтверждают «сверено»', () => {
  assert(caseFails(validatedCase([{ a: 5, b: 5 }, { a: 0, b: 0 }]), 'простой').some((x) => /по факту простой/.test(x)));
  assert(caseFails(validatedCase([{ a: 5, b: 5 }, { a: 8, b: 2 }]), 'порог').some((x) => /при пороге 15 %/.test(x)));
});
ok('case: верные окна, пустой пул с нулями и ручная правка калибруемого поля', () => {
  resetExit();
  assert(J('case', 'run', validatedCase(GOOD)).ok); assert.strictEqual(lastExit(), 0);
  const zero = J('case', 'run', validatedCase([{ a: 0, b: 0 }], { requests: 0 }));
  assert(zero.ok, JSON.stringify(zero.proof)); assert.strictEqual(lastExit(), 0);
  const d = validatedCase(GOOD), f = path.join(d, 'scenario.json'), g = JSON.parse(fs.readFileSync(f, 'utf8'));
  g.nodes.find((x) => x.id === 'a').p.decodeTps = 2; fs.writeFileSync(f, JSON.stringify(g));
  assert(caseFails(d, 'ручная правка').some((x) => /«LLM-1»\.decodeTps = 2, а замеры дают 1/.test(x)));
});
ok('backtest --mark: переполненный факт не ставит «сверено» и не меняет файл', () => {
  for (const text of [`{"replicas":{"intervalSeconds":${INTERVAL},"windows":[{"a":5,"b":5}]},"metrics":{"tokPerSec":1e999}}`,
    `{"replicas":{"intervalSeconds":${INTERVAL},"windows":[{"a":5,"b":5}]},"metrics":{"tokPerSec":-1e999}}`]) {
    const sc = scenario(), before = fs.readFileSync(sc), obs = path.join(tmp(), 'o.json'); fs.writeFileSync(obs, text);
    const r = backtest(sc, obs, '--mark');
    assert.strictEqual(r.worstError, null, text); assert(/не ставлю/.test(r.mark), r.mark);
    assert.deepStrictEqual(fs.readFileSync(sc), before, text);
  }
});
ok('backtest --mark без пригодного факта — ошибка входа, файл не меняется', () => {
  for (const text of ['{}', '{"metrics":{}}', '{"metrics":{"extra_guess":1}}', '{"metrics":{"ttft95":"0.1"}}']) {
    const sc = scenario(), before = fs.readFileSync(sc), obs = path.join(tmp(), 'o.json'); fs.writeFileSync(obs, text);
    assert.throws(() => main(['backtest', sc, '--obs', obs, '--seeds', '1', '--mark']), /известн/, text);
    assert.deepStrictEqual(fs.readFileSync(sc), before, text);
  }
});
ok('case check: окна факта подтверждают или опровергают «сверено»', () => {
  resetExit();
  const good = J('case', 'run', validatedCase([{ a: 5, b: 5 }, { a: 5, b: 5 }]));
  assert(good.ok, JSON.stringify(good.proof)); assert.strictEqual(lastExit(), 0);
  const bad = J('case', 'run', validatedCase([{ a: 8, b: 2 }, { a: 5, b: 5 }]));
  assert(!bad.ok && bad.proof.some((x) => /окн/.test(x)), JSON.stringify(bad.proof)); assert.strictEqual(lastExit(), 1);
  const root = tmp(); fs.cpSync(validatedCase([{ a: 8, b: 2 }]), path.join(root, 'c'), { recursive: true });
  resetExit(); assert.strictEqual(J('case', 'check', root).ok, false); assert.strictEqual(lastExit(), 1);
  const broken = J('case', 'run', validatedCase([{ a: 5, zz: 1 }]));
  assert(!broken.ok && broken.proof.some((x) => /zz/.test(x)), JSON.stringify(broken.proof));
  resetExit();
});
// Нагрузка реплики в окне — её занятые слото-секунды slotT × maxSeqs за окно, делённые на длину окна. Реплики разного
// размера: множитель свой у каждой. Тот же прогон в движке напрямую даёт те же числа до последнего бита.
ok('окно реплики — приращение slotT × maxSeqs за окно, у каждой реплики свой maxSeqs', () => {
  const dir = tmp(), sc = scenario({ out: 460, dir }), g = JSON.parse(fs.readFileSync(sc, 'utf8'));
  g.nodes[3].p.maxSeqs = 8; g.nodes[3].p.decodeTps = 2; fs.writeFileSync(sc, JSON.stringify(g));
  const r = backtest(sc, observed([{ a: 5, b: 5 }, { a: 2, b: 1 }], {}, dir));
  const { Sim, STEP } = require('../sim.js'), T = require('../types.js');
  const graph = T.sanitize(g), sim = new Sim(graph, 1), seqs = { a: 32, b: 8 };
  for (let i = 0; i < Math.round(WARMUP / STEP); i++) sim.step(STEP);
  sim.resetStats();
  let prev = ['a', 'b'].map((id) => sim.R(id).slotT * seqs[id]); const want = [];
  for (let w = 0; w < 2; w++) {
    for (let i = 0; i < Math.round(INTERVAL / STEP); i++) sim.step(STEP);
    const now = ['a', 'b'].map((id) => sim.R(id).slotT * seqs[id]);
    want.push(now.map((v, j) => (v - prev[j]) / INTERVAL)); prev = now;
  }
  assert.deepStrictEqual(r.replicas.windows.map((w) => [row(w, 'a').model, row(w, 'b').model]), want);
  assert(want[0][0] > 0 && want[0][1] > 0 && want[1][0] !== want[1][1], JSON.stringify(want));
});
if (failed) { console.log(`\nСверка реплик: упало ${failed}, прошло ${n}.`); process.exit(1); }
console.log(`\nСверка реплик: ${n} проверок.`);
