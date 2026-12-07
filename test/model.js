/* Проверки расчёта на мини-схемах с заранее посчитанным ответом: node test/model.js */
// These regressions assert the original Russian diagnostics verbatim.
process.env.DRYLAY_LANG = 'ru';
const assert = require('assert'), path = require('path');
const { Sim, STEP } = require('../sim.js');
const T = require('../types.js');
const { main } = require('../cli.js');
const S = (f) => path.join(__dirname, '..', 'scenarios', f);

let y = 0;
const N = (id, type, p = {}, extra = {}) => ({ id, type, name: id, x: 0, y: (y += 10), p: { ...T.defaults(type), ...p }, ...extra });
const G = (nodes, edges) => ({ dir: 'h', cfg: { thr: 75 }, nodes, edges: edges.map(([a, b], i) => ({ id: 'e' + i, from: a, to: b })) });
const tr = (rows) => rows.map((r) => ({ prefix: 0, shared: 0, ...r }));
function sim(g, o = {}) { const s = new Sim(g, o.seed || 7); if (o.plan) s.plan = o.plan; return s; }
const steps = (s, sec) => { for (let i = 0; i < Math.round(sec / STEP); i++) s.step(STEP); return s; };
const near = (a, b, eps, msg) => assert(Math.abs(a - b) <= eps, `${msg}: ${a}, ждали ${b} ± ${eps}`);

let n = 0; const ok = (name, f) => { f(); n++; console.log('ok  ' + name); };

ok('scenario import preserves Unicode names, finite coordinates and known actions', () => {
  for (const registry of [T.TYPES, T.EVENTS, T.BASIS]) assert.strictEqual(Object.getPrototypeOf(registry), null);
  const raw = { basis: 'unknown', nodes: [
    { id: 'блок-１', type: 'source', name: 'Модель 東京', x: -140.5, y: '85' },
    { id: '出口', type: 'llm', name: 'Ответ', x: 'Infinity' },
    { id: 'skip', type: 'unknown' },
  ], edges: [{ from: 'блок-１', to: '出口' }], events: [
    { t: 1, node: 'Модель 東京', do: 'spike' }, { t: 2, node: '出口', do: 'unknown' },
  ] };
  const g = T.sanitize(raw);
  assert.strictEqual(g.basis, 'assumed');
  assert.deepStrictEqual(g.nodes.map(({ id, name, x, y }) => [id, name, x, y]), [
    ['блок-１', 'Модель 東京', -140.5, 85], ['出口', 'Ответ', 0, 0],
  ]);
  assert.deepStrictEqual(T.exportScenario(g).edges, raw.edges);
  assert.deepStrictEqual(g.events, [raw.events[0]]);
  assert.deepStrictEqual(T.planOf(g), [{ t: 1, m: 'spike', id: 'блок-１', a: 30 }]);
});

/* ---------- агент ---------- */
for (const toolsFirst of [false, true]) {
  ok(`агент: инструмент вызывается между шагами, не на финальном (инструменты ${toolsFirst ? 'выше' : 'ниже'} модели)`, () => {
    y = 0;
    const src = N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 1000, out: 60 }]) }), a = N('a', 'agent', { steps: 3, stepOut: 10, toolTokens: 100, ms: 0 });
    const l = N('l', 'llm', { cacheK: 0 }), tl = N('tl', 'tools', { ms: 400, conc: 100 });
    const g = G(toolsFirst ? [src, a, tl, l] : [src, a, l, tl], [['s', 'a'], ['a', 'l'], ['a', 'tl']]);
    const s = steps(sim(g), 10), L = s.R('l');
    assert.strictEqual(L.nCalls, 3); assert.strictEqual(s.R('tl').nIn, 2);
    assert.strictEqual(L.tIn + L.tCached, 1000 + 1110 + 1220);   // контекст растёт на ответ модели и инструмента
    near(L.tOut, 10 + 10 + 60, 1e-6, 'токены ответа');
    assert.strictEqual(s.summary(75, true).ok, 1);
  });
}
ok('агент: при steps=3 две работы инструмента и три модели; TPOT — у финального ответа', () => {
  y = 0;
  const g = G([N('a', 'agent', { steps: 3, stepOut: 10, toolTokens: 100, ms: 0 }), N('tl', 'tools', { ms: 50, conc: 100 }), N('l', 'llm', { decodeTps: 100, cacheK: 0 })], [['a', 'tl'], ['a', 'l']]);
  const s = sim(g), req = { id: 1, src: 's', prefix: 0, prompt: 1000, shared: 0, out: 41, tpot: 3 }, fin = [];
  s.call('a', req, (ok, err) => fin.push([ok, err])); steps(s, 10);
  assert.deepStrictEqual(fin, [[true, undefined]]);
  assert.deepStrictEqual([s.R('tl').nIn, s.R('l').nCalls], [2, 3]);
  near(s.R('l').tOut, 10 + 10 + 41, 1e-6, 'токены ответа: два шага по stepOut и финальный ответ');
  near(req.tpot, 10, 1e-9, 'TPOT финального ответа при 100 ток/с');
  assert.deepStrictEqual([req.out, req.prompt, req.session], [41, 1220, 1]);
});
ok('агент: шаблон делает steps−1 вызовов инструмента на запрос', () => {
  const g = T.template('agent', 'h'), s = steps(sim(g), 300), ag = g.nodes.find((x) => x.type === 'agent'), tl = g.nodes.find((x) => x.type === 'tools');
  const okAgent = s.R(ag.id).nIn - s.R(ag.id).nErr, toolCalls = s.R(tl.id).nIn, k = ag.p.steps;
  assert(okAgent > 100, 'мало запросов');
  near(toolCalls / s.R(ag.id).nIn, (k - 1), 0.25, 'вызовов инструмента на запрос агента');
});

/* ---------- токены ответа и деньги по факту генерации ---------- */
ok('LLM: при таймауте учтены только сгенерированные токены', () => {
  for (const out of [1000, 5000]) {
    const g = G([N('s', 'source', { timeout: 1 }, { trace: tr([{ t: 0, prompt: 1, out }]) }), N('l', 'llm', { prefillTps: 100, decodeTps: 1 })], [['s', 'l']]);
    const r = steps(sim(g), 3).summary(75, true);
    assert.strictEqual(r.errs.timeout, 1);
    near(r.tokOut, 0.98, 0.02, `out=${out}: токенов ответа`);   // 1 мс сети, 10 мс prefill, дальше 1 ток/с до таймаута на 1 с
  }
});
const apiG = (p, src = {}) => G([N('s', 'source', { timeout: 1, ...src }, { trace: tr([{ t: 0, prompt: 10, out: 1000 }]) }),
  N('a', 'api', { ttftMs: 0, tps: 10, priceIn: 0, priceCached: 0, priceOut: 1e6, ...p })], [['s', 'a']]);
ok('API: отмена учитывается в момент таймаута, а не по исходной длине ответа', () => {
  const s = steps(sim(apiG({})), 1.05), r = s.R('a'), sm = s.summary(75, true);   // полный ответ шёл бы 100 с
  near(r.tOut, 9.99, 1e-6, 'токенов к отмене'); near(r.cost, 9.99, 1e-6, '$ за выход');
  assert.strictEqual(r.busy, 0); assert.strictEqual(r.gen.length, 0); assert.strictEqual(r.inflight, 0);
  near(sm.tokOut, 9.99, 1e-6, 'tokOut в итогах'); assert.strictEqual(sm.errs.timeout, 1);
});
ok('API: идущая генерация видна в итогах по окну, до конца ответа', () => {
  const s = steps(sim(apiG({}, { timeout: 600 })), 3);
  near(s.summary(75, true).tokOut, 29.89, 1e-6, 'tokOut через 3 с');   // запрос рождается на первом шаге (0,01 с), генерация с 0,011 с
  assert.strictEqual(s.R('a').gen.length, 1);
});
ok('API: отмена до первого токена освобождает вызов и не берёт плату за выход', () => {
  const s = steps(sim(apiG({ ttftMs: 3000 })), 1.2), r = s.R('a');
  assert.strictEqual(r.tOut, 0); assert.strictEqual(r.cost, 0); assert.strictEqual(r.busy, 0); assert.strictEqual(r.gen.length, 0);
  steps(s, 3); assert.strictEqual(r.tOut, 0); assert.strictEqual(s.summary(75, true).errs.timeout, 1);
});
ok('API: kill останавливает учёт на моменте падения; повторный kill работу не списывает', () => {
  const s = sim(apiG({}, { timeout: 600 }), { plan: [{ t: 2, m: 'kill', id: 'a' }, { t: 2.5, m: 'restore', id: 'a' }, { t: 3, m: 'kill', id: 'a' }] });
  steps(s, 2.005); const r = s.R('a'); near(r.tOut, 19.89, 1e-6, 'токенов к падению');
  steps(s, 5); near(r.tOut, 19.89, 1e-6, 'после второго kill'); assert.strictEqual(r.gen.length, 0);
  assert.strictEqual(s.summary(75, true).errs.down, 1);
});
ok('API: после отмены kill не списывает токены повторно', () => {
  const s = sim(apiG({}), { plan: [{ t: 2, m: 'kill', id: 'a' }] }); steps(s, 4);
  near(s.R('a').tOut, 9.99, 1e-6, 'токенов');
});
ok('API и LLM: граница разогрева делит генерацию, а не переносит её целиком', () => {
  const s = steps(sim(apiG({}, { timeout: 600 })), 2); s.resetStats(); steps(s, 1);
  near(s.summary(75, true).tokOut, 10, 0.011, 'API: токенов после сброса');
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr([{ t: 0, prompt: 1, out: 600 }]) }), N('l', 'llm', { decodeTps: 60 })], [['s', 'l']]);
  const s2 = steps(sim(g), 2); s2.resetStats(); steps(s2, 1);
  near(s2.summary(75, true).tokOut, 60, 1, 'LLM: токенов после сброса');
});

/* ---------- источник и внешний API: значения записаны на 61c079d, до переноса в nodes/source.js и nodes/api.js ---------- */
// Числа с плавающей точкой сверяем с допуском: важны значения, а не последний бит суммы.
const close = (a, b, msg) => {
  if (typeof b === 'number' && !Number.isInteger(b)) return near(a, b, 1e-9 * Math.max(1, Math.abs(b)), msg);
  if (b && typeof b === 'object') {
    assert.deepStrictEqual(Object.keys(a).sort(), Object.keys(b).sort(), msg);
    for (const k of Object.keys(b)) close(a[k], b[k], msg + '.' + k);
    return;
  }
  assert.strictEqual(a, b, msg);
};
// Каждый источник вызывает свой API с мгновенным первым токеном: время ответа зависит только от трафика своего источника.
const FAST_API = { ttftMs: 0, tps: 1e6, priceIn: 1, priceCached: 0.1, priceOut: 2 };
const SRC_S = { rps: 5, prompt: 200, out: 20, sharedPct: 50, prefixes: 5 };
const SRC_B = { rps: 7, prompt: 900, out: 60, sharedPct: 20, prefixes: 3, profile: 'day', nightPct: 40 };
function timeline(sources) {
  const nodes = [], edges = [];
  for (const [id, p] of sources) { nodes.push(N(id, 'source', p)); nodes.push(N('api-' + id, 'api', FAST_API)); edges.push([id, 'api-' + id]); }
  const s = sim(G(nodes, edges)), out = {};
  for (const [id] of sources) out[id] = [];
  for (let k = 0; k < 20; k++) { steps(s, 1); for (const [id] of sources) out[id].push(s.R(id).nIn); }
  for (const [id] of sources) { const a = s.R('api-' + id); out[id] = { nIn: out[id], prompt: a.tIn + a.tCached, tOut: a.tOut, cost: a.cost }; }
  return out;
}
const STREAM_S = { nIn: [4, 8, 14, 21, 30, 34, 39, 46, 51, 57, 63, 66, 71, 76, 81, 86, 94, 101, 108, 115], prompt: 22559, tOut: 2037.9999999765168, cost: 0.016734999999953037 };
const STREAM_B = { nIn: [4, 4, 7, 9, 11, 14, 19, 20, 26, 31, 31, 34, 38, 41, 42, 44, 46, 47, 53, 54], prompt: 47970, tOut: 4078.9999999884208, cost: 0.047865999999976844 };
ok('источник: у каждого свой поток трафика от seed и id — второй источник не сдвигает первый, тот же id повторяет поток', () => {
  close(timeline([['s', SRC_S]]), { s: STREAM_S }, 'один источник');
  close(timeline([['s', SRC_S], ['b', SRC_B]]), { s: STREAM_S, b: STREAM_B }, 'два источника');
  close(timeline([['b', SRC_B]]), { b: STREAM_B }, 'второй в одиночку');
});
ok('источник: запись трафика P0 на seed 1, 2, 3 за 120 с без прогрева — по 313 запросов', () => {
  const arr = [1, 2, 3].map((seed) => JSON.parse(main(['run', S('replay.json'), '--seed', String(seed), '--seeds', '1', '--duration', '120', '--warmup', '0', '--json'])).mean.arr);
  assert.deepStrictEqual(arr, [313, 313, 313]);
});
// Один запрос записи к медленному API: 100 токенов ответа по 10 ток/с, первый токен через 20 мс × lognormal общего потока.
const ONE_ROW = [{ t: 0, prompt: 100, out: 100, prefix: 'p', shared: 80, session: 's' }];
const SLOW_API = { ttftMs: 20, tps: 10, priceIn: 72, priceCached: 5, priceOut: 1000 };
function oneCall(src, seed, plan) {
  const g = T.sanitize({ nodes: [{ id: 's', type: 'source', name: 's', p: src, trace: ONE_ROW }, { id: 'a', type: 'api', name: 'a', p: SLOW_API }], edges: [{ from: 's', to: 'a' }] });
  return sim(g, { seed, plan });
}
const flowOf = (m) => ({ arr: m.arr, ok: m.ok, fail: m.fail, errs: m.errs, bArr: m.bArr, bOk: m.bOk, bFail: m.bFail, bWait: m.bWait, ttft50: m.ttft50, e2e50: m.e2e50, tokOut: m.tokOut, cost: m.cost });
// Таймаут 1,005 с истекает посреди шага: выход учитывается по момент таймаута, а не по конец шага.
const GEN_1S = { tokOut: 9.634528825261306, cost: 0.016834528825261295 }, CUT = { tokOut: 9.7845288252613, cost: 0.01698452882526129 };
const NONE = { ok: 0, fail: 0, errs: {}, bOk: 0, bFail: 0, bWait: null, ttft50: null, e2e50: null };
ok('источник: срочный запрос уходит по таймауту, пакетный по сроку посреди шага; с запасом времени оба завершаются один раз', () => {
  const flow = (src) => { const s = oneCall(src, 1), r = []; for (const t of [1, 0.05, 14.95]) { steps(s, t); r.push(flowOf(s.summary(75, true))); } return r; };
  const failed = (b) => ({ arr: 1, ...NONE, fail: 1, errs: { timeout: 1 }, bArr: b, bFail: b, ...CUT });
  close(flow({ timeout: 1.005 }), [{ arr: 1, ...NONE, bArr: 0, ...GEN_1S }, failed(0), failed(0)], 'срочный, таймаут 1,005 с');
  close(flow({ klass: 'batch', deadline: 1.005 }), [{ arr: 1, ...NONE, bArr: 1, ...GEN_1S }, failed(1), failed(1)], 'пакетный, срок 1,005 с');
  const running = (b) => ({ arr: 1, ...NONE, bArr: b, tokOut: 10.134528825261306, cost: 0.017334528825261295 });
  const done = { tokOut: 100, cost: 0.10719999999999852 }, e2e = 10.02654711747387;
  close(flow({ timeout: 60 }), [{ arr: 1, ...NONE, bArr: 0, ...GEN_1S }, running(0), { arr: 1, ...NONE, ok: 1, bArr: 0, ttft50: 0.026547117473870126, e2e50: e2e, ...done }], 'срочный, ответ');
  close(flow({ klass: 'batch', deadline: 60 }), [{ arr: 1, ...NONE, bArr: 1, ...GEN_1S }, running(1), { arr: 1, ...NONE, ok: 1, bArr: 1, bOk: 1, bWait: e2e, ...done }], 'пакетный, ответ');
});
// Генерацию API прерывают kill в 0,6 с (подъём в 3 с) и таймаут клиента в 1 с. Токены и деньги — по момент прерывания, дальше не растут.
const STOPPED = {
  1: { kill: [5.634528825261302, 0.012834528825261286], timeout: [9.734528825261298, 0.016934528825261287] },
  2: { kill: [5.71821093407527, 0.012918210934075252], timeout: [9.818210934075267, 0.017018210934075257] },
  3: { kill: [5.647928593693372, 0.012847928593693353], timeout: [9.74792859369337, 0.01694792859369336] },
};
ok('API: kill и таймаут клиента останавливают учёт токенов и стоимости; после нового хода времени они не растут', () => {
  for (const seed of [1, 2, 3]) {
    for (const mode of ['kill', 'timeout']) {
      const s = mode === 'kill' ? oneCall({ timeout: 60 }, seed, [{ m: 'kill', id: 'a', t: 0.6 }, { m: 'restore', id: 'a', t: 3 }]) : oneCall({ timeout: 1 }, seed);
      const at = () => { const r = s.R('a'), m = s.summary(75, true); return [r.tOut, r.cost, r.gen.length, r.busy, m.errs, m.fail]; };
      const [tOut, cost] = STOPPED[seed][mode], expected = [tOut, cost, 0, 0, { [mode === 'kill' ? 'down' : mode]: 1 }, 1];
      steps(s, 1.2); close(at(), expected, `seed ${seed}, ${mode}, сразу`);
      steps(s, 14.8); close(at(), expected, `seed ${seed}, ${mode}, через 16 с`);
    }
  }
});

/* ---------- деньги: $ за успешный запрос и точка безубыточности ---------- */
ok('$ за успешный запрос: расходы окна / успешные завершения окна; запрос в работе переживает сброс разогрева', () => {
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr([{ t: 0, prompt: 2e6, out: 1 }]) }), N('a', 'api', { ttftMs: 3000, priceIn: 0.5, priceOut: 0 })], [['s', 'a']]);
  const s = steps(sim(g), 1); near(s.summary(75, true).cost, 1, 1e-9, '$1 за вход списан до сброса');
  s.resetStats(); steps(s, 20); const sm = s.summary(75, true);
  assert.strictEqual(sm.arr, 0); assert.strictEqual(sm.ok, 1);   // пришёл до окна, завершился в окне
  assert.strictEqual(sm.cost, 0); assert.strictEqual(sm.perReq, 0);   // вход оплачен до окна: в расходы окна не попал
});
ok('точка безубыточности: оценка по пулу, цены первого внешнего API на схеме, его имя в итогах', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ t: i * 0.5, prompt: 1000, out: 50, shared: 800, prefix: 'sys' }));   // общий префикс: со второго вызова он из кэша
  const g = G([N('s', 'source', {}, { trace: rows }), N('r', 'router', { strategy: 'least', burst: true }), N('l', 'llm'),
    N('a1', 'api', { priceIn: 2, priceCached: 0.2, priceOut: 8 }, { name: 'Провайдер <A>' }), N('a2', 'api', { priceIn: 100 }, { name: 'Провайдер B' })], [['s', 'r'], ['r', 'l'], ['r', 'a1'], ['r', 'a2']]);
  const s = steps(sim(g), 30), r = s.R('l'), sm = s.summary(75, true), L = sm.even;
  assert(L, 'точка безубыточности посчитана'); assert(r.tCached > 0, 'часть промпта из кэша своей ноды');
  assert.strictEqual(L.apiName, 'Провайдер <A>'); assert.strictEqual(L.nApi, 2);
  near(L.apiCall, (r.tIn * 2 + r.tCached * 0.2 + r.tOut * 8) / 1e6 / r.nCalls, 1e-12, 'вызов через API: те же токены своих нод, та же доля из кэша');
  near(L.u, sm.util * r.cost / (r.nCalls * L.apiCall), 1e-9, 'u = загрузка × расходы на свои LLM / цена тех же токенов через API');
});

/* ---------- кэш префиксов: засчитывается сохранённая длина ---------- */
for (const type of ['llm', 'api']) {
  ok(`${type}: префикс с тем же id засчитывается на сохранённую длину, потом на более длинную`, () => {
    const rows = [{ t: 0, prompt: 10, out: 1, shared: 10, prefix: 'p' }, { t: 3, prompt: 1000, out: 1, shared: 1000, prefix: 'p' }, { t: 6, prompt: 1000, out: 1, shared: 1000, prefix: 'p' }];
    const g = G([N('s', 'source', {}, { trace: rows }), N('x', type, {})], [['s', 'x']]);
    const r = steps(sim(g), 9).R('x');
    assert.strictEqual(r.tCached, 10 + 1000);
    assert.strictEqual(r.tIn + r.tCached, 2010);
  });
}

/* ---------- кэш сессии: засчитывается только то, что физически лежит в кэше непрерывно от начала ---------- */
const sess = (rows, cacheK) => {   // запросы одной ноде по записи, по умолчанию раз в 5 с; got — токены из кэша за каждое 5-секундное окно, snap — кэш в конце окна
  const g = G([N('s', 'source', { timeout: 600 }, { trace: rows.map((r, i) => ({ t: i * 5, prefix: 'p', shared: 0, ...r })) }), N('l', 'llm', { cacheK, decodeTps: 1000 })], [['s', 'l']]);
  const s = sim(g), r = s.R('l'), got = [], snap = [];   // snap — что лежит в кэше в конце каждого окна: ключ → размер
  for (let i = 0; i < rows.length; i++) { const c0 = r.tCached; steps(s, 5); got.push(r.tCached - c0); snap.push(Object.fromEntries([...r.cache].map(([k, e]) => [k, e.size]))); }
  assert.strictEqual(s.summary(75, true).ok, rows.length); return { got, snap };
};
ok('LLM, сессия: запрос больше KV-кэша отклоняется с kv_oom и не считается перегрузкой пула', () => {
  const g = G([N('s', 'source', { timeout: 600 }, { trace: [{ t: 0, session: 'x', prefix: 'p', prompt: 1600, shared: 1500, out: 100 }] }), N('l', 'llm', { cacheK: 1, decodeTps: 1000 })], [['s', 'l']]);
  const s = steps(sim(g), 5), sm = s.summary(75, true);
  assert.strictEqual(sm.ok, 0);
  assert.strictEqual(sm.errs.kv_oom, 1);
  assert.strictEqual(s.R('l').nShed, 0);
});
// Промпт 100k на ноде с KV-пулом 50k: ни один запрос не помещается, активной загрузки нет. Раньше итог называл
// узким местом слоты и советовал одну ноду при трёх на схеме, хотя добавлять или убирать ноды бессмысленно.
const kvUnfitRun = (rows, nodes = 3) => {
  const ls = Array.from({ length: nodes }, (_, i) => N('l' + i, 'llm', { cacheK: 50, decodeTps: 1000 }));
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr(rows) }), N('r', 'router', { strategy: 'least' }), ...ls], [['s', 'r'], ...ls.map((l) => ['r', l.id])]);
  const s = steps(sim(g), 30);
  return { s, sm: s.summary(75, true) };
};
ok('LLM: запросы больше KV-пула ноды — узкое место KV, kvUnfit, число нод не советуется', () => {
  const { s, sm } = kvUnfitRun(Array.from({ length: 20 }, (_, i) => ({ t: i, prompt: 100000, out: 100 })));
  assert.strictEqual(sm.okShare, 0);
  assert.strictEqual(sm.bind, 'kv');
  assert.strictEqual(sm.kvUnfit, true);
  assert.strictEqual(sm.need, null);
  const nr = s.nodeReport().filter((x) => x.type === 'llm');
  assert(nr.some((x) => x.bind === 'kv'), 'нода с kv_oom называет узким местом KV-память');
  assert(nr.every((x) => x.bind !== 'slot'), 'ни одна нода не называет узким местом слоты');
  const kvOom = s.g.nodes.filter((x) => x.type === 'llm').reduce((a, x) => a + s.R(x.id).nKvOom, 0);
  assert.strictEqual(kvOom, 60, 'каждый отказ kv_oom посчитан на ноде: роутер с failover пробует все три');
  assert.strictEqual(s.report(s.node('l0')).pool.kvOom, s.R('l0').nKvOom);
  s.resetStats(); assert.strictEqual(s.R('l0').nKvOom, 0, 'сброс статистики обнуляет счётчик kv_oom');
});
ok('LLM: часть запросов больше KV-пула — kvUnfit, «Нужно нод» только нижняя граница', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ t: i, prompt: i % 4 ? 2000 : 100000, out: 100 }));
  const { sm } = kvUnfitRun(rows);
  assert(sm.ok > 0 && sm.errs.kv_oom === 5);
  assert.strictEqual(sm.kvUnfit, true);
  assert.strictEqual(sm.bind, 'kv');
  assert(sm.need == null || sm.needAtLeast === true, 'число нод не выдаётся за точное');
});
ok('LLM: без kv_oom признака kvUnfit в итогах нет, число нод считается как раньше', () => {
  const { sm } = kvUnfitRun(Array.from({ length: 20 }, (_, i) => ({ t: i, prompt: 2000, out: 100 })));
  assert(!('kvUnfit' in sm), 'итоги обычного прогона не меняют форму');
  assert.strictEqual(sm.need, 1);
  assert.strictEqual(sm.needAtLeast, false);
});
ok('run: запросы больше KV-пула — подсказка про cacheK, без совета по числу нод', () => {
  const out = main(['run', S('gateway.json'), '--set', '@llm.cacheK=50', '--set', '@source.prompt=100000', '--duration', '30', '--seeds', '1']);
  assert(/больше KV-памяти одной ноды \(cacheK\)/.test(out), out);
  assert(/увеличьте cacheK или сократите промпты/.test(out), out);
  assert(!/Лишних|Spare nodes/.test(out), out);
  assert(/\| KV-память \|/.test(out), 'узкое место нод — KV-память');
  assert(!/\| слоты \|/.test(out), 'узкое место нод — не слоты');
  const doc = JSON.parse(main(['run', S('gateway.json'), '--set', '@llm.cacheK=50', '--set', '@source.prompt=100000', '--duration', '30', '--seeds', '1', '--json']));
  assert.strictEqual(doc.kvUnfit, true);
  assert.strictEqual(doc.mean.need, null);
});
// Внешний API забирает весь failover: клиенты не видят ни одного kv_oom, но LLM-пул отклоняет каждый запрос.
// Итог всё равно говорит про KV-память, а не про слоты и лишнюю ноду.
ok('platform с @llm.cacheK=2: kv_oom пула при failover на API — kvUnfit, узкое место KV, число нод не советуется', () => {
  const g = T.template('platform', 'h');
  for (const x of g.nodes) if (x.type === 'llm') x.p.cacheK = 2;
  const s = steps(sim(g), 60), sm = s.summary(75, true);
  assert(!sm.errs.kv_oom, 'клиенты не видят kv_oom: внешний API забрал failover');
  assert(sm.ok > 0);
  assert.strictEqual(sm.kvUnfit, true);
  assert.strictEqual(sm.bind, 'kv');
  assert.strictEqual(sm.need, null);
  assert.strictEqual(sm.saturated, false);
  const f = path.join(require('os').tmpdir(), `drylay-platform-kv-${process.pid}.json`);
  require('fs').writeFileSync(f, JSON.stringify(T.template('platform', 'h')));
  const out = main(['run', f, '--set', '@llm.cacheK=2', '--duration', '60', '--seeds', '1']);
  assert(/увеличьте cacheK или сократите промпты/.test(out), out);
  assert(!/Лишних/.test(out), out);
});
// Перегрузка (queue_full) и запросы больше KV-пула (kv_oom) в одном прогоне: нужны обе подсказки.
ok('queue_full и kv_oom вместе: итог помечает saturated и kvUnfit, run печатает и нижнюю границу нод, и подсказку про cacheK', () => {
  const rows = Array.from({ length: 400 }, (_, i) => ({ t: i * 0.05, prompt: i % 10 ? 2000 : 100000, out: 200 }));
  const ls = [0, 1].map((i) => N('l' + i, 'llm', { cacheK: 50, maxSeqs: 2, queueMax: 2, decodeTps: 50 }));
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr(rows) }), N('r', 'router', { strategy: 'least' }), ...ls], [['s', 'r'], ...ls.map((l) => ['r', l.id])]);
  const sm = steps(sim(g), 30).summary(75, true);
  assert(sm.errs.kv_oom > 0 && sm.errs.queue_full > 0, JSON.stringify(sm.errs));
  assert.strictEqual(sm.kvUnfit, true);
  assert.strictEqual(sm.saturated, true);
  assert.strictEqual(sm.needAtLeast, true);
  const out = main(['run', S('gateway.json'), '--set', '@llm.cacheK=3.4', '--set', '@source.rps=40', '--duration', '60', '--seeds', '1']);
  assert(/очередь полна/.test(out) && /не хватает KV-памяти/.test(out), out);
  assert(/увеличьте cacheK или сократите промпты/.test(out), 'подсказка про cacheK');
  assert(/нижняя граница|capacity .* --find nodes/.test(out), 'подсказка про нижнюю границу числа нод не спрятана: ' + out);
  const cmp = main(['compare', S('gateway.json'), '--set-b', '@llm.cacheK=3.4', '--set-b', '@source.rps=40', '--duration', '60', '--seeds', '1']);
  const tail = cmp.slice(cmp.indexOf('\nB: ', cmp.indexOf('Δ')));
  assert(/увеличьте cacheK/.test(tail) && /--find nodes/.test(tail), 'compare печатает обе подсказки для B: ' + cmp);
});
ok('без kv_oom признака saturated в итогах нет: его заменяет needAtLeast', () => {
  const { sm } = kvUnfitRun(Array.from({ length: 20 }, (_, i) => ({ t: i, prompt: 2000, out: 100 })));
  assert(!('saturated' in sm), 'итоги обычного прогона не меняют форму');
});
ok('LLM, сессия: общий префикс вытеснен, хвост сессии остался — сессия не засчитывается', () => {
  const { got, snap } = sess([{ session: 'x', prompt: 1600, shared: 1500, out: 100 }, { prefix: 'q', prompt: 2500, shared: 2500, out: 1 },
    { session: 'x', prompt: 1800, shared: 1500, out: 100 }], 3);
  assert(!('Ps:p' in snap[1]) && snap[1].STx === 200, 'перед третьим запросом общий префикс вытеснен, хвост сессии на месте');
  assert.deepStrictEqual(got, [0, 0, 0]);
});
ok('LLM, сессия: префикс сброшен до конца ответа — сессия пишется целиком; при смене длины префикса засчитывается общее начало', () => {
  // flush в 0,3 с очищает префикс 1500, пока сессия ещё генерирует (активный KV остаётся целым).
  // Сессия 2600 ложится целиком; следующий шаг сессии во втором окне берёт из неё столько, сколько совпадает с началом его промпта
  const run = (next) => {
    const rows = [{ t: 0, session: 'x', prefix: 'p', prompt: 1600, shared: 1500, out: 1000 }, { t: 5, session: 'x', prefix: 'p', prompt: 2800, out: 100, ...next }];
    const g = G([N('s', 'source', { timeout: 600 }, { trace: rows }), N('l', 'llm', { cacheK: 4, decodeTps: 1000 })], [['s', 'l']]);
    const s = sim(g, { plan: [{ t: 0.3, m: 'flush', id: 'l' }] }), r = s.R('l'), got = [], snap = [];
    for (let i = 0; i < rows.length; i++) { const c0 = r.tCached; steps(s, 5); got.push(r.tCached - c0); snap.push(Object.fromEntries([...r.cache].map(([k, e]) => [k, e.size]))); }
    assert.strictEqual(s.summary(75, true).ok, rows.length); return { got, snap };
  };
  const same = run({ shared: 1500 });
  assert.deepStrictEqual(same.got, [0, 2600]);
  assert.strictEqual(same.snap[0].STx, 2600, 'сессия без префикса в кэше занимает место целиком');
  assert.deepStrictEqual(run({ shared: 1000 }).got, [0, 1000], 'префикс короче: совпадают первые 1000');
  assert.deepStrictEqual(run({ shared: 1800 }).got, [0, 1500], 'префикс длиннее: совпадают первые 1500');
  assert.deepStrictEqual(run({ shared: 1500, prefix: 'p2' }).got, [0, 0], 'другой префикс: начало не совпадает');
});
ok('LLM, сессия: без общего префикса и при обычном кэше сессия засчитывается целиком', () => {
  assert.deepStrictEqual(sess([{ session: 'x', prompt: 500, out: 100 }, { session: 'x', prompt: 700, out: 100 }], 1).got, [0, 600]);
  assert.deepStrictEqual(sess([{ session: 'x', prompt: 1600, shared: 1500, out: 100 }, { session: 'x', prompt: 1800, shared: 1500, out: 100 }], 400).got, [0, 1700]);
});
ok('LLM, сессия: сменился префикс или его длина — засчитывается только совпадающее начало', () => {
  assert.deepStrictEqual(sess([{ session: 'x', prompt: 1600, shared: 1500, out: 100 }, { session: 'x', prefix: 'p2', prompt: 1800, shared: 1500, out: 100 }], 400).got, [0, 0]);
  assert.deepStrictEqual(sess([{ session: 'x', prompt: 1600, shared: 1500, out: 100 }, { session: 'x', prompt: 1800, shared: 1000, out: 100 }], 400).got, [0, 1000]);
});
ok('LLM: запрос с kv_oom не стирает уже лежащий меньший префикс', () => {
  const rows = [{ t: 0, prefix: 'p', prompt: 800, shared: 800, out: 1 }, { t: 5, prefix: 'p', prompt: 1200, shared: 1200, out: 1 }, { t: 10, prefix: 'p', prompt: 800, shared: 800, out: 1 }];
  const g = G([N('s', 'source', { timeout: 600 }, { trace: rows }), N('l', 'llm', { cacheK: 1, decodeTps: 1000 })], [['s', 'l']]);
  const s = steps(sim(g), 15), sm = s.summary(75, true);
  assert.strictEqual(sm.ok, 2);
  assert.strictEqual(sm.errs.kv_oom, 1);
  assert.strictEqual(s.R('l').tCached, 800);
});

/* ---------- KV-память как третье измерение загрузки ---------- */
// Нода с большим числом слотов и маленьким KV-пулом: два долгих запроса держат весь пул, слотов занято 2 из 32.
// Загрузка должна показывать память, а не слоты, иначе пул выглядит свободным, пока очередь стоит.
const kvBound = (lp, sec = 30) => {
  const rows = [{ t: 0, prompt: 400, out: 600 }, { t: 0, prompt: 400, out: 600 }];
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr(rows) }), N('l', 'llm', { maxSeqs: 32, decodeTps: 10, ...lp })], [['s', 'l']]);
  const s = steps(sim(g), sec);
  return { s, sm: s.summary(75, true), load: s.registry.get('llm').report(s.ctx, s.node('l'), s.R('l')).load, row: s.nodeReport().find((n) => n.id === 'l') };
};
ok('загрузка: активная KV-память — третье измерение рядом со слотами и prefill', () => {
  const { sm, load, row } = kvBound({ cacheK: 2 });
  near(load.kv, 1, 0.002, 'весь пул 2000 токенов занят двумя активными запросами');
  near(load.slot, 2 / 32, 0.002, 'слотов занято 2 из 32');
  assert.strictEqual(load.by, 'kv');
  near(load.v, 1, 0.002, 'загрузка ноды — по памяти, а не по слотам');
  assert.deepStrictEqual([row.bind, row.load > 0.99, row.slot < 0.07], ['kv', true, true]);
  assert.strictEqual(sm.bind, 'kv', 'пул тоже упирается в память');
  near(sm.util, 1, 0.002, 'загрузка пула');
  near(sm.peak, 1, 0.002, 'пик пула');
  assert.strictEqual(sm.peakBy, 'kv');
  assert.strictEqual(sm.need, 2, 'при пороге 75 % одной ноды мало');
});
ok('загрузка: без KV-пула (cacheK = 0) память не измеряется и в упор не попадает', () => {
  const { sm, load, row } = kvBound({ cacheK: 0 });
  assert.strictEqual(load.kv, null);
  assert.strictEqual(load.by, 'slot');
  assert.strictEqual(row.bind, 'slot');
  assert.strictEqual(sm.bind, 'slot');
  near(sm.util, 2 / 32, 0.002, 'остаются только слоты');
  assert.strictEqual(sm.need, 1);
});
ok('загрузка: тёплый неактивный кэш префиксов на простаивающей ноде её не нагружает', () => {
  const rows = [0, 1, 2, 3].map((i) => ({ t: i, prefix: 'p' + i, prompt: 900, shared: 900, out: 50 }));
  const g = G([N('s', 'source', { timeout: 600 }, { trace: rows }), N('l', 'llm', { maxSeqs: 32, cacheK: 2, decodeTps: 1000 })], [['s', 'l']]);
  const s = steps(sim(g), 60), r = s.R('l'), cap = 2000;
  const { kvUsed } = require('../nodes/llm/serve.js');
  assert.strictEqual(s.summary(75, true).ok, 4);
  assert.deepStrictEqual([r.active.length, r.kvPinned], [0, 0], 'нода простаивает');
  assert(kvUsed(r, cap) > 0.9 * cap, 'KV-пул физически занят кэшем префиксов: ' + kvUsed(r, cap));
  const load = s.registry.get('llm').report(s.ctx, s.node('l'), s.R('l')).load;
  assert(load.kv < 0.05, 'но под активными запросами памяти почти не было: ' + load.kv);
  assert.notStrictEqual(load.by, 'kv', 'в упор память не попадает');
  assert(s.summary(75, true).util < 0.05, 'и загрузка пула остаётся низкой');
  assert.notStrictEqual(s.summary(75, true).bind, 'kv');
});

/* ---------- перцентили: сбор выборки не двигает генератор модели ---------- */
ok('перцентили: 50 000 выборок не сдвигают генератор модели', () => {
  const g = G([N('s', 'source')], []), a = new Sim(g, 7), b = new Sim(g, 7), res = { a: [], n: 0 };
  for (let i = 0; i < 50000; i++) a.sample(res, i);
  assert.strictEqual(res.a.length, 40000); assert.strictEqual(res.n, 50000);
  for (let i = 0; i < 5; i++) assert.strictEqual(a.rand(), b.rand());
  const c = new Sim(g, 7), rc = { a: [], n: 0 }; for (let i = 0; i < 50000; i++) c.sample(rc, i);
  assert.deepStrictEqual(rc.a, res.a, 'та же выборка при том же seed');
});
ok('перцентили: после 40 000 успешных ответов исходы те же, что без сбора перцентилей', () => {
  // кэш ответов тянет генератор модели на каждый запрос; 400 rps × 50 % попаданий дают за 300 с около 60 000 успешных
  const g = () => G([N('s', 'source', { rps: 400, timeout: 600 }), N('c', 'cache', { hitPct: 50, ms: 1 })], [['s', 'c']]);
  const run = (noStats) => { const s = sim(g()); if (noStats) s.sample = (res) => { res.n++; }; steps(s, 300); const sm = s.summary(75, false); return [sm.arr, sm.ok, sm.errs.no_upstream, s.R('c').cHit, s.rand()]; };
  const withStats = run(false), without = run(true);
  assert(withStats[1] > 45000, 'успешных должно быть больше 40 000: ' + withStats[1]);
  assert.deepStrictEqual(withStats, without);
});

/* ---------- TPOT: среднее время на токен ответа, мс; меряет сам генератор ---------- */
const tp = (s) => { const sm = s.summary(75, true); return { p50: sm.tpot50, p95: sm.tpot95, n: s.resP.n, ok: sm.ok }; };
ok('TPOT, LLM: один запрос — 1000 / decodeTps, хотя prefill кончается посреди шага', () => {
  const g = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 37, out: 5 }]) }), N('l', 'llm', { prefillTps: 1000, decodeTps: 30, cacheK: 0 })], [['s', 'l']]);
  const r = tp(steps(sim(g), 3));
  assert.strictEqual(r.ok, 1); assert.strictEqual(r.n, 1);
  near(r.p50, 1000 / 30, 1e-9, 'TPOT p50'); near(r.p95, 1000 / 30, 1e-9, 'TPOT p95');
});
ok('TPOT, LLM: скорость decode меняется посреди ответа — считается по фактическим первому и последнему токену', () => {
  // оба запроса в батче: 100 / 1,1 ток/с; короткий уходит после 100 токенов, длинный дальше один: 100 ток/с
  const g = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 1, out: 1000 }, { t: 0, prompt: 1, out: 100 }]) }), N('l', 'llm', { decodeTps: 100, batchPenalty: 10, cacheK: 0 })], [['s', 'l']]);
  const r = tp(steps(sim(g), 15));
  assert.strictEqual(r.ok, 2); assert.strictEqual(r.n, 2);
  near(r.p95, 11, 1e-9, 'короткий: весь ответ в батче из двух');
  near(r.p50, (99 * 11 + 900 * 10) / 999, 0.005, 'длинный: 99 интервалов по 11 мс и 900 по 10 мс');
});
ok('TPOT, LLM: первый токен выходит внутри шага, скорость меняется со сменой батча — точный расчёт', () => {
  // decode 5000 ток/с, просадка 100 %: вдвоём по 25 токенов за шаг (0,4 мс на токен), одному — 50 (0,2 мс).
  // В первом шаге prefill по одному токену на 6000 ток/с, decode идёт f = (0,01 − 1/6000) × 2500 токенов.
  // Короткий (100 токенов) кончается в пятом шаге; длинный (200) до конца этого шага идёт по 0,4 мс, дальше по 0,2 мс
  const g = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 1, out: 200 }, { t: 0, prompt: 1, out: 100 }]) }), N('l', 'llm', { decodeTps: 5000, batchPenalty: 100, prefillTps: 12000, cacheK: 0 })], [['s', 'l']]);
  const s = steps(sim(g), 1), f = (0.01 - 1 / 6000) * 2500, v = s.resP.a.slice().sort((a, b) => a - b);
  assert.strictEqual(v.length, 2);
  near(v[0], ((f + 99) * 0.4 + (100 - f) * 0.2) / 199, 1e-9, 'длинный: токены после первого по скорости своего шага');
  assert.strictEqual(v[1], 0.4, 'короткий: весь ответ вдвоём');
});
ok('TPOT, внешний API: делитель — все токены ответа, время до первого токена не входит', () => {
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr([{ t: 0, prompt: 10, out: 1000 }]) }), N('a', 'api', { ttftMs: 300, tps: 50 })], [['s', 'a']]);
  const r = tp(steps(sim(g), 30));
  assert.strictEqual(r.n, 1); near(r.p50, 20, 1e-9, 'TPOT API');
});
ok('TPOT на постоянной скорости 40 ток/с — ровно 25 мс у каждого ответа, без погрешности вычитания времён', () => {
  const rows = Array.from({ length: 150 }, (_, i) => ({ t: i * 2 + 0.003 * i, prompt: 20 + i, out: 2 + (i * 7) % 300 }));
  const api = steps(sim(G([N('s', 'source', { timeout: 600 }, { trace: tr(rows) }), N('a', 'api', { tps: 40, ttftMs: 15 })], [['s', 'a']])), 320);
  const llm = steps(sim(G([N('s', 'source', { timeout: 600 }, { trace: tr(rows) }), N('l', 'llm', { decodeTps: 40, batchPenalty: 0, maxBatchedTokens: 0, cacheK: 0 })], [['s', 'l']])), 320);
  for (const [name, s] of [['API', api], ['LLM', llm]]) {
    assert.strictEqual(s.resP.n, 150, name);
    const off = s.resP.a.filter((v) => v !== 25); assert.deepStrictEqual(off, [], name + ': не ровно 25 мс');
    const sm = s.summary(75, true); assert.strictEqual(sm.tpot50, 25, name); assert.strictEqual(sm.tpot95, 25, name);
  }
  const slow = steps(sim(G([N('s', 'source', { timeout: 600 }, { trace: tr(rows.slice(0, 20)) }), N('a', 'api', { tps: 40 })], [['s', 'a']]), { plan: [{ t: 0, m: 'setSlow', id: 'a', a: true }] }), 60);
  assert(slow.resP.a.every((v) => v === 75), 'API замедлен ×3: ровно 75 мс');
});
ok('TPOT: попадание в кэш префиксов с генерацией после него учитывается', () => {
  const rows = [{ t: 0, prompt: 1000, out: 20, shared: 800, prefix: 'p' }, { t: 3, prompt: 1000, out: 20, shared: 800, prefix: 'p' }];
  const s = steps(sim(G([N('s', 'source', {}, { trace: rows }), N('l', 'llm', { decodeTps: 50 })], [['s', 'l']])), 6);
  assert.strictEqual(s.R('l').tCached, 800); const r = tp(s);
  assert.strictEqual(r.n, 2); near(r.p95, 20, 1e-9, 'TPOT');
});
ok('TPOT: пустая выборка — null; не берём ответы в один токен, пакетные, ошибки, готовые ответы кэша и классификатора', () => {
  const cases = [
    G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 1 }]) }), N('l', 'llm')], [['s', 'l']]),
    G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 1 }]) }), N('a', 'api', { ttftMs: 10 })], [['s', 'a']]),
    G([N('s', 'source', { klass: 'batch' }, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('l', 'llm')], [['s', 'l']]),
    G([N('s', 'source', { timeout: 1 }, { trace: tr([{ t: 0, prompt: 10, out: 500 }]) }), N('l', 'llm', { decodeTps: 50 })], [['s', 'l']]),
    G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('c', 'cache', { hitPct: 100 }), N('l', 'llm')], [['s', 'c'], ['c', 'l']]),
    G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('c', 'classifier', { resolvePct: 100 }), N('l', 'llm')], [['s', 'c'], ['c', 'l']]),
  ];
  for (const [i, g] of cases.entries()) {
    const r = tp(steps(sim(g), 5));
    assert.strictEqual(r.n, 0, `случай ${i}: в выборке ничего`); assert.strictEqual(r.p50, null, `случай ${i}`); assert.strictEqual(r.p95, null, `случай ${i}`);
  }
});
ok('TPOT: время сервисов после генерации не входит — ни у шлюза, ни у агента; агент даёт одно число на запрос', () => {
  const gw = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 40 }]) }), N('g', 'gateway', { ms: 0 }), N('l', 'llm', { decodeTps: 50, cacheK: 0 }), N('post', 'service', { ms: 500 })],
    [['s', 'g'], ['g', 'l'], ['g', 'post']]);
  const a = tp(steps(sim(gw), 5)); assert.strictEqual(a.ok, 1); assert.strictEqual(a.n, 1); near(a.p50, 20, 1e-9, 'шлюз');
  const ag = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 100, out: 60 }]) }), N('a', 'agent', { steps: 3, stepOut: 10, toolTokens: 50, ms: 0 }),
    N('l', 'llm', { decodeTps: 50, cacheK: 0 }), N('post', 'service', { ms: 500 }), N('tl', 'tools', { ms: 100 })], [['s', 'a'], ['a', 'l'], ['a', 'post'], ['a', 'tl']]);
  const b = tp(steps(sim(ag), 10)); assert.strictEqual(b.ok, 1); assert.strictEqual(b.n, 1, 'одно число на запрос агента'); near(b.p50, 20, 1e-9, 'агент');
});
ok('TPOT: генерация неудачной попытки, промежуточного шага или до ответа из кэша не попадает в выборку', () => {
  // каскад: малая модель ответила, запрос ушёл «большой», а там готовый ответ кэша или классификатора
  for (const [type, p] of [['cache', { hitPct: 100 }], ['classifier', { resolvePct: 100 }]]) {   // y растёт по порядку создания: малая — l, большая — b
    const g = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('r', 'router', { strategy: 'cascade', easyPct: 100, escalatePct: 100 }), N('l', 'llm', { cacheK: 0 }), N('b', type, p), N('l2', 'llm')],
      [['s', 'r'], ['r', 'l'], ['r', 'b'], ['b', 'l2']]);
    const s = steps(sim(g), 5), r = tp(s); assert.strictEqual(s.R('l').nCalls, 1, 'малая отработала'); assert.strictEqual(r.ok, 1, type); assert.strictEqual(r.n, 0, 'каскад → ' + type);
  }
  {   // «большая» — сервис без генерации: ответ малой модели всё равно не в счёт
    const g = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('r', 'router', { strategy: 'cascade', easyPct: 100, escalatePct: 100 }), N('l', 'llm', { cacheK: 0 }), N('noGen', 'service', { ms: 0 })],
      [['s', 'r'], ['r', 'l'], ['r', 'noGen']]);
    const s = steps(sim(g), 5), r = tp(s); assert.strictEqual(s.R('l').nCalls, 1); assert.strictEqual(r.ok, 1); assert.strictEqual(r.n, 0, 'каскад → сервис');
  }
  // готовый ответ кэша или классификатора после генерации в той же цепочке — ответ без генерации, как и для TTFT
  for (const [type, p] of [['cache', { hitPct: 100 }], ['classifier', { resolvePct: 100 }]]) {
    const g = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('g', 'gateway', { ms: 0 }), N('l', 'llm', { cacheK: 0 }), N('c', type, p), N('l2', 'llm')],
      [['s', 'g'], ['g', 'l'], ['g', 'c'], ['c', 'l2']]);
    const s = steps(sim(g), 5), r = tp(s); assert.strictEqual(s.R('l').nCalls, 1); assert.strictEqual(r.ok, 1); assert.strictEqual(r.n, 0, 'модель → ' + type);
  }
  // ветка: модель ответила, следующий сервис лежит; ответ дала ветка без генерации — через failover роутера и через повтор шлюза
  const branch = (gwRetry) => {
    const nodes = [N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) })], edges = [];
    if (gwRetry) { nodes.push(N('g', 'gateway', { ms: 0, retries: 1 })); edges.push(['s', 'g'], ['g', 'r']); } else edges.push(['s', 'r']);
    nodes.push(N('r', 'router', { strategy: 'rr', failover: !gwRetry, burst: false }), N('sa', 'service', { ms: 0 }), N('noGen', 'service', { ms: 0 }), N('l', 'llm', { cacheK: 0 }), N('sb', 'service', { ms: 0 }));
    edges.push(['r', 'sa'], ['r', 'noGen'], ['sa', 'l'], ['sa', 'sb']);
    const s = steps(sim(G(nodes, edges), { plan: [{ t: 0, m: 'kill', id: 'sb' }] }), 5);
    assert.strictEqual(s.R('l').nCalls, 1, 'модель отработала'); if (gwRetry) assert.strictEqual(s.R('g').nIn, 1);
    return tp(s);
  };
  for (const gwRetry of [false, true]) { const r = branch(gwRetry); assert.strictEqual(r.ok, 1); assert.strictEqual(r.n, 0, gwRetry ? 'повтор шлюза' : 'failover роутера'); }
  // агент: промежуточный шаг шёл через модель, финальный ответ — без генерации
  const g = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('a', 'agent', { steps: 2, stepOut: 10, ms: 0 }), N('r', 'router', { strategy: 'rr', failover: false, burst: false }),
    N('l', 'llm', { cacheK: 0 }), N('noGen', 'service', { ms: 0 })], [['s', 'a'], ['a', 'r'], ['r', 'l'], ['r', 'noGen']]);
  const s = steps(sim(g), 5), r = tp(s); assert.strictEqual(s.R('l').nCalls, 1); assert.strictEqual(r.ok, 1); assert.strictEqual(r.n, 0, 'агент');
});
ok('TPOT: агент — только генерация финального ответа; генерация до агента не подставляется, если финальный шаг без модели', () => {
  // шлюз по очереди: модель до агента (25 ток/с → 40 мс), затем агент; агент: шаг 1 — API 50 ток/с, финальный шаг — сервис без генерации
  const g = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('g', 'gateway', { ms: 0 }), N('pre', 'llm', { decodeTps: 25, cacheK: 0 }),
    N('a', 'agent', { steps: 2, stepOut: 10, ms: 0 }), N('r', 'router', { strategy: 'rr', failover: false, burst: false }), N('mid', 'api', { tps: 50 }), N('noGen', 'service', { ms: 0 })],
    [['s', 'g'], ['g', 'pre'], ['g', 'a'], ['a', 'r'], ['r', 'mid'], ['r', 'noGen']]);
  const s = steps(sim(g), 10), r = tp(s);
  assert.strictEqual(s.R('pre').nCalls, 1, 'модель до агента отработала'); assert.strictEqual(s.R('mid').nCalls, 1, 'промежуточный шаг через API');
  assert.strictEqual(r.ok, 1); assert.deepStrictEqual(s.resP.a, [], 'в выборке нет ни 40 мс до агента, ни 20 мс промежуточного шага');
  // тот же агент, финальный шаг через модель: в выборке только финальный ответ
  const g2 = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 50 }]) }), N('g', 'gateway', { ms: 0 }), N('pre', 'llm', { decodeTps: 25, cacheK: 0 }),
    N('a', 'agent', { steps: 2, stepOut: 10, ms: 0 }), N('mid', 'api', { tps: 50 })], [['s', 'g'], ['g', 'pre'], ['g', 'a'], ['a', 'mid']]);
  const s2 = steps(sim(g2), 10); assert.strictEqual(tp(s2).ok, 1); assert.deepStrictEqual(s2.resP.a, [20]);
});
ok('TPOT: повтор и failover ниже по цепочке отбрасывают только свою попытку, генерацию до точки ветвления сохраняют', () => {
  // модель ответила, дальше ветка, где первая попытка падает, а повтор проходит через сервис без генерации
  for (const via of ['router', 'gateway']) {
    const nodes = [N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 10, out: 40 }]) }), N('g0', 'gateway', { ms: 0, retries: 0 }), N('l', 'llm', { decodeTps: 50, cacheK: 0 })];
    const edges = [['s', 'g0'], ['g0', 'l']];
    if (via === 'gateway') { nodes.push(N('g2', 'gateway', { ms: 0, retries: 1 })); edges.push(['g0', 'g2'], ['g2', 'r']); } else edges.push(['g0', 'r']);
    nodes.push(N('r', 'router', { strategy: 'rr', failover: via === 'router', burst: false }), N('sa', 'service', { ms: 0 }), N('noGen', 'service', { ms: 0 }), N('sb', 'service', { ms: 0 }));
    edges.push(['r', 'sa'], ['r', 'noGen'], ['sa', 'sb']);
    const s = steps(sim(G(nodes, edges), { plan: [{ t: 0, m: 'kill', id: 'sb' }] }), 5), r = tp(s);
    assert.strictEqual(r.ok, 1, via); assert.strictEqual(s.R('sa').nErr, 1, via + ': первая попытка упала');
    assert.strictEqual(r.n, 1, via + ': генерация до ветвления осталась'); near(r.p50, 20, 1e-9, via);
  }
});
ok('TPOT: после сброса разогрева — только завершённые в окне, генерация через границу считается целиком', () => {
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr([{ t: 0, prompt: 1, out: 11 }, { t: 1.5, prompt: 1, out: 31 }]) }), N('l', 'llm', { decodeTps: 10, cacheK: 0 })], [['s', 'l']]);
  const s = steps(sim(g), 2.5); assert.strictEqual(tp(s).n, 1, 'до сброса: первый запрос');
  s.resetStats(); assert.strictEqual(tp(s).p95, null, 'сразу после сброса выборка пуста');
  steps(s, 4); const r = tp(s); assert.strictEqual(r.ok, 1); assert.strictEqual(r.n, 1); near(r.p50, 100, 1e-9, 'второй запрос целиком');
});
ok('TPOT: пауза ноды посреди ответа входит во время между первым и последним токеном', () => {
  // restore на работающей ноде ставит прогрев 2 с: шаги пропускаются, запрос остаётся в батче.
  // Без паузы 10 интервалов по 100 мс; пауза идёт целыми пропущенными шагами — ровно их длительность
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr([{ t: 0, prompt: 1, out: 11 }]) }), N('l', 'llm', { decodeTps: 10, prefillTps: 10000, warmup: 2, cacheK: 0 })], [['s', 'l']]);
  const s = sim(g, { plan: [{ t: 0.35, m: 'restore', id: 'l' }] }); let skipped = 0;
  for (let i = 0; i < Math.round(5 / STEP); i++) { s.step(STEP); if (s.R('l').loadingUntil > s.t) skipped++; }
  const r = tp(s); assert.strictEqual(r.ok, 1); assert.strictEqual(r.n, 1); assert(skipped >= 200, 'пауза ' + skipped + ' шагов');
  near(r.p50, 100 + skipped * STEP * 1000 / 10, 1e-6, 'TPOT с паузой');
});
ok('TPOT: пауза до первого токена не входит, пауза на постоянных 40 ток/с после ответа ничего не сдвигает', () => {
  const g = G([N('s', 'source', { timeout: 600 }, { trace: tr([{ t: 0, prompt: 20000, out: 11 }]) }), N('l', 'llm', { decodeTps: 10, prefillTps: 10000, warmup: 2, cacheK: 0 })], [['s', 'l']]);
  const s = steps(sim(g, { plan: [{ t: 0.5, m: 'restore', id: 'l' }] }), 6); let r = tp(s);
  assert.strictEqual(r.n, 1); assert(s.R('l').pausedT >= 2, 'пауза была'); assert.strictEqual(r.p50, 100, 'пауза во время prefill — до первого токена');
  const g2 = G([N('s', 'source', { timeout: 600 }, { trace: tr([{ t: 0, prompt: 1, out: 41 }, { t: 4, prompt: 1, out: 41 }]) }), N('l', 'llm', { decodeTps: 40, prefillTps: 1e6, warmup: 1, cacheK: 0 })], [['s', 'l']]);
  r = tp(steps(sim(g2, { plan: [{ t: 2, m: 'restore', id: 'l' }] }), 8));
  assert.strictEqual(r.n, 2); assert.strictEqual(r.p50, 25); assert.strictEqual(r.p95, 25);
});
ok('TPOT: своя выборка — TTFT и e2e после 40 000 ответов те же, что без неё; выборка TPOT воспроизводима', () => {
  const g = () => G([N('s', 'source', { rps: 200, prompt: 10, out: 4, timeout: 600 }), N('l', 'llm', { maxSeqs: 1024, prefillTps: 1e6, decodeTps: 1000, cacheK: 0 })], [['s', 'l']]);
  const run = (noTpot) => {
    const s = sim(g());
    if (noTpot) { const orig = s.sample.bind(s); s.sample = (res, ...a) => (res === s.resP ? undefined : orig(res, ...a)); }
    steps(s, 230); return s;
  };
  const a = run(false), b = run(true), c = run(false);
  assert(a.resT.n > 40000, 'ответов больше 40 000: ' + a.resT.n); assert.strictEqual(a.resP.n, a.resT.n); assert.strictEqual(a.resP.a.length, 40000);
  assert.deepStrictEqual(a.resT.a, b.resT.a); assert.deepStrictEqual(a.resE.a, b.resE.a); assert.strictEqual(a.rand(), b.rand()); assert.strictEqual(a.statRand(), b.statRand());
  assert.deepStrictEqual(a.resP.a, c.resP.a, 'тот же seed — та же выборка TPOT');
});

/* ---------- очереди: брошенные клиентом запросы не держат место ---------- */
ok('LLM: мёртвый запрос в очереди не даёт «очередь полна» живому', () => {
  const g = G([N('a', 'source', { timeout: 60 }, { trace: tr([{ t: 0, prompt: 100, out: 600 }, { t: 3, prompt: 100, out: 5 }]) }),
    N('b', 'source', { timeout: 1 }, { trace: tr([{ t: 0.5, prompt: 100, out: 5 }]) }), N('l', 'llm', { maxSeqs: 1, queueMax: 1 })], [['a', 'l'], ['b', 'l']]);
  const s = steps(sim(g), 20), sm = s.summary(75, true);
  assert.strictEqual(sm.ok, 2); assert.deepStrictEqual(sm.errs, { timeout: 1 });
});
ok('LLM: просроченные пакетные уходят из пакетной очереди, даже если мест нет', () => {
  const g = G([N('s', 'source', { klass: 'batch', deadline: 1 }, { trace: tr(Array.from({ length: 12 }, (_, i) => ({ t: i, prompt: 10, out: 10 }))) }), N('l', 'llm', { maxSeqs: 1, batchCap: 50 })], [['s', 'l']]);
  const s = steps(sim(g), 15), r = s.R('l');
  assert.strictEqual(s.summary(75, true).errs.timeout, 12); assert.strictEqual(r.bq.length, 0);
});
ok('Сервис: мёртвый запрос в очереди не даёт «очередь полна» живому', () => {
  const g = G([N('a', 'source', { timeout: 60 }, { trace: tr([{ t: 0, prompt: 1, out: 1 }, { t: 3, prompt: 1, out: 1 }]) }),
    N('b', 'source', { timeout: 1 }, { trace: tr([{ t: 0.5, prompt: 1, out: 1 }]) }), N('x', 'service', { conc: 1, queueMax: 1, ms: 5000 })], [['a', 'x'], ['b', 'x']]);
  const sm = steps(sim(g), 30).summary(75, true);
  assert.strictEqual(sm.errs.queue_full, undefined); assert.strictEqual(sm.ok, 2);
});

/* ---------- роутер видит запросы в сетевом переходе ---------- */
const pool = (rp, rows, lp, sec = 6) => {
  const g = G([N('s', 'source', {}, { trace: tr(rows) }), N('r', 'router', rp), N('l1', 'llm', lp), N('l2', 'llm', lp)], [['s', 'r'], ['r', 'l1'], ['r', 'l2']]);
  const s = steps(sim(g), sec); return [s.R('l1').nCalls, s.R('l2').nCalls];
};
ok('роутер: перелив и «наименее загруженный» работают на одновременных запросах', () => {
  const same = Array.from({ length: 4 }, () => ({ t: 0, prompt: 100, out: 60, prefix: 1 }));
  assert.deepStrictEqual(pool({ strategy: 'affinity', spill: true }, same, { maxSeqs: 1, queueMax: 10 }).sort(), [2, 2]);
  assert.deepStrictEqual(pool({ strategy: 'affinity', spill: false }, same, { maxSeqs: 1, queueMax: 10 }).sort(), [0, 4]);
  assert.deepStrictEqual(pool({ strategy: 'least' }, same, { maxSeqs: 4 }), [2, 2]);
});

/* ---------- ранний перелив при affinity: решение роутера на заданной нагрузке реплик ---------- */
// Пул LLM по 16 слотов за роутером affinity. busy задаёт занятость: активные, обычная очередь, запросы в пути, пакетная очередь.
// route отправляет один запрос через роутер и возвращает id ноды, на которую он ушёл. Модель не шагает, нагрузка не меняется.
const early = (rp, lps = [{}, {}], burstApi = false) => {
  y = 0;
  const ls = lps.map((lp, i) => N('l' + (i + 1), 'llm', { maxSeqs: 16, queueMax: 64, ...lp }));
  const extra = burstApi ? [N('a', 'api')] : [];
  const g = G([N('s', 'source'), N('r', 'router', { strategy: 'affinity', spill: true, ...rp }), ...ls, ...extra],
    [['s', 'r'], ...ls.map((l) => ['r', l.id]), ...extra.map((x) => ['r', x.id])]);
  return sim(g);
};
const busy = (s, id, a, q = 0, h = 0, b = 0) => {
  const r = s.R(id), fill = (k) => Array.from({ length: k }, () => ({}));
  r.active = fill(a); r.queue = fill(q); r.hop = h; r.bq = fill(b);
};
const route = (s, prefix = 1) => {
  const ids = s.g.nodes.filter((x) => x.type === 'llm' || x.type === 'api').map((x) => x.id), before = ids.map((id) => s.R(id).nIn);
  s.registry.get('router').onRequest(s.ctx, s.node('r'), s.R('r'), { src: 's', prefix }, () => {});   // обработчик роутера из каталога
  const got = ids.filter((id, i) => s.R(id).nIn > before[i]); assert.strictEqual(got.length, 1, 'запрос ушёл ровно на одну ноду'); return got[0];
};
const pinnedOf = (rp, lps) => route(early(rp, lps));   // на пустом пуле запрос идёт на закреплённую ноду
const ON = { spillGap: 4, spillRatio: 1.2 };
// закреплённая нода с нагрузкой a и сосед с нагрузкой b; нагрузка набирается из активных, очереди и запросов в пути
const twoAt = (rp, a, b, lps) => {
  const s = early(rp, lps), p = pinnedOf(rp, lps), o = p === 'l1' ? 'l2' : 'l1';
  const part = (k) => { const act = Math.min(k, 6), h = Math.min(k - act, 3); return [act, k - act - h, h]; };   // до 6 активных, до 3 в пути, остальное в очереди: без насыщения
  busy(s, p, ...part(a)); busy(s, o, ...part(b));
  return { s, p, o, to: route(s) };
};
ok('ранний перелив: при 7/2 и порогах 4 и 1,2× запрос уходит на соседа, при 6/2 остаётся', () => {
  let x = twoAt(ON, 7, 2); assert.strictEqual(x.to, x.o, '7/2: разрыв 5 > 4 и 7 > 2,4');
  x = twoAt(ON, 6, 2); assert.strictEqual(x.to, x.p, '6/2: разрыв 4 не больше 4');
});
ok('ранний перелив: нагрузка — активные, обычная очередь и запросы в пути; пакетная очередь не считается', () => {
  for (const [a, q, h] of [[7, 0, 0], [0, 7, 0], [0, 0, 7], [3, 2, 2]]) {
    const s = early(ON), p = pinnedOf(ON), o = p === 'l1' ? 'l2' : 'l1';
    busy(s, p, a, q, h); busy(s, o, 2);
    assert.strictEqual(route(s), o, `${a}+${q}+${h} против 2`);
  }
  const s = early(ON), p = pinnedOf(ON), o = p === 'l1' ? 'l2' : 'l1';
  busy(s, p, 6, 0, 0, 10); busy(s, o, 2);
  assert.strictEqual(route(s), p, 'пакетная очередь не входит в счёт: 6/2');
});
// Перелив и автоскейлер смотрят на разную занятость: перелив — на активные, обычную очередь и запросы в пути,
// спрос автоскейлера добавляет пакетную очередь (не больше числа слотов). Пакетная работа будит соседа, но не переливает.
ok('автоскейлер: 12 пакетных работ на готовой ноде будят спящего соседа, пустая пакетная очередь — нет; занятость для перелива 0', () => {
  for (const [b, wakes] of [[0, false], [12, true]]) {
    const s = early(ON); s.R('l2').asleep = true; busy(s, 'l1', 0, 0, 0, b);
    const spillBusy = s.ctx.routeInfo('l1').busy;   // то, что видит решение о переливе до маршрутизации
    assert.equal(spillBusy, 0, `${b} пакетных: пакетная очередь не входит в занятость для перелива`);
    assert.strictEqual(route(s), 'l1', `${b} пакетных: запрос идёт на готовую ноду`);
    assert.deepStrictEqual([s.R('l2').asleep, s.R('l2').waking], [!wakes, wakes], `${b} пакетных: ${wakes ? 'сосед просыпается' : 'сосед спит'}`);
  }
});
ok('ранний перелив: при равенстве относительному порогу закрепление сохраняется', () => {
  let x = twoAt(ON, 30, 25); assert.strictEqual(x.to, x.p, '30 = 1,2 × 25');
  x = twoAt(ON, 31, 25); assert.strictEqual(x.to, x.o, '31 > 1,2 × 25');
  const R2 = { spillGap: 4, spillRatio: 2 };
  x = twoAt(R2, 12, 6); assert.strictEqual(x.to, x.p, '12 = 2 × 6');
  x = twoAt(R2, 13, 6); assert.strictEqual(x.to, x.o, '13 > 2 × 6');
});
ok('ранний перелив: при нулевой нагрузке соседа решает абсолютный порог', () => {
  let x = twoAt(ON, 5, 0); assert.strictEqual(x.to, x.o, '5/0: 1,2 × 0 = 0, разрыв 5 > 4');
  x = twoAt(ON, 4, 0); assert.strictEqual(x.to, x.p, '4/0: разрыв 4 не больше 4');
});
ok('ранний перелив выключен: без spill, без параметров или с одним порогом закрепление держится до насыщения', () => {
  for (const rp of [{ ...ON, spill: false }, {}, { spillGap: 4 }, { spillRatio: 1.2 }]) {
    const x = twoAt(rp, 12, 0); assert.strictEqual(x.to, x.p, JSON.stringify(rp));
  }
});
ok('ранний перелив: насыщенная закреплённая нода переливается штатно, без порогов', () => {
  const s = early({}), p = pinnedOf({}), o = p === 'l1' ? 'l2' : 'l1';
  busy(s, p, 16); busy(s, o, 15);
  assert.strictEqual(route(s), o, 'штатный перелив при насыщении');
  const s2 = early(ON); busy(s2, p, 16); busy(s2, o, 15);
  assert.strictEqual(route(s2), o, 'с порогами то же самое');
});
ok('ранний перелив: недоступный сосед не считается, выбирается наименее загруженный из доступных', () => {
  const lps = [{}, {}, {}], p = pinnedOf(ON, lps), others = ['l1', 'l2', 'l3'].filter((id) => id !== p);
  for (const how of ['down', 'loading']) {
    const s = early(ON, lps); busy(s, p, 7); busy(s, others[0], 0); busy(s, others[1], 9);
    if (how === 'down') s.R(others[0]).down = true; else s.R(others[0]).loadingUntil = 100;
    assert.strictEqual(route(s), p, `${how}: доступный сосед 9, 7/9 — остаёмся`);
    busy(s, others[1], 2);
    assert.strictEqual(route(s), others[1], `${how}: доступный сосед 2, 7/2 — уходим`);
  }
  const p2 = pinnedOf(ON), o2 = p2 === 'l1' ? 'l2' : 'l1', s = early(ON);
  busy(s, p2, 7); s.R(o2).down = true; assert.strictEqual(route(s), p2, 'единственный сосед недоступен');
});
// префикс, который на пустом пуле закреплён за нодой id: фикстура с известной закреплённой нодой вместо условных проверок
const prefixFor = (rp, lps, id, burstApi = false) => {
  for (let k = 1; k <= 200; k++) if (route(early(rp, lps, burstApi), k) === id) return k;
  throw new Error(`нет префикса, закреплённого за ${id}`);
};
ok('ранний перелив: реплики с другим числом слотов и внешний API в сравнение не входят', () => {
  for (const big of ['l1', 'l2']) {
    const lps = [{ maxSeqs: big === 'l1' ? 32 : 16 }, { maxSeqs: big === 'l2' ? 32 : 16 }];
    const x = twoAt(ON, 7, 0, lps);
    assert.strictEqual(x.to, x.p, `${big} на 32 слота: пул неоднородный, сравнения нет`);
  }
  const lps = [{}, {}, { maxSeqs: 32 }], pre = prefixFor(ON, lps, 'l1');
  let s = early(ON, lps); busy(s, 'l1', 7); busy(s, 'l2', 2); busy(s, 'l3', 0);
  assert.strictEqual(route(s, pre), 'l2', 'из соседей берётся реплика с тем же числом слотов, а не пустая на 32');
  s = early(ON, lps); busy(s, 'l1', 7); busy(s, 'l2', 3); busy(s, 'l3', 0);
  assert.strictEqual(route(s, pre), 'l1', 'сосед с тем же числом слотов 3: разрыв 4, остаёмся');
  const rp = { ...ON, burst: false }, preApi = prefixFor(rp, [{}], 'l1', true);
  s = early(rp, [{}], true); busy(s, 'l1', 7);
  assert.strictEqual(route(s, preApi), 'l1', 'внешний API не сосед для раннего перелива');
});
ok('ранний перелив: из равных соседей берётся первый выход по порядку, без случайных чисел', () => {
  const lps = [{}, {}, {}], pre = prefixFor(ON, lps, 'l3');
  for (const seed of [1, 7, 42]) {
    const g = early(ON, lps).g, s = new Sim(g, seed); busy(s, 'l3', 7); busy(s, 'l1', 2); busy(s, 'l2', 2);
    const probe = new Sim(g, seed).rand();
    assert.strictEqual(route(s, pre), 'l1', `seed ${seed}: первый из равных`);
    assert.strictEqual(s.rand(), probe, `seed ${seed}: случайные числа не тратились`);
  }
  const s = early(ON, lps); busy(s, 'l3', 7); busy(s, 'l1', 2); busy(s, 'l2', 1);
  assert.strictEqual(route(s, pre), 'l2', 'наименее загруженный, даже если он не первый');
});
ok('ранний перелив выключен по умолчанию: прогоны старых сценариев на seed не меняются', () => {
  const run = (...set) => JSON.parse(main(['run', S('gateway.json'), '--duration', '120', '--seeds', '2', '--json', ...set.flatMap((x) => ['--set', x])]));
  const base = run();
  for (const set of [['@router.spillGap=4'], ['@router.spillRatio=1.2'], ['@router.spill=false'], ['@router.spillGap=0', '@router.spillRatio=0']]) {
    const r = run(...set), b = set[0] === '@router.spill=false' ? run('@router.spill=false') : base;
    if (set[0] === '@router.spill=false') {
      assert.deepStrictEqual(run('@router.spill=false', '@router.spillGap=4', '@router.spillRatio=1.2').runs, b.runs, 'spill=false: пороги не действуют');
      continue;
    }
    assert.deepStrictEqual(r.runs, base.runs, set.join(' '));
  }
  // недостижимые пороги: в gateway.json три LLM, у закреплённой два соседа. Маршруты те же, значит, и прогон тот же: выбор соседа не тратит случайных чисел
  assert.deepStrictEqual(run('@router.spillGap=100000', '@router.spillRatio=1000').runs, base.runs, 'недостижимые пороги');
  assert.deepStrictEqual(T.defaults('router').spillGap, 0); assert.deepStrictEqual(T.defaults('router').spillRatio, 0);
});
ok('ранний перелив: пороги видны в редакторе при affinity со spill и описаны в schema', () => {
  const f = (k) => T.TYPES.router.fields.find((x) => x.k === k);
  for (const k of ['spillGap', 'spillRatio']) {
    assert(f(k), k);
    assert(f(k).showIf({ strategy: 'affinity', spill: true }), k + ': виден при affinity со spill');
    assert(!f(k).showIf({ strategy: 'affinity', spill: false }), k + ': скрыт без spill');
    assert(!f(k).showIf({ strategy: 'least', spill: true }), k + ': скрыт без affinity');
  }
  assert(/запрос/.test(f('spillGap').label) && /0 — выкл/.test(f('spillGap').label), f('spillGap').label);
  assert(/раз/.test(f('spillRatio').label) && /0 — выкл/.test(f('spillRatio').label), f('spillRatio').label);
  const sch = main(['schema']);
  assert(/## Ранний перелив/.test(sch), 'раздел в schema');
  assert(/compare scenarios\/gateway\.json --set-b "@router\.spillGap=4" --set-b "@router\.spillRatio=1\.2"/.test(sch), 'команда сравнения');
  assert(/TTFT/.test(sch) && /кэш/.test(sch), 'про TTFT и кэш');
});

/* ---------- 429: лимит шлюза и лимит внешнего API — разные ошибки ---------- */
ok('API ответил 429: роутер с failover уходит на свою ноду', () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({ t: i * 0.02, prompt: 100, out: 60 }));
  const g = G([N('s', 'source', {}, { trace: tr(rows) }), N('r', 'router', { strategy: 'least', burst: true, failover: true }), N('l', 'llm', { maxSeqs: 1, queueMax: 10 }), N('a', 'api', { limit: 1 })], [['s', 'r'], ['r', 'l'], ['r', 'a']]);
  const s = steps(sim(g), 10), sm = s.summary(75, true);
  assert.strictEqual(sm.ok, 4); assert.deepStrictEqual(sm.errs, {}); assert(s.R('a').nErr >= 1, 'API должен был отказать');
});
ok('API ответил 429 без failover: клиент видит api_429', () => {
  const rows = Array.from({ length: 3 }, () => ({ t: 0, prompt: 100, out: 5 }));
  const sm = steps(sim(G([N('s', 'source', {}, { trace: tr(rows) }), N('a', 'api', { limit: 1 })], [['s', 'a']])), 3).summary(75, true);
  assert.deepStrictEqual(sm.errs, { api_429: 2 });
});
ok('шлюз повторяет 429 от API, но свой лимит не повторяет', () => {
  const rows = Array.from({ length: 2 }, () => ({ t: 0, prompt: 100, out: 5 }));
  let s = steps(sim(G([N('s', 'source', {}, { trace: tr(rows) }), N('g', 'gateway', { retries: 5, ms: 0 }), N('a', 'api', { limit: 1 })], [['s', 'g'], ['g', 'a']])), 5);
  assert.strictEqual(s.summary(75, true).ok, 2);
  const many = Array.from({ length: 10 }, () => ({ t: 0, prompt: 100, out: 5 }));
  s = steps(sim(G([N('s', 'source', {}, { trace: tr(many) }), N('g', 'gateway', { limit: 2, retries: 3 }), N('l', 'llm')], [['s', 'g'], ['g', 'l']])), 3);
  assert.deepStrictEqual(s.summary(75, true).errs, { 429: 8 }); assert.strictEqual(s.R('g').cRetry, 0);
});

/* ---------- промах без апстрима — не ответ ---------- */
ok('кэш ответов и классификатор без вызовов дальше: промах — ошибка', () => {
  const rows = Array.from({ length: 3 }, () => ({ t: 0, prompt: 100, out: 5 }));
  for (const [type, p] of [['cache', { hitPct: 0 }], ['classifier', { resolvePct: 0 }]]) {
    const sm = steps(sim(G([N('s', 'source', {}, { trace: tr(rows) }), N('x', type, p)], [['s', 'x']])), 2).summary(75, true);
    assert.deepStrictEqual(sm.errs, { no_upstream: 3 }, type);
  }
  const hit = steps(sim(G([N('s', 'source', {}, { trace: tr(rows) }), N('x', 'cache', { hitPct: 100 })], [['s', 'x']])), 2).summary(75, true);
  assert.strictEqual(hit.ok, 3);
});

ok('шлюз без выходов и агент без модельной ветки: ошибка, а не успех; промежуточный узел и конечный сервис работают', () => {
  const rows = Array.from({ length: 3 }, () => ({ t: 0, prompt: 100, out: 5 }));
  const run = (nodes, edges) => { const s = steps(sim(G([N('s', 'source', {}, { trace: tr(rows) }), ...nodes], [['s', nodes[0].id], ...edges])), 5); return [s, s.summary(75, true)]; };
  for (const [name, nodes, edges] of [
    ['шлюз без выходов', [N('g', 'gateway', { retries: 3 })], []],
    ['агент без выходов', [N('a', 'agent')], []],
    ['агент только с инструментами', [N('a', 'agent'), N('tl', 'tools')], [['a', 'tl']]],
    ['шлюз → агент только с инструментами', [N('g', 'gateway', { retries: 3 }), N('a', 'agent'), N('tl', 'tools')], [['g', 'a'], ['a', 'tl']]],
  ]) {
    const [s, sm] = run(nodes, edges);
    assert.strictEqual(sm.ok, 0, name); assert.deepStrictEqual(sm.errs, { no_upstream: 3 }, name);
    if (s.g.nodes.some((x) => x.id === 'tl')) assert.strictEqual(s.R('tl').nIn, 0, name + ': инструменты не вызывались');
  }
  const [s1, viaSvc] = run([N('a', 'agent', { steps: 2 }), N('x', 'service'), N('l', 'llm'), N('tl', 'tools')], [['a', 'x'], ['x', 'l'], ['a', 'tl']]);
  assert.strictEqual(viaSvc.ok, 3); assert.strictEqual(s1.R('l').nCalls, 6); assert.strictEqual(s1.R('tl').nIn, 3);
  assert.strictEqual(run([N('g', 'gateway'), N('a', 'agent', { steps: 2 }), N('r', 'router'), N('l', 'llm')], [['g', 'a'], ['a', 'r'], ['r', 'l']])[1].ok, 3);
  assert.strictEqual(run([N('x', 'service')], [])[1].ok, 3);   // обычный сервис без вызовов дальше — конечный узел
  assert.strictEqual(run([N('g', 'gateway'), N('x', 'service')], [['g', 'x']])[1].ok, 3);
});
ok('check: шлюз без выходов и агент только с инструментами', () => {
  const fs = require('fs'), os = require('os'), f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-')), 'dangling.json');
  fs.writeFileSync(f, JSON.stringify({ nodes: [{ id: 's', type: 'source' }, { id: 'g', type: 'gateway' }, { id: 's2', type: 'source' }, { id: 'a', type: 'agent' }, { id: 't', type: 'tools' }],
    edges: [{ from: 's', to: 'g' }, { from: 's2', to: 'a' }, { from: 'a', to: 't' }] }));
  const out = main(['check', f]);
  assert(/«Шлюз» никого не вызывает\. Запросы будут ошибкой «некуда слать»/.test(out), out);
  assert(/У агента «Агент» нет вызова модели/.test(out), out);
});

/* ---------- каскад: роли выходов по порядку на схеме и по доступности ---------- */
const casc = (ys, plan) => {   // каскад на три ноды; ys — координаты по вертикали (порядок вызовов при dir: h)
  const g = G([N('s', 'source', {}, { trace: tr(Array.from({ length: 40 }, (_, i) => ({ t: i * 0.25, prompt: 100, out: 5 }))) }), N('r', 'router', { strategy: 'cascade', easyPct: 70, escalatePct: 10 }),
    N('a', 'llm', {}, { y: ys[0] }), N('b', 'llm', {}, { y: ys[1] }), N('c', 'llm', {}, { y: ys[2] })], [['s', 'r'], ['r', 'a'], ['r', 'b'], ['r', 'c']]);
  return sim(g, { plan });
};
const roles = (s) => { const x = s.cascadeRoles('r'); return x && [x.small.to, x.big.to]; };
ok('каскад: малая — первый здоровый выход по порядку на схеме, большая — последний; средний трафика не получает', () => {
  const s = casc([100, 200, 300]); assert.deepStrictEqual(roles(s), ['a', 'c']);
  steps(s, 12); assert.strictEqual(s.R('b').nIn, 0); assert(s.R('a').nIn > 0 && s.R('c').nIn > 0);
  assert.deepStrictEqual(roles(casc([300, 200, 100])), ['c', 'a'], 'порядок задают координаты, не цена и не порядок в файле');
});
ok('каскад: роли сдвигаются на здоровые узлы; единственный здоровый выход получает всё', () => {
  const s = casc([100, 200, 300], [{ t: 0, m: 'kill', id: 'a' }]); steps(s, 0.02);
  assert.deepStrictEqual(roles(s), ['b', 'c']);
  const one = casc([100, 200, 300], [{ t: 0, m: 'kill', id: 'a' }, { t: 0, m: 'kill', id: 'c' }]); steps(one, 0.02);
  assert.deepStrictEqual(roles(one), ['b', 'b']);
  steps(one, 12); const sm = one.summary(75, true);
  assert.strictEqual(sm.ok, 40); assert.strictEqual(one.R('b').nCalls, 40, 'по вызову на запрос: эскалировать некуда');
  const none = casc([100, 200, 300], ['a', 'b', 'c'].map((id) => ({ t: 0, m: 'kill', id }))); steps(none, 0.02);
  assert.strictEqual(none.cascadeRoles('r'), null);
});
// Роли каскада задают координаты выходов: при dir h порядок сверху вниз, при dir v — слева направо. Перестановка
// координат на живой схеме меняет роли после перестроения рёбер. Малая модель отвечает 5 мс на токен, большая — 100.
for (const dir of ['h', 'v']) {
  ok(`каскад (${dir}): перестановка выходов на живой схеме меняет малую и большую модель и TPOT ответа`, () => {
    const at = (k) => (dir === 'h' ? { x: 0, y: k } : { x: k, y: 0 });
    const g = { ...G([N('r', 'router', { strategy: 'cascade', easyPct: 100, escalatePct: 0 }), N('fast', 'llm', { decodeTps: 200, cacheK: 0 }), N('slow', 'llm', { decodeTps: 10, cacheK: 0 })],
      [['r', 'fast'], ['r', 'slow']]), dir };
    Object.assign(g.nodes[1], at(100)); Object.assign(g.nodes[2], at(200));
    const s = sim(g), ask = () => { const req = { id: s.nextId++, src: 's', prefix: 0, prompt: 10, shared: 0, out: 11, tpot: null }; s.call('r', req, () => {}); steps(s, 3); return req; };
    assert.deepStrictEqual(roles(s), ['fast', 'slow']);
    near(ask().tpot, 5, 1e-9, 'малая — быстрая');
    Object.assign(g.nodes[1], at(200)); Object.assign(g.nodes[2], at(100)); s.touch();
    assert.deepStrictEqual(roles(s), ['slow', 'fast']);
    near(ask().tpot, 100, 1e-9, 'после перестановки малая — медленная');
    assert.deepStrictEqual([s.R('fast').nCalls, s.R('slow').nCalls], [1, 1]);
  });
}
ok('check: каскад с тремя выходами — предупреждение про средние узлы', () => {
  const fs = require('fs'), os = require('os'), f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-')), 'casc.json');
  const g = T.template('gateway', 'h'); g.nodes.find((x) => x.type === 'router').p.strategy = 'cascade'; fs.writeFileSync(f, JSON.stringify(g));
  const out = main(['check', f]);
  assert(/Каскад «Роутер»: выходов 3\. Малая модель — «LLM-1», большая — «LLM-3»/.test(out), out);
  assert(/Средние выходы \(«LLM-2»\) получают трафик, только если/.test(out), out);
  g.nodes.find((x) => x.type === 'router').p.strategy = 'least'; fs.writeFileSync(f, JSON.stringify(g));
  assert(!/Каскад/.test(main(['check', f])));
});

/* ---------- события ---------- */
ok('событие без годного времени не блокирует следующие', () => {
  const g = T.template('gateway', 'h'), llm = g.nodes.filter((x) => x.type === 'llm');
  const s = sim(g, { plan: [{ t: NaN, m: 'kill', id: llm[0].id }, { t: 1, m: 'kill', id: llm[1].id }] }); steps(s, 2);
  assert(s.R(llm[1].id).down && !s.R(llm[0].id).down);
  assert.throws(() => main(['run', S('gateway.json'), '--event', 'abc:kill:LLM-1', '--seeds', '1', '--duration', '5']), /не число секунд/);
});

/* ---------- нужно нод: у упёршегося пула только нижняя граница ---------- */
ok('нужно нод: при перегрузке — нижняя граница и подсказка capacity; в норме — точное число', () => {
  const hot = JSON.parse(main(['run', S('gateway.json'), '--set', 'traffic=4', '--seeds', '1', '--duration', '120', '--json']));
  assert.strictEqual(hot.needAtLeast, true); assert(hot.mean.need >= 4);
  const txt = main(['run', S('gateway.json'), '--set', 'traffic=4', '--seeds', '1', '--duration', '120']);
  assert(/\| Нужно нод при пороге \| ≥ \d+/.test(txt) && /capacity .* --traffic 4/.test(txt));
  const calm = JSON.parse(main(['run', S('gateway.json'), '--seeds', '2', '--json']));
  assert.strictEqual(calm.needAtLeast, false); assert.strictEqual(calm.mean.need, 4);
});
ok('нужно нод: ровно на пороге нет лишней ноды из-за округления', () => {
  const rows = Array.from({ length: 3 }, () => ({ t: 0, prompt: 10, out: 6000 }));
  const g = G([N('s', 'source', { timeout: 1000 }, { trace: tr(rows) }), N('l', 'llm', { maxSeqs: 4, decodeTps: 60, batchPenalty: 0 })], [['s', 'l']]);
  const sm = steps(sim(g), 90).summary(75, true);
  near(sm.peak, 0.75, 1e-6, 'пик'); assert.strictEqual(sm.need, 1); assert.strictEqual(sm.needAtLeast, false);
});

/* ---------- LLM: деньги, прогрев и сон; записано на 1292c47 ---------- */
ok('gateway на seed 1–3: поступления 891/932/1013 и те же итоги каждого прогона', () => {
  const r = JSON.parse(main(['run', S('gateway.json'), '--seed', '1', '--seeds', '3', '--duration', '120', '--warmup', '0', '--json']));
  const arrivals = r.runs.map((x) => x.arr);
  assert.deepStrictEqual(arrivals, [891, 932, 1013]);
  assert.deepStrictEqual(r.runs.map((x) => [x.ok, x.cost, x.util, x.peak, x.ttft95, x.tpot95, x.hit, x.tokOut]), [
    [817, 0.49999999999999545, 0.6957517361109938, 0.7946102167505232, 0.4762098192476756, 36.19504226469999, 0.6631527910286689, 256423.22883306083],
    [859, 0.49999999999999545, 0.7267873263887722, 0.7901558744415133, 0.5013091216349963, 35.93865841998058, 0.6641934579779165, 265497.7481503592],
    [911, 0.49999999999999545, 0.8119201388887974, 0.8764034792365397, 1.0495396628654348, 37.528370358261014, 0.6585223444571808, 277838.6422829584],
  ]);
});
ok('LLM: своя нода платит и в простое, и во сне; арендованная — только пока не спит', () => {
  const one = [{ t: 0, prompt: 100, out: 20, prefix: 0, shared: 0 }];
  const g = G([N('s', 'source', {}, { trace: one }), N('o', 'llm', { billing: 'own', costHour: 3600, sleepAfter: 2 }), N('u', 'source', {}, { trace: one }), N('h', 'llm', { billing: 'hour', costHour: 3600, sleepAfter: 2 })], [['s', 'o'], ['u', 'h']]);
  const s = sim(g, { seed: 1 }), seen = [];
  for (const sec of [1, 3, 10]) { steps(s, sec - s.t); seen.push(['o', 'h'].map((id) => [s.R(id).cost, s.R(id).paidT, s.R(id).asleep])); }
  const sm = s.summary(75, true), rep = s.nodeReport();
  assert.deepStrictEqual({ seen, cost: sm.cost, nOwn: sm.nOwn, ownIdleDay: sm.ownIdleDay, awake: rep.map((x) => x.awake), load: rep.map((x) => x.load) }, {
    seen: [[[1.0000000000000007, 1.0000000000000007, false], [1.0000000000000007, 1.0000000000000007, false]], [[2.99999999999998, 2.99999999999998, true], [2.349999999999994, 2.349999999999994, true]], [[9.999999999999831, 9.999999999999831, true], [2.349999999999994, 2.349999999999994, true]]],
    cost: 12.349999999999826, nOwn: 1, ownIdleDay: 23.97375, awake: [null, null, null, 0.23500000000000335], load: [null, 0.001093750000000019, null, 0.00465425531914895],
  });
});
ok('LLM: очередь стоит весь прогрев и разбирается после; спящую будит запрос и ждёт её загрузки', () => {
  // l: один слот и три в очереди, restore в 0,5 с ставит прогрев 2 с; запрос в 1 с получает down. z спит с 2 с, запрос в 4 с будит её на 1,5 с.
  const rows = [0, 0, 0, 0, 1].map((t) => ({ t, prompt: 100, out: 20, prefix: 0, shared: 0 }));
  const g = G([N('s', 'source', { timeout: 60 }, { trace: rows }), N('l', 'llm', { warmup: 2, maxSeqs: 1, queueMax: 5, decodeTps: 20, prefillTps: 1e5 }),
    N('u', 'source', { timeout: 60 }, { trace: [{ t: 4, prompt: 100, out: 20, prefix: 0, shared: 0 }] }), N('z', 'llm', { warmup: 1.5, sleepAfter: 1, decodeTps: 20, prefillTps: 1e5 })], [['s', 'l'], ['u', 'z']]);
  const s = sim(g, { seed: 1, plan: [{ t: 0.5, m: 'restore', id: 'l' }] }), at = (id) => { const r = s.R(id); return [r.active.length, r.queue.length, r.loadingUntil > s.t, r.asleep, r.waking]; };
  const tl = [];
  for (let i = 1; i <= 100; i++) { s.step(STEP * 10); if (i % 5 === 0) tl.push([at('l'), at('z')]); }
  const sm = s.summary(75, true), L = (a, q, load) => [a, q, load, false, false], Z = (a, q, load, asleep, waking) => [a, q, load, asleep, waking];
  assert.deepStrictEqual(tl, [
    [L(1, 3, true), Z(0, 0, false, false, false)], [L(1, 3, true), Z(0, 0, false, false, false)], [L(1, 3, true), Z(0, 0, false, true, false)], [L(1, 3, true), Z(0, 0, false, true, false)],
    [L(1, 3, false), Z(0, 0, false, true, false)], [L(1, 3, false), Z(0, 0, false, true, false)], [L(1, 2, false), Z(0, 0, false, true, false)], [L(1, 2, false), Z(0, 0, false, true, false)],
    [L(1, 1, false), Z(0, 1, true, false, true)], [L(1, 1, false), Z(0, 1, true, false, true)], [L(1, 0, false), Z(0, 1, true, false, true)], [L(1, 0, false), Z(1, 0, false, false, false)],
    [L(0, 0, false), Z(1, 0, false, false, false)], [L(0, 0, false), Z(0, 0, false, false, false)], [L(0, 0, false), Z(0, 0, false, false, false)], [L(0, 0, false), Z(0, 0, false, true, false)],
    [L(0, 0, false), Z(0, 0, false, true, false)], [L(0, 0, false), Z(0, 0, false, true, false)], [L(0, 0, false), Z(0, 0, false, true, false)], [L(0, 0, false), Z(0, 0, false, true, false)],
  ]);
  assert.deepStrictEqual({ ok: sm.ok, errs: sm.errs, ttft: [sm.ttft50, sm.ttft95], e2e: [sm.e2e50, sm.e2e95], tpot: [sm.tpot50, sm.tpot95], paused: [s.R('l').pausedT, s.R('z').pausedT], cost: [s.R('l').cost, s.R('z').cost] }, {
    ok: 5, errs: { down: 1 }, ttft: [3.151000000000001, 5.350999999999996], e2e: [4.200000000000001, 6.399999999999993], tpot: [50, 155.26315789473688], paused: [2.0000000000000004, 1.5000000000000002], cost: [0.013888888888888853, 0.006666666666666667],
  });
});

/* ---------- vLLM-физика: конкуренция prefill/decode и единый KV-пул ---------- */
ok('vLLM chunked prefill: prefill замедляет decode при maxBatchedTokens > 0 и не замедляет при 0; меньший бюджет снижает TPOT ценой TTFT', () => {
  const run = (maxBatchedTokens) => {
    // Запрос 1 уже генерирует (decode); запрос 2 приходит с длинным prefill на 12 000 токенов (1 с чистого prefill)
    const rows = [
      { t: 0, prompt: 10, out: 120, shared: 0, prefix: 'a' },
      { t: 0.2, prompt: 12000, out: 20, shared: 0, prefix: 'b' },
    ];
    const g = G([N('s', 'source', { timeout: 60 }, { trace: rows }), N('l', 'llm', { prefillTps: 12000, decodeTps: 60, batchPenalty: 0, maxBatchedTokens, cacheK: 0 })], [['s', 'l']]);
    const s = steps(sim(g), 10);
    return { sm: s.summary(75, true), done: s.done.slice() };
  };
  const off = run(0), small = run(512), large = run(4096);
  near(off.sm.tpot50, 1000 / 60, 1e-6, 'при maxBatchedTokens=0 prefill не тормозит decode');
  assert(small.sm.tpot95 > off.sm.tpot95 && large.sm.tpot95 > small.sm.tpot95, `TPOT растёт с бюджетом чанка: off=${off.sm.tpot95}, small=${small.sm.tpot95}, large=${large.sm.tpot95}`);
  assert(small.sm.ttft95 > large.sm.ttft95, `меньший чанк увеличивает TTFT длинного промпта: small=${small.sm.ttft95}, large=${large.sm.ttft95}`);
});

ok('vLLM chunked prefill: одиночный запрос и prefill на границе шага (wall=0) без NaN и без сдвига TTFT', () => {
  const g1 = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 37, out: 20 }]) }), N('l', 'llm', { prefillTps: 1000, decodeTps: 30, batchPenalty: 0, maxBatchedTokens: 2048, cacheK: 0 })], [['s', 'l']]);
  const s1 = steps(sim(g1), 5).summary(75, true);
  assert(Number.isFinite(s1.ttft50) && s1.ttft50 < 0.09, `одиночный TTFT не искажён: ${s1.ttft50}`);
  // prompt = 120 при prefillTps = 12000 → need = 0.01 = dt ровно (wall === 0)
  const g2 = G([N('s', 'source', {}, { trace: tr([{ t: 0, prompt: 120, out: 20 }]) }), N('l', 'llm', { prefillTps: 12000, decodeTps: 60, batchPenalty: 0, maxBatchedTokens: 2048, cacheK: 0 })], [['s', 'l']]);
  const s2 = steps(sim(g2), 5).summary(75, true);
  assert(Number.isFinite(s2.ttft50) && Number.isFinite(s2.tpot50), `граница шага без NaN: ttft=${s2.ttft50}, tpot=${s2.tpot50}`);
});

ok('vLLM KV-пул: дедупликация общего префикса разной длины, сжатие кэша, очередь и чистое освобождение kvPinned', () => {
  // cacheK=10 (10 000 токенов). Запрос 1: shared 4000, prompt 5000, out 1000 → kvPinned = 4000 + 2000 = 6000.
  // Запрос 2 (тот же префикс, shared 5000, prompt 6000, out 1000): добавит (2000 хвост) + (5000-4000 префикс) = 3000 → итого 9000 <= 10000 (влезают вдвоём!).
  // Запрос 3 (без общего префикса, prompt 2500, out 500 = 3000): не влезает (9000 + 3000 > 10000) → ждёт в очереди до завершения запроса 1.
  const rows = [
    { t: 0, prefix: 'sys', shared: 4000, prompt: 5000, out: 1000 },
    { t: 0.1, prefix: 'sys', shared: 5000, prompt: 6000, out: 1000 },
    { t: 0.2, prefix: 'other', shared: 0, prompt: 2500, out: 500 },
  ];
  const g = G([N('s', 'source', { timeout: 60 }, { trace: rows }), N('l', 'llm', { maxSeqs: 32, cacheK: 10, prefillTps: 1e6, decodeTps: 200, batchPenalty: 0, maxBatchedTokens: 2048 })], [['s', 'l']]);
  const s = sim(g), r = s.R('l');
  steps(s, 0.3);
  assert.strictEqual(r.active.length, 2, 'два запроса с общим префиксом поместились по дедуплицированному KV');
  assert.strictEqual(r.queue.length, 1, 'третий ждёт освобождения KV-памяти');
  assert.strictEqual(r.kvPinned, 9000, 'kvPinned точно равен 5000 (max префикс) + 2000 + 2000');
  // После завершения всех запросов kvPinned и pin полностью обнуляются, а закреплённый префикс попал в кэш
  steps(s, 20);
  assert.strictEqual(s.summary(75, true).ok, 3);
  assert.strictEqual(r.kvPinned, 0);
  assert.strictEqual(r.pin.size, 0);
  assert(r.cache.has('Ps:sys'), 'префикс записался в кэш даже при высокой занятости KV');
});

ok('vLLM KV-пул: не зацикливается при evict со старейшим закреплённым префиксом; kv_oom не повторяется шлюзом; роутер и автоскейлер видят KV-нагрузку', () => {
  // 1) evict при старейшем закреплённом ключе не зависает
  const cache = require('../nodes/llm/cache.js');
  const st = { cache: new Map(), cacheUsed: 0 };
  const pin = new Map([['P1', { lens: [500], len: 500 }]]);
  cache.put(st, 'P1', { len: 500, size: 500 }, 1000, pin);
  cache.put(st, 'U2', { len: 0, size: 400 }, 1000, pin);
  cache.evict(st, 500, null, pin);
  assert(st.cache.has('P1') && !st.cache.has('U2') && st.cacheUsed === 500);
  cache.evict(st, 0, null, pin); // все оставшиеся закреплены — должен завершиться
  assert(st.cache.has('P1'));

  // 2) kv_oom не повторяется шлюзом
  const gOom = G([N('s', 'source', {}, { trace: [{ t: 0, prompt: 1500, out: 100, shared: 0, prefix: 'x' }] }), N('gw', 'gateway', { ms: 0, retries: 3 }), N('l', 'llm', { cacheK: 1 })], [['s', 'gw'], ['gw', 'l']]);
  const sOom = steps(sim(gOom), 2);
  assert.strictEqual(sOom.R('l').nIn, 1, 'шлюз не повторяет kv_oom');
  assert.strictEqual(sOom.summary(75, true).errs.kv_oom, 1);

  // 3) роутер переливает с KV-насыщенной ноды и будит спящую реплику при давлении по KV
  const gRt = G([
    N('s', 'source', { timeout: 60 }, { trace: [{ t: 0, prompt: 9600, out: 400, shared: 0, prefix: 'p1' }, { t: 0.1, prompt: 2000, out: 200, shared: 0, prefix: 'p2' }] }),
    N('rt', 'router', { strategy: 'affinity', spill: true }),
    N('l1', 'llm', { maxSeqs: 32, cacheK: 10, prefillTps: 1e6, decodeTps: 50, sleepAfter: 10, warmup: 0 }),
    N('l2', 'llm', { maxSeqs: 32, cacheK: 10, prefillTps: 1e6, decodeTps: 50, sleepAfter: 10, warmup: 0 }),
  ], [['s', 'rt'], ['rt', 'l1'], ['rt', 'l2']]);
  const sRt = sim(gRt);
  sRt.R('l2').asleep = true;
  steps(sRt, 0.2);
  assert(sRt.R('l1').kvPinned >= 9500 || sRt.R('l2').kvPinned > 0, 'первый запрос насытил KV');
  assert.strictEqual(sRt.R('l2').asleep, false, 'автоскейлер разбудил вторую реплику из-за KV-давления');
});

ok('vLLM KV-пул: строгий FCFS не пускает короткий запрос в обход головы очереди; роутер с failover обходит kv_oom на узел с большим cacheK', () => {
  // 1) FCFS: cacheK=10 (10 000 токенов). Запрос 1 занимает 7000; запрос 2 (5000) встаёт в голову очереди;
  // запрос 3 (200) не должен проскочить вперёд запроса 2, хотя 7000 + 200 <= 10 000.
  const fcfsRows = [
    { t: 0, prompt: 6000, out: 1000, shared: 0, prefix: 'a' },
    { t: 0.1, prompt: 4000, out: 1000, shared: 0, prefix: 'b' },
    { t: 0.2, prompt: 100, out: 100, shared: 0, prefix: 'c' },
  ];
  const gFcfs = G([N('s', 'source', { timeout: 60 }, { trace: fcfsRows }), N('l', 'llm', { maxSeqs: 32, cacheK: 10, prefillTps: 1e6, decodeTps: 100, batchPenalty: 0 })], [['s', 'l']]);
  const sFcfs = sim(gFcfs), rFcfs = sFcfs.R('l');
  steps(sFcfs, 0.3);
  assert.strictEqual(rFcfs.active.length, 1, 'короткий запрос не обогнал голову очереди');
  assert.strictEqual(rFcfs.queue.length, 2, 'оба ожидающих стоят в очереди в порядке FCFS');
  steps(sFcfs, 30);
  assert.strictEqual(sFcfs.summary(75, true).ok, 3);

  // 2) Гетерогенный пул: узел lSmall (cacheK=1) возвращает kv_oom на запрос в 2000 токенов,
  // роутер с failover=true переводит его на lBig (cacheK=10), а при одном узле не повторяет.
  const bigReq = [{ t: 0, prompt: 1500, out: 500, shared: 0, prefix: 'x' }];
  const gFail = G([
    N('s', 'source', { timeout: 60 }, { trace: bigReq }),
    N('rt', 'router', { strategy: 'rr', failover: true, burst: false }),
    N('lSmall', 'llm', { cacheK: 1, prefillTps: 1e6, decodeTps: 200 }),
    N('lBig', 'llm', { cacheK: 10, prefillTps: 1e6, decodeTps: 200 }),
  ], [['s', 'rt'], ['rt', 'lSmall'], ['rt', 'lBig']]);
  const sFail = steps(sim(gFail), 5);
  assert.strictEqual(sFail.R('lSmall').nIn, 1, 'малый узел получил одну попытку');
  assert.strictEqual(sFail.R('lBig').nIn, 1, 'failover перенаправил kv_oom на крупный узел');
  assert.strictEqual(sFail.summary(75, true).ok, 1, 'запрос выполнен после failover');
});

ok('vLLM KV-пул: незакреплённый хвост кэшированного префикса подрезается при нехватке памяти; put не переполняет пул', () => {
  // 1) Контрпример Codex: cacheK=10 (10 000 токенов). Префикс P (9000) закэширован; затем приходят
  // запрос 1 (shared=1000, prompt=1000, out=1000 → пинит только 1000 токенов P, kvPinned=2000) и
  // запрос 2 (prompt=7000, out=1000 → +8000, kvPinned=10 000). Хвост P сверх 1000 должен подрезаться до 1000.
  const rows = [
    { t: 0, prefix: 'sys', shared: 9000, prompt: 9000, out: 10 },
    { t: 2, prefix: 'sys', shared: 1000, prompt: 1000, out: 1000 },
    { t: 2.05, prefix: 'other', shared: 0, prompt: 7000, out: 1000 },
  ];
  const g = G([N('s', 'source', { timeout: 60 }, { trace: rows }), N('l', 'llm', { maxSeqs: 32, cacheK: 10, prefillTps: 1e6, decodeTps: 100, batchPenalty: 0 })], [['s', 'l']]);
  const s = sim(g), r = s.R('l');
  steps(s, 2.2);
  assert.strictEqual(r.active.length, 2);
  assert.strictEqual(r.kvPinned, 10000);
  const pe = r.cache.get('Ps:sys');
  assert(pe && pe.size === 1000 && pe.len === 1000, `хвост закреплённого префикса подрезан до 1000: ${JSON.stringify(pe)}`);
  assert(r.cacheUsed <= 1000, `незакреплённые токены кэша не переполняют пул: cacheUsed=${r.cacheUsed}`);

  // 2) put не вставляет незакреплённую запись, которая вместе с закреплённым полом превышает бюджет
  const cache = require('../nodes/llm/cache.js');
  const st = { cache: new Map(), cacheUsed: 0 };
  const pin = new Map([['P1', { lens: [8000], len: 8000 }]]);
  cache.put(st, 'P1', { len: 8000, size: 8000 }, 10000, pin);
  cache.put(st, 'U1', { len: 0, size: 5000 }, 10000, pin); // 8000 + 5000 > 10000 → отказ
  assert(!st.cache.has('U1') && st.cacheUsed === 8000, `U1 не должен переполнять пул: cacheUsed=${st.cacheUsed}`);
  cache.put(st, 'U2', { len: 0, size: 2000 }, 10000, pin); // 8000 + 2000 <= 10000 → проходит
  assert(st.cache.has('U2') && st.cacheUsed === 10000);
});

ok('vLLM chunked prefill: TTFT фиксируется по фактическому выходу первого токена (учитывает последующую конкуренцию)', () => {
  // Контрпример Codex: prefillTps=12000, decodeTps=60, batchPenalty=0, maxBatchedTokens=2048.
  // Два одновременных запроса: короткий (prompt=48, out=1) и длинный (prompt=12000, out=10).
  // У однотокенного запроса TTFT и E2E должны совпадать (оба ~190 мс, а не 41 мс vs 190 мс).
  const rows = [
    { t: 0, prompt: 48, out: 1, shared: 0, prefix: 'a' },
    { t: 0, prompt: 12000, out: 10, shared: 0, prefix: 'b' },
  ];
  const g = G([N('s', 'source', { timeout: 60 }, { trace: rows }), N('l', 'llm', { prefillTps: 12000, decodeTps: 60, batchPenalty: 0, maxBatchedTokens: 2048, cacheK: 0 })], [['s', 'l']]);
  const s = steps(sim(g), 5);
  assert.strictEqual(s.done.length, 2);
  const shortDone = s.done.find((d) => d.e2e < 0.5);
  assert(shortDone, 'короткий запрос завершился');
  assert(shortDone.ttft > 0.15, `TTFT учитывает конкуренцию на следующих шагах: ttft=${shortDone.ttft}`);
  assert(Math.abs(shortDone.e2e - shortDone.ttft) <= 0.015, `для out=1 TTFT и E2E совпадают с точностью до шага: ttft=${shortDone.ttft}, e2e=${shortDone.e2e}`);
});

/* ---------- внешний API: prefillTps, itpm/otpm, priceCacheWrite ---------- */
ok('API prefillTps: TTFT зависит от fresh-токенов и кэша, замедляется slow и совпадает с базой при 0', () => {
  const runOne = (apiP, prompt, plan) => {
    y = 0;
    const g = G([N('s', 'source', { timeout: 60 }, { trace: [{ t: 0, prompt, out: 1, shared: 0, prefix: 'p' }] }), N('a', 'api', { ttftMs: 200, tps: 1000, ...apiP })], [['s', 'a']]);
    const s = steps(sim(g, { seed: 7, plan }), 15);
    assert.strictEqual(s.summary(75, true).ok, 1);
    assert.strictEqual(s.resT.a.length, 1);
    return s.resT.a[0];
  };
  // При prefillTps = 0 длина промпта не меняет TTFT.
  const base2k = runOne({ prefillTps: 0 }, 2000);
  const base6k = runOne({ prefillTps: 0 }, 6000);
  near(base2k, base6k, 1e-12, 'prefillTps=0 не зависит от длины промпта');

  // При prefillTps = 1000 и одинаковом seed: mean(2k) = 2.2 с, mean(4k) = 4.2 с.
  const t2k = runOne({ prefillTps: 1000 }, 2000);
  const t4k = runOne({ prefillTps: 1000 }, 4000);
  near(t4k / t2k, 4.2 / 2.2, 0.02, 'TTFT масштабируется с fresh / prefillTps');

  // Событие slow замедляет оба слагаемых TTFT в 3 раза.
  const tSlow = runOne({ prefillTps: 1000 }, 2000, [{ t: 0, id: 'a', m: 'setSlow', a: true }]);
  near(tSlow / t2k, 3, 0.02, 'slow замедляет и базовый TTFT, и prefill в 3 раза');

  // Попадание в кэш уменьшает fresh и ускоряет TTFT; bust убирает кэш и возвращает полный prefill.
  y = 0;
  const rows = [
    { t: 0, prompt: 4000, out: 1, shared: 3000, prefix: 'p' },
    { t: 15, prompt: 4000, out: 1, shared: 3000, prefix: 'p' },
    { t: 25, prompt: 4000, out: 1, shared: 3000, prefix: 'p' },
  ];
  const gCache = G([N('s', 'source', { timeout: 60 }, { trace: rows }), N('a', 'api', { ttftMs: 200, tps: 1000, prefillTps: 1000, cacheTtl: 300 })], [['s', 'a']]);
  const sCache = steps(sim(gCache, { seed: 7, plan: [{ t: 24, id: 's', m: 'flag', a: ['bust', true] }] }), 35);
  assert.strictEqual(sCache.resT.a.length, 3);
  assert.strictEqual(sCache.R('a').tCached, 3000);
  const [tMiss, tHit, tBust] = sCache.resT.a;
  assert(tHit < tMiss * 0.5, `кэш-попадание ускорило TTFT: miss=${tMiss}, hit=${tHit}`);
  assert(tBust > tHit * 2, `bust вернул полный prefill: hit=${tHit}, bust=${tBust}`);
});

ok('API itpm и otpm: ограничение, пополнение, возврат при таймауте и сброс при kill', () => {
  // 1) itpm: 60 000 ток/мин (1000 ток/с), два запроса по 25k проходят, 3-й падает с api_429; через 5 с (+5k -> 15k) падает, через 16 с (+16k -> 26k) проходит.
  y = 0;
  const iRows = [
    { t: 0, prompt: 25000, out: 1, shared: 0, prefix: 'a' },
    { t: 0, prompt: 25000, out: 1, shared: 0, prefix: 'b' },
    { t: 0, prompt: 25000, out: 1, shared: 0, prefix: 'c' },
    { t: 5, prompt: 25000, out: 1, shared: 0, prefix: 'd' },
    { t: 16, prompt: 25000, out: 1, shared: 0, prefix: 'e' },
  ];
  const sI = steps(sim(G([N('s', 'source', { timeout: 60 }, { trace: iRows }), N('a', 'api', { ttftMs: 50, tps: 1000, itpm: 60000 })], [['s', 'a']])), 20);
  const smI = sI.summary(75, true);
  assert.strictEqual(smI.ok, 3, 'два на старте + один после пополнения itpm');
  assert.strictEqual(smI.errs.api_429, 2, 'два лишних запроса отклонены по itpm');

  // 2) otpm: резерв при приёме и возврат невыданных токенов при таймауте (до TTFT и во время декода).
  y = 0;
  const oPreRows = [
    { t: 0, prompt: 100, out: 500, shared: 0, prefix: 'a' },   // таймаут на 0.5 с до TTFT (1.0 с): g = 0, возврат 500
    { t: 0.6, prompt: 100, out: 500, shared: 0, prefix: 'b' }, // без возврата осталось бы ~106, а с возвратом проходит 500
  ];
  const sPre = steps(sim(G([N('s', 'source', { timeout: 0.5 }, { trace: oPreRows }), N('a', 'api', { ttftMs: 1000, tps: 100, otpm: 600 })], [['s', 'a']])), 10);
  // Второй запрос тоже не укладывается в 0.5 с до TTFT=1 с, поэтому смотрим именно, что он не получил api_429, а был принят API (nCalls === 2).
  assert.strictEqual(sPre.R('a').nCalls, 2, 'оба запроса приняты: таймаут первого до TTFT вернул весь резерв otpm');
  assert.strictEqual(sPre.summary(75, true).errs.api_429 || 0, 0);

  // Частичный декод при таймауте возвращает невыданные токены в otpm.
  y = 0;
  const gDirect = G([N('a', 'api', { ttftMs: 10, tps: 100, otpm: 600 })], []);
  const sDir = sim(gDirect);
  const api = sDir.registry.get('api');
  const req1 = { id: 1, src: 'c', prefix: 0, session: null, prompt: 100, shared: 0, out: 500, tpot: null, dead: false, deadAt: 0 };
  const log = [];
  api.onRequest(sDir.ctx, sDir.node('a'), sDir.R('a'), req1, (ok, err) => log.push([1, ok, err ?? null]));
  steps(sDir, 0.2); // выдано ~19 токенов (< 500), остаток otpm пока ~102
  req1.dead = true; req1.deadAt = sDir.t;
  steps(sDir, 0.02); // срабатывает отмена / возврат невыданных ~481 токена
  // Верхняя граница возврата: сгенерированные (~19) токены НЕ вернулись, поэтому out=595 должен получить api_429.
  const overLog = [];
  api.onRequest(sDir.ctx, sDir.node('a'), sDir.R('a'), { id: 99, src: 'c', prefix: 0, session: null, prompt: 100, shared: 0, out: 595, tpot: null, dead: false, deadAt: 0 }, (ok, err) => overLog.push([ok, err ?? null]));
  assert.deepStrictEqual(overLog, [[false, 'api_429']], 'сгенерированные до таймаута токены не возвращаются в otpm');
  const req2 = { id: 2, src: 'c', prefix: 0, session: null, prompt: 100, shared: 0, out: 550, tpot: null, dead: false, deadAt: 0 };
  api.onRequest(sDir.ctx, sDir.node('a'), sDir.R('a'), req2, (ok, err) => log.push([2, ok, err ?? null]));
  steps(sDir, 6);
  assert.deepStrictEqual(log, [[1, false, 'timeout'], [2, true, null]], 'частичный декод при таймауте вернул невыданные токены в otpm');

  // Субшаговый приход нового запроса сразу после таймаута (до следующего тика onStep) видит освобождённый otpm.
  y = 0;
  const subG = G([
    N('s', 'source', { timeout: 1.015 }, { trace: [{ t: 0, prompt: 100, out: 100 }, { t: 1.02, prompt: 100, out: 100 }] }),
    N('g', 'gateway', { ms: 5, retries: 0 }),
    N('a', 'api', { ttftMs: 2000, tps: 100, otpm: 100 }),
  ], [['s', 'g'], ['g', 'a']]);
  const sSub = steps(sim(subG), 3);
  assert.strictEqual(sSub.R('a').nCalls, 2, 'второй запрос после таймаута до тика onStep принят без ложного api_429');
  assert.strictEqual(sSub.summary(75, true).errs.api_429 || 0, 0);

  // Субшаговый routeInfo после таймаута также видит освобождённый otpm (роутер не переливает на перегруженного соседа).
  y = 0;
  const rSub = sim(G([N('a', 'api', { ttftMs: 2000, tps: 100, otpm: 100 })], []));
  const rSubApi = rSub.registry.get('api');
  const sr1 = { id: 1, src: 'c', prefix: 0, session: null, prompt: 100, shared: 0, out: 100, tpot: null, dead: false, deadAt: 0 };
  rSubApi.onRequest(rSub.ctx, rSub.node('a'), rSub.R('a'), sr1, () => {});
  assert.strictEqual(rSub.ctx.routeInfo('a').saturated, true);
  sr1.dead = true; sr1.deadAt = rSub.t; // таймаут до следующего тика onStep
  assert.strictEqual(rSub.ctx.routeInfo('a').saturated, false, 'routeInfo видит освобождённый otpm до тика onStep');

  // 3) kill сбрасывает ведра itpm и otpm.
  y = 0;
  const gKill = G([
    N('s', 'source', { timeout: 60 }, { trace: [{ t: 0, prompt: 6000, out: 100 }, { t: 0.21, prompt: 6000, out: 100 }] }),
    N('a', 'api', { ttftMs: 10, tps: 1000, itpm: 6000, otpm: 100 }),
  ], [['s', 'a']]);
  const sKill = steps(sim(gKill, { plan: [{ t: 0.1, id: 'a', m: 'kill' }, { t: 0.2, id: 'a', m: 'restore' }] }), 2);
  assert.strictEqual(sKill.R('a').nCalls, 2, 'после kill+restore ведра itpm/otpm сбросились до полной ёмкости');
  assert.strictEqual(sKill.summary(75, true).errs.api_429 || 0, 0);
});

ok('API priceCacheWrite: оплата записи в кэш при cacheTtl > 0 и откат на priceIn при cacheTtl = 0 / noCache / 0', () => {
  // 1) Общий префикс: запись дельты, попадание, рост префикса, учёт priceOut.
  y = 0;
  const pRows = [
    { t: 0, prompt: 1000, out: 100, shared: 800, prefix: 'p' },  // miss: 200*3 + 800*3.75 + 100*10 = 4600 / 1e6 = 0.0046
    { t: 1, prompt: 1000, out: 100, shared: 800, prefix: 'p' },  // hit:  200*3 + 800*0.3  + 100*10 = 1840 / 1e6 = 0.00184
    { t: 2, prompt: 1200, out: 100, shared: 1000, prefix: 'p' }, // growth (+200 write): 200*3 + 200*3.75 + 800*0.3 + 100*10 = 2590 / 1e6 = 0.00259
  ];
  const sP = steps(sim(G([N('s', 'source', { timeout: 60 }, { trace: pRows }), N('a', 'api', { ttftMs: 50, tps: 1000, priceIn: 3, priceCacheWrite: 3.75, priceCached: 0.3, priceOut: 10, cacheTtl: 300 })], [['s', 'a']])), 5);
  near(sP.R('a').cost, (4600 + 1840 + 2590) / 1e6, 1e-12, 'стоимость записи/чтения общего префикса и выхода');

  // 2) Сессия: весь свежий промпт пишется в кэш провайдера по priceCacheWrite, затем прирастает только дельта.
  y = 0;
  const sRows = [
    { t: 0, prompt: 500, out: 100, shared: 0, prefix: 'x', session: 'u1' }, // miss: 500*3.75 + 100*10 = 2875 / 1e6
    { t: 2, prompt: 800, out: 1, shared: 0, prefix: 'x', session: 'u1' },   // hit(600): 200*3.75 + 600*0.3 + 1*10 = 940 / 1e6
  ];
  const sSess = steps(sim(G([N('s', 'source', { timeout: 60 }, { trace: sRows }), N('a', 'api', { ttftMs: 50, tps: 1000, priceIn: 3, priceCacheWrite: 3.75, priceCached: 0.3, priceOut: 10, cacheTtl: 300 })], [['s', 'a']])), 5);
  near(sSess.R('a').cost, (2875 + 940) / 1e6, 1e-12, 'сессия оплачивает свежие токены по priceCacheWrite и кэш по priceCached');

  // 3) Откат на priceIn: при cacheTtl=0, при bust (noCache) и при priceCacheWrite=0.
  const runCost = (apiP, plan) => {
    y = 0;
    const g = G([N('s', 'source', { timeout: 60 }, { trace: [{ t: 1, prompt: 1000, out: 1, shared: 800, prefix: 'p' }] }), N('a', 'api', { ttftMs: 50, tps: 1000, priceIn: 3, priceCached: 0.3, priceOut: 0, ...apiP })], [['s', 'a']]);
    return steps(sim(g, { plan }), 3).R('a').cost;
  };
  near(runCost({ cacheTtl: 0, priceCacheWrite: 3.75 }), 3000 / 1e6, 1e-12, 'cacheTtl=0 отключает priceCacheWrite');
  near(runCost({ cacheTtl: 300, priceCacheWrite: 3.75 }, [{ t: 0, id: 's', m: 'flag', a: ['bust', true] }]), 3000 / 1e6, 1e-12, 'noCache/bust отключает priceCacheWrite');
  near(runCost({ cacheTtl: 300, priceCacheWrite: 0 }), 3000 / 1e6, 1e-12, 'priceCacheWrite=0 тарифицирует свежие по priceIn');

  // 4) Отменённые запросы не платят priceCacheWrite за незаписанный кэш (префикс до TTFT, сессия во время декода).
  y = 0;
  const sCanPre = steps(sim(G([
    N('s', 'source', { timeout: 0.2 }, { trace: [{ t: 0, prompt: 1000, out: 10, shared: 1000, prefix: 'p' }] }),
    N('a', 'api', { ttftMs: 1000, tps: 100, priceIn: 1, priceCacheWrite: 4, priceCached: 0.1, priceOut: 0, cacheTtl: 300 }),
  ], [['s', 'a']])), 2);
  assert.strictEqual(sCanPre.R('a').cache.size, 0, 'отмена до TTFT не записала префикс в кэш');
  near(sCanPre.R('a').cost, 1000 / 1e6, 1e-12, 'отмена до TTFT оплачивается по priceIn, а не priceCacheWrite');

  y = 0;
  const sCanSess = steps(sim(G([
    N('s', 'source', { timeout: 0.3 }, { trace: [{ t: 0, prompt: 1000, out: 500, shared: 0, prefix: 'x', session: 'u1' }] }),
    N('a', 'api', { ttftMs: 10, tps: 100, priceIn: 1, priceCacheWrite: 4, priceCached: 0.1, priceOut: 0, cacheTtl: 300 }),
  ], [['s', 'a']])), 2);
  assert.strictEqual(sCanSess.R('a').cache.size, 0, 'отмена в декоде не записала сессию в кэш');
  near(sCanSess.R('a').cost, 1000 / 1e6, 1e-12, 'отмена сессии в декоде оплачивается по priceIn');

  // Комбинированный shared + session: при успехе без двойной тарификации; при отмене в декоде — priceCacheWrite только за записанный shared.
  y = 0;
  const sCombOk = steps(sim(G([
    N('s', 'source', { timeout: 60 }, { trace: [{ t: 0, prompt: 1000, out: 10, shared: 600, prefix: 'p', session: 'u2' }] }),
    N('a', 'api', { ttftMs: 10, tps: 1000, priceIn: 1, priceCacheWrite: 4, priceCached: 0.1, priceOut: 0, cacheTtl: 300 }),
  ], [['s', 'a']])), 2);
  near(sCombOk.R('a').cost, 4000 / 1e6, 1e-12, 'shared + session при успехе без двойной оплаты');

  // Правка priceIn во время полёта запроса не даёт отрицательную стоимость при фиксации cacheWrite.
  y = 0;
  const sLiveEdit = sim(G([N('a', 'api', { ttftMs: 500, tps: 1000, priceIn: 1, priceCacheWrite: 4, priceCached: 0.1, priceOut: 0, cacheTtl: 300 })], []));
  sLiveEdit.registry.get('api').onRequest(sLiveEdit.ctx, sLiveEdit.node('a'), sLiveEdit.R('a'), { id: 1, src: 'c', prefix: 'p', session: 'u1', prompt: 1000, shared: 600, out: 10, tpot: null, dead: false, deadAt: 0 }, () => {});
  sLiveEdit.node('a').p.priceIn = 10;
  steps(sLiveEdit, 3);
  near(sLiveEdit.R('a').cost, 4000 / 1e6, 1e-12, 'правка priceIn в полёте не искажает итоговую цену записи в кэш');

  y = 0;
  const sCombCan = steps(sim(G([
    N('s', 'source', { timeout: 0.3 }, { trace: [{ t: 0, prompt: 1000, out: 500, shared: 600, prefix: 'p', session: 'u2' }] }),
    N('a', 'api', { ttftMs: 10, tps: 100, priceIn: 1, priceCacheWrite: 4, priceCached: 0.1, priceOut: 0, cacheTtl: 300 }),
  ], [['s', 'a']])), 2);
  near(sCombCan.R('a').cost, (600 * 4 + 400 * 1) / 1e6, 1e-12, 'shared + session при отмене в декоде: write только за префикс');

  // 5) Точка безубыточности (even) недоступна при активном priceCacheWrite > 0 и cacheTtl > 0.
  const runEven = (apiP) => {
    y = 0;
    const g = G([
      N('s', 'source', { rps: 2, prompt: 1000, out: 100 }),
      N('l', 'llm', { costHour: 5 }),
      N('a', 'api', { priceIn: 3, priceCached: 0.3, priceOut: 15, ...apiP }),
    ], [['s', 'l']]);
    return steps(sim(g), 10).summary(75, true).even;
  };
  assert.strictEqual(runEven({ cacheTtl: 300, priceCacheWrite: 3.75 }), null, 'even = null при активном priceCacheWrite');
  assert.notStrictEqual(runEven({ cacheTtl: 300, priceCacheWrite: 0 }), null, 'even считается при priceCacheWrite = 0');
  assert.notStrictEqual(runEven({ cacheTtl: 0, priceCacheWrite: 3.75 }), null, 'even считается при cacheTtl = 0');
});

ok('API cache expiry: истёкший во время TTFT префикс не восстанавливает старую длину', () => {
  y = 0;
  const s = sim(G([N('a', 'api', { ttftMs: 500, tps: 1000, cacheTtl: 1 })], []));
  const api = s.registry.get('api');
  const mk = (id, shared) => ({ id, src: 'c', prefix: 'p', session: null, prompt: 1000, shared, out: 1, tpot: null, dead: false, deadAt: 0 });
  // 1) Прогреваем префикс длиной 1000; TTFT завершится на t1 ~ 0.5..1 с, exp = t1 + 1.
  api.onRequest(s.ctx, s.node('a'), s.R('a'), mk(1, 1000), () => {});
  steps(s, 2);
  const entry = s.R('a').cache.get('Pc:p');
  assert(entry && entry.len === 1000, 'префикс 1000 записан в кэш');
  // 2) До истечения exp принимаем запрос с shared=10; его TTFT закончится ПОСЛЕ exp.
  while (s.t < entry.exp - 0.05) s.step(STEP);
  api.onRequest(s.ctx, s.node('a'), s.R('a'), mk(2, 10), () => {});
  while (s.R('a').busy > 0) s.step(STEP);
  // 3) Третий запрос с shared=1000 должен получить только 10 токенов из кэша, а не 1000.
  const beforeCached = s.R('a').tCached;
  api.onRequest(s.ctx, s.node('a'), s.R('a'), mk(3, 1000), () => {});
  assert.strictEqual(s.R('a').tCached - beforeCached, 10, 'истёкший за время TTFT префикс не сохранил длину 1000');
});

/* ---------- check: замечания к некорректному сценарию ---------- */
ok('check: числа строкой, неизвестные ключи, диапазон, неприменимые события, кэш без вызовов', () => {
  const fs = require('fs'), os = require('os'), f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-')), 'bad.json');
  fs.writeFileSync(f, JSON.stringify({ nodes: [{ id: 's', type: 'source', p: { rps: '100', foo: 1, timeout: 0 } }, { id: 'c', type: 'cache', p: { hitPct: 0 } }, { id: 'l', type: 'llm', p: {} }],
    edges: [{ from: 's', to: 'c' }], events: [{ t: 5, do: 'spike', node: 'l' }] }));
  const out = main(['check', f]);
  for (const re of [/rps: нужно число/, /неизвестный параметр foo/, /timeout: 0 вне допустимого диапазона/, /spike .* ничего не меняет/, /Кэш ответов» никого не вызывает\. Промахи/]) assert(re.test(out), re);
});

console.log(`\nВсё в порядке, проверок модели: ${n}.`);
