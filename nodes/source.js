'use strict';
// A traffic source: the client. Each step it starts its new requests, either the rows of a recorded trace that are due
// or a Poisson number at rps times the spike and the daily profile. A synthetic request draws its prompt tail, answer
// length and prefix from the source's own traffic generator, so another source never shifts its stream and the same id
// repeats it. A request goes to the current children in diagram order; an interactive one is abandoned at its timeout,
// a batch one at its deadline. The core counts the arrival and records the single finish of the request.
const field = require('./field.js');
const { lognormal, poisson } = require('../core/random.js');
const { hourOfDay } = require('../core/clock.js');

const BLOAT = 20000;                      // the "every scenario in the prompt" antipattern, tokens
const MAX_PREFIXES = 10000;

// The share of the peak rate now: three times during a spike, and on the daily profile a bell around 14:00 above the
// night share.
function rate(ctx, node, state) {
  const p = node.p, now = ctx.now();
  let m = state.spikeUntil > now ? 3 : 1;
  if (p.profile === 'day') {
    let d = Math.abs(hourOfDay(now) - 14); d = Math.min(d, 24 - d);
    const f = Math.min(100, Math.max(0, p.nightPct)) / 100;
    m *= f + (1 - f) * Math.exp(-(d / 4.5) * (d / 4.5));
  }
  return m;
}

// A prefix in 0..K-1 by Zipf's law, one number of rnd. The cumulative weights of the last K are kept on the source.
function zipf(state, K, rnd) {
  K = Math.min(MAX_PREFIXES, Math.max(1, Math.round(K) || 1));
  let c = state.prefixWeights;
  if (!c || c.length !== K) {
    c = new Float64Array(K);
    let s = 0;
    for (let i = 1; i <= K; i++) { s += 1 / i; c[i - 1] = s; }
    state.prefixWeights = c;
  }
  const x = rnd() * c[K - 1];
  let lo = 0, hi = K - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (c[m] < x) lo = m + 1; else hi = m; }
  return lo;
}

// One new request; row is a row of the recorded trace, if the source replays one.
function spawn(ctx, node, state, row) {
  const p = node.p; const id = ctx.requestId();
  let shared, prompt, out, prefix, session = null;
  if (row) {
    prompt = Math.max(1, Math.round(row.prompt)); out = Math.max(1, Math.round(row.out));
    if (row.shared != null) {
      shared = Math.min(prompt, Math.round(row.shared));
      prefix = row.prefix != null ? row.prefix : 0;
    } else if (row.prefix != null) {
      shared = Math.min(prompt, Math.round(prompt * Math.min(100, Math.max(0, p.sharedPct)) / 100));
      prefix = row.prefix;
    } else {
      shared = 0;
      prefix = id;
    }
    if (row.session != null) session = 'T' + row.session;
  } else {
    const rnd = ctx.traffic(node.id);
    shared = Math.round(p.prompt * Math.min(100, Math.max(0, p.sharedPct)) / 100);
    const tail = (p.prompt - shared) * (0.5 + rnd());
    out = Math.max(4, Math.round(p.out * lognormal(0.6, rnd))); prefix = zipf(state, p.prefixes, rnd);
    prompt = Math.max(1, Math.round(shared + tail));
  }
  if (state.bloat) { shared += BLOAT; prompt += BLOAT; }
  const batch = p.klass === 'batch';
  const req = {
    id, src: node.id, t0: ctx.now(), prompt, shared, out, prefix,
    session, tft: null, tpot: null, dead: false, closed: false, batch, noCache: state.bust,
  };
  const finish = ctx.arrive(node, req);
  if (!ctx.children(node.id).length) return finish(false, 'no_upstream');
  ctx.callChildren(node, req, finish);
  ctx.after(Math.max(0.1, batch ? p.deadline : p.timeout), () => { if (!req.closed) { req.dead = true; req.deadAt = ctx.now(); finish(false, 'timeout'); } });
}

function onStep(ctx, node, state, dt) {
  if (state.down) return;
  if (node.trace) {                       // recorded traffic: the rows by time; traceRate compresses time
    const tr = node.trace, k = node.traceRate > 0 ? node.traceRate : 1;
    while (state.ti < tr.length && tr[state.ti].t / k <= ctx.now()) spawn(ctx, node, state, tr[state.ti++]);
    return;
  }
  const m = poisson(node.p.rps * rate(ctx, node, state) * dt, ctx.traffic(node.id));
  for (let i = 0; i < m; i++) spawn(ctx, node, state);
}

// A source takes no calls.
const onRequest = (ctx, node, state, req, finish) => finish(false, 'down');

module.exports = {
  id: 'source',
  family: Object.freeze({ id: 'source', behavior: () => ({ onRequest, onStep }) }),
  label: ['Client', 'Клиент'],
  group: ['Traffic', 'Трафик'],
  icon: 'M9 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 16c0-3 2.7-5 6-5s6 2 6 5',
  actions: ['spike', 'bust', 'bloat'],
  fields: [
    field('rps', ['Requests per second', 'Запросов в секунду'], 8, { min: 0, max: 2000 }),
    field('prompt', ['Prompt length, tokens', 'Промпт, токенов'], 3000, { min: 1 }),
    field('sharedPct', ['Shared prefix, % of prompt', 'Общий префикс, % промпта'], 70, { min: 0, max: 100 }),
    field('prefixes', ['Distinct prefixes', 'Разных префиксов'], 20, { min: 1, max: MAX_PREFIXES }),
    field('out', ['Response length, tokens', 'Ответ, токенов'], 300, { min: 1 }),
    field('profile', ['Traffic profile', 'Профиль нагрузки'], 'flat', { g: ['Traffic profile and priority', 'Профиль и срочность'], options: [['flat', ['Steady', 'Ровный']], ['day', ['Daily, daytime peak', 'Суточный, пик днём']]] }),
    field('nightPct', ['Night traffic, % of peak', 'Ночью, % от пика'], 15, { min: 0, max: 100, showIf: (p) => p.profile === 'day' }),
    field('klass', ['Priority', 'Срочность'], 'interactive', { options: [['interactive', ['Interactive (a user is waiting)', 'Срочные: ответа ждёт человек']], ['batch', ['Batch (can wait)', 'Пакетные: могут подождать']]] }),
    field('timeout', ['Timeout, s', 'Таймаут, с'], 60, { min: 1, showIf: (p) => p.klass !== 'batch' }),
    field('deadline', ['Deadline, s', 'Срок выполнения, с'], 1800, { min: 1, showIf: (p) => p.klass === 'batch' }),
  ],
};
