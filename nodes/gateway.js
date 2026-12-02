'use strict';
// An LLM gateway. Its own rate limit answers 429 at once; then, after its processing time, it calls its current
// children in diagram order and retries a failed attempt with a backoff of 50 ms, 100 ms, … A retry drops only the
// generation of the failed attempt. Errors that noRetry names and a request the client abandoned are not retried.
// The processing time is read at the call. A gateway that went down during it still makes the attempt.
const field = require('./field.js');
const { takeToken, noRetry } = require('../core/limits.js');

function onRequest(ctx, node, state, req, finish) {
  const p = node.p;
  if (!takeToken(state, p.limit, ctx.now())) return finish(false, '429');
  if (!ctx.children(node.id).length) return finish(false, 'no_upstream');
  const tpot = req.tpot;
  const attempt = (k) => {
    ctx.callChildren(node, req, (ok, err) => {
      if (ok || req.dead || k >= p.retries || noRetry(err)) return finish(ok, err);
      state.cRetry++; req.tpot = tpot;
      ctx.after(0.05 * Math.pow(2, k), () => attempt(k + 1));
    });
  };
  ctx.after(p.ms / 1000 * ctx.slowFactor(state), () => attempt(0));
}

module.exports = {
  id: 'gateway',
  family: Object.freeze({ id: 'gateway', behavior: () => ({ onRequest }) }),
  label: ['Gateway', 'Шлюз'],
  group: ['Ingress', 'Вход'],
  icon: 'M3 16V7a6 6 0 0 1 12 0v9M2 16h14M9 10v3',
  fields: [
    field('ms', ['Processing latency, ms', 'Своя задержка, мс'], 5, { min: 0 }),
    field('limit', ['Rate limit, rps (0 for unlimited)', 'Лимит, rps (0 — без лимита)'], 0, { min: 0 }),
    field('retries', ['Retries on failure', 'Повторов при ошибке'], 1, { min: 0, max: 5 }),
  ],
};
