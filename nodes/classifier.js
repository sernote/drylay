'use strict';
// A small decision model in front of the LLM. Every request pays for the tokens it reads, at the call. After its
// response time it answers a share of the requests itself, with no generation; the rest keep trimPct % of their
// shared prefix, cut once per request, and go to the current children. The answer decision reads the run's shared
// generator once per request. A classifier that went down during its response time still passes the request on.
const field = require('./field.js');

function onRequest(ctx, node, state, req, finish) {
  const p = node.p; state.cLook++;
  state.cost += p.tokens * p.price / 1e6;
  ctx.after(p.ms / 1000 * ctx.slowFactor(state), () => {
    if (req.dead) return finish(false, 'timeout');
    if (ctx.random() < p.resolvePct / 100) { state.cHit++; req.tft = ctx.now(); req.tpot = null; return finish(true); }
    if (p.trimPct < 100 && !req.trimmed) {
      const keep = Math.round(req.shared * Math.max(0, p.trimPct) / 100);
      req.prompt -= req.shared - keep; req.shared = keep; req.trimmed = true;
    }
    if (!ctx.children(node.id).length) return finish(false, 'no_upstream');
    ctx.callChildren(node, req, finish);
  });
}

module.exports = {
  id: 'classifier',
  family: Object.freeze({ id: 'classifier', behavior: () => ({ onRequest }) }),
  label: ['Classifier', 'Классификатор'],
  group: ['Ingress', 'Вход'],
  icon: 'M3 3h12l-4.5 6v5l-3 1.5V9z',
  fields: [
    field('ms', ['Response time, ms', 'Время ответа, мс'], 100, { min: 0 }),
    field('tokens', ['Tokens read per request', 'Читает токенов на запрос'], 1000, { min: 0 }),
    field('price', ['Price per million tokens, $', 'Цена за млн токенов, $'], 0.05, { min: 0 }),
    field('resolvePct', ['Requests resolved without the LLM, %', 'Решает сам, без LLM, % запросов'], 0, { min: 0, max: 100 }),
    field('trimPct', ['Shared prefix retained, %', 'Оставляет от общего префикса, %'], 100, { min: 0, max: 100 }),
  ],
};
