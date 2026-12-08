'use strict';
// An LLM gateway. Its own rate limit answers 429 at once; then, after its processing time, it calls its current
// children in diagram order and retries a failed attempt with exponential backoff (retryBackoffMs, 2×, …). An optional
// per-attempt timeout cancels a stalled upstream attempt while the client is still alive, and a rolling retry budget
// caps retries as a share of incoming traffic. A retry drops only the generation of the failed attempt. Errors that
// noRetry names (other than a gateway-triggered attempt timeout) and a request the client abandoned are not retried.
// The processing time is read at the call. A gateway that went down during it still makes the attempt.
const field = require('./field.js');
const { takeToken, noRetry } = require('../core/limits.js');

const BUDGET_SLOTS = 100;
const SLOT_SEC = 0.1;   // 10 s rolling window at 0.1 s granularity, matching simulator window

function syncBudget(state, now) {
  const slot = Math.floor(now / SLOT_SEC + 1e-9);
  let b = state.retryBudget;
  if (!b) {
    b = { slot, inS: new Int32Array(BUDGET_SLOTS), reS: new Int32Array(BUDGET_SLOTS), inSum: 0, reSum: 0 };
    state.retryBudget = b;
    return b;
  }
  const diff = slot - b.slot;
  if (diff > 0) {
    if (diff >= BUDGET_SLOTS) {
      b.inS.fill(0); b.reS.fill(0); b.inSum = 0; b.reSum = 0;
    } else {
      for (let i = 1; i <= diff; i++) {
        const idx = (b.slot + i) % BUDGET_SLOTS;
        b.inSum -= b.inS[idx]; b.reSum -= b.reS[idx];
        b.inS[idx] = 0; b.reS[idx] = 0;
      }
    }
    b.slot = slot;
  }
  return b;
}

function recordArrival(state, now) {
  const b = syncBudget(state, now);
  b.inS[b.slot % BUDGET_SLOTS]++;
  b.inSum++;
}

function recordRetry(state, now) {
  const b = syncBudget(state, now);
  b.reS[b.slot % BUDGET_SLOTS]++;
  b.reSum++;
}

function takeBudget(state, pct, now) {
  const b = syncBudget(state, now);
  if ((b.reSum + 1) * 100 > b.inSum * pct) return false;
  b.reS[b.slot % BUDGET_SLOTS]++;
  b.reSum++;
  return true;
}

function syncTrim(req, aReq) {
  if (!aReq.trimmed || req.trimmed) return;
  req.prompt -= req.shared - aReq.shared;
  req.shared = aReq.shared;
  req.trimmed = true;
}

function makeAttemptReq(req, ctrl) {
  return {
    ...req,
    get dead() { return ctrl.dead || req.dead; },
    get deadAt() {
      const a = ctrl.deadAt, b = req.dead ? req.deadAt : null;
      if (a == null) return b;
      if (b == null) return a;
      return a < b ? a : b;
    },
  };
}

function onAttemptTimeout(box) {
  const x = box.ref;
  if (!x) return;
  box.ref = null;
  x.ctrl.dead = true;
  if (x.req.dead) { x.ctrl.deadAt = x.req.deadAt; return x.finish(false, 'timeout'); }
  x.ctrl.deadAt = x.now();
  syncTrim(x.req, x.aReq);
  x.retry();
}

function onRequest(ctx, node, state, req, finish) {
  const p = node.p;
  if (!takeToken(state, p.limit, ctx.now())) return finish(false, '429');
  if (!ctx.children(node.id).length) return finish(false, 'no_upstream');
  recordArrival(state, ctx.now());
  const tpot = req.tpot;
  const retryBase = (p.retryBackoffMs != null ? Math.max(0, p.retryBackoffMs) : 50) / 1000;
  const dispatchRetry = (k, err) => {
    if (req.dead) return finish(false, 'timeout');
    if (p.retryBudget > 0) {
      if (!takeBudget(state, p.retryBudget, ctx.now())) return finish(false, err);
    } else {
      recordRetry(state, ctx.now());
    }
    state.cRetry++; req.tpot = tpot;
    attempt(k + 1);
  };
  const handleResult = (k, ok, err, timedOut) => {
    if (ok || req.dead || k >= p.retries || (!timedOut && noRetry(err))) return finish(ok, err);
    const delay = retryBase * Math.pow(2, k);
    if (!(p.retryBudget > 0) && !(p.attemptTimeout > 0)) {
      recordRetry(state, ctx.now());
      state.cRetry++; req.tpot = tpot;
      ctx.after(delay, () => attempt(k + 1));
      return;
    }
    ctx.after(delay, () => dispatchRetry(k, err));
  };
  const attempt = (k) => {
    if (!(p.attemptTimeout > 0)) {
      ctx.callChildren(node, req, (ok, err) => handleResult(k, ok, err, false));
      return;
    }
    if (req.dead) return finish(false, 'timeout');
    const ctrl = { dead: false, deadAt: null };
    const aReq = makeAttemptReq(req, ctrl);
    const box = { ref: { ctrl, aReq, req, finish, now: ctx.now, retry: () => handleResult(k, false, 'timeout', true) } };
    ctx.callChildren(node, aReq, (ok, err) => {
      if (!box.ref) return;
      box.ref = null;
      syncTrim(req, aReq);
      if (ok) {
        req.tft = aReq.tft;
        req.tpot = aReq.tpot;
        req.prompt = aReq.prompt;
        req.shared = aReq.shared;
        if (aReq.trimmed) req.trimmed = true;
        if (aReq.session != null && req.session == null) req.session = aReq.session;
      }
      handleResult(k, ok, err, false);
    });
    if (box.ref) ctx.after(p.attemptTimeout, onAttemptTimeout.bind(null, box));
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
    field('attemptTimeout', ['Attempt timeout, s (0 for none)', 'Таймаут попытки, с (0 — выкл.)'], 0, { min: 0, advanced: true }),
    field('retryBudget', ['Retry budget, % of requests (0 for unlimited)', 'Бюджет повторов, % запросов (0 — без лимита)'], 0, { min: 0, max: 100, advanced: true }),
    field('retryBackoffMs', ['Retry backoff, ms', 'Задержка повтора, мс'], 50, { min: 0, advanced: true }),
  ],
};
