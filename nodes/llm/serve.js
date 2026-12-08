'use strict';
// Serving on an LLM node: admission into the batch (bounded by maxSeqs and the unified KV pool cacheK), chunked
// prefill sharing GPU time with decode via maxBatchedTokens, decode slowed down by each neighbor in the batch, the
// prefix cache written when a prefill ends and when an answer ends, and the busy slot and prefill shares of each step.
// state.active holds the admitted jobs, state.queue the interactive ones waiting for a slot or KV room, state.bq the
// batch ones waiting for their share of slots and KV room.
const cache = require('./cache.js');
const { purge } = require('../../core/queue.js');

// Whether a batch job may take a slot now: no interactive job waits, a slot is free and the batch share is not full.
const canBatch = (node, state) => !state.queue.length && state.active.length < node.p.maxSeqs && state.nBatch < Math.floor(node.p.maxSeqs * node.p.batchCap / 100);

// Tokens already counted in state.kvPinned that also sit in state.cache under an active shared prefix key.
function pinnedCacheOverlap(state) {
  if (!state.pin || !state.pin.size) return 0;
  let overlap = 0;
  for (const [pk, p] of state.pin) {
    const e = state.cache.get(pk);
    if (e) overlap += Math.min(e.size, p.len);
  }
  return overlap;
}

// Physical KV tokens occupied on the node (active pinned requests + unpinned prefix cache), clamped to kvCap when > 0.
function kvUsed(state, kvCap) {
  const unpinned = Math.max(0, state.cacheUsed - pinnedCacheOverlap(state));
  const total = (state.kvPinned || 0) + unpinned;
  return kvCap > 0 ? Math.min(kvCap, total) : state.cacheUsed;
}

// Effective cap for state.cache so total physical KV stays within kvCap. If extraKey is an actively pinned prefix
// being written for the first time (or grown), its pinned tokens are already paid for in kvPinned.
function cacheBudget(state, kvCap, extraKey, extraSize) {
  let overlap = pinnedCacheOverlap(state);
  if (extraKey && state.pin && state.pin.has(extraKey)) {
    const p = state.pin.get(extraKey), prev = state.cache.get(extraKey);
    const prevOv = prev ? Math.min(prev.size, p.len) : 0;
    const nextOv = Math.min(extraSize, p.len);
    if (nextOv > prevOv) overlap += nextOv - prevOv;
  }
  return Math.max(0, kvCap - (state.kvPinned || 0) + overlap);
}

// Incremental KV tokens needed to admit req (reserving prompt + out, deduplicating any already-pinned shared prefix).
function kvNeed(state, req) {
  const pk = req.shared > 0 && !req.noCache ? 'P' + req.src + ':' + req.prefix : null;
  const plen = pk ? Math.min(req.shared, req.prompt) : 0;
  const curPin = pk && state.pin && state.pin.get(pk) ? state.pin.get(pk).len : 0;
  return (req.prompt + req.out - plen) + Math.max(0, plen - curPin);
}

const canFitKv = (state, req, kvCap) => !(kvCap > 0) || (state.kvPinned || 0) + kvNeed(state, req) <= kvCap;

// Admits a job: reads cache hits first, then pins its KV reservation and shrinks inactive prefix cache if needed.
function admit(state, job, kvCap) {
  const req = job.req; let cached = 0;
  if (!req.noCache) {
    const pk = 'P' + req.src + ':' + req.prefix;
    if (req.session != null) cached = cache.sessionHit(state, req, pk);
    if (req.shared > 0) { const e = cache.touch(state, pk); if (e) cached = Math.max(cached, Math.min(e.len, req.shared, req.prompt)); }
  }
  const pk = req.shared > 0 && !req.noCache ? 'P' + req.src + ':' + req.prefix : null;
  const plen = pk ? Math.min(req.shared, req.prompt) : 0;
  job.pk = pk; job.plen = plen; job.kvOwn = req.prompt + req.out - plen;
  state.kvPinned = (state.kvPinned || 0) + job.kvOwn;
  if (pk) {
    if (!state.pin) state.pin = new Map();
    let entry = state.pin.get(pk);
    if (!entry) { entry = { lens: [], len: 0 }; state.pin.set(pk, entry); }
    entry.lens.push(plen);
    if (plen > entry.len) { state.kvPinned += plen - entry.len; entry.len = plen; }
  }
  if (kvCap > 0) cache.evict(state, cacheBudget(state, kvCap), null, state.pin);
  job.pre = Math.max(1, req.prompt - cached); job.dec = job.n = req.out;
  state.cPrompt += req.prompt; state.cCached += cached;
  state.nCalls++; state.tIn += req.prompt - cached; state.tCached += cached;   // answer tokens are counted as they are generated
  if (job.b) state.nBatch++;
  state.active.push(job);
}

function drop(state, i) {
  const j = state.active[i]; state.active.splice(i, 1);
  if (j.b) state.nBatch--;
  state.kvPinned = Math.max(0, (state.kvPinned || 0) - (j.kvOwn || 0));
  if (j.pk && state.pin && state.pin.has(j.pk)) {
    const entry = state.pin.get(j.pk), idx = entry.lens.indexOf(j.plen);
    if (idx >= 0) entry.lens.splice(idx, 1);
    const oldMax = entry.len, newMax = entry.lens.length ? Math.max(...entry.lens) : 0;
    if (!entry.lens.length) state.pin.delete(j.pk); else entry.len = newMax;
    state.kvPinned = Math.max(0, state.kvPinned - (oldMax - newMax));
  }
  if (!state.active.length) { state.kvPinned = 0; if (state.pin) state.pin.clear(); }
  return j;
}

function reapActive(state) {
  const a = state.active;
  for (let i = a.length - 1; i >= 0; i--) {
    if (a[i].req.dead) { const j = drop(state, i); j.fin(false, 'timeout'); }   // a timeout during generation is not a lack of slots
  }
}

// A request arrives: if it cannot fit even in an empty KV pool, reject with kv_oom without counting it as shed load;
// nKvOom counts these rejections for the node's report.
// Otherwise take a slot + KV reservation or wait in queue. Nothing is admitted while the model loads.
function enqueue(ctx, node, state, req, fin) {
  const p = node.p, kvCap = p.cacheK * 1000;
  if (kvCap > 0 && req.prompt + req.out > kvCap) { state.nKvOom = (state.nKvOom || 0) + 1; fin(false, 'kv_oom'); return; }
  const job = { req, fin, pre: 0, dec: 0, n: 0, pk: null, plen: 0, kvOwn: 0, msPerTokenBase: null, msPerTokenOffset: 0, paused0: null, b: !!req.batch };
  if (job.b) {
    if (state.loadingUntil <= ctx.now() && !state.bq.length) {
      if (!canBatch(node, state) || !canFitKv(state, req, kvCap)) reapActive(state);
      if (canBatch(node, state) && canFitKv(state, req, kvCap)) { admit(state, job, kvCap); return; }
    }
    if (state.bq.length < 5000 || purge(state, 'bq') < 5000) state.bq.push(job);
    else { state.nShed++; fin(false, 'queue_full'); }
    return;
  }
  if (state.loadingUntil <= ctx.now() && !state.queue.length) {
    if (state.active.length >= p.maxSeqs || !canFitKv(state, req, kvCap)) reapActive(state);
    if (state.active.length < p.maxSeqs && canFitKv(state, req, kvCap)) { admit(state, job, kvCap); return; }
  }
  if (state.queue.length < p.queueMax || purge(state, 'queue') < p.queueMax) state.queue.push(job);
  else { state.nShed++; fin(false, 'queue_full'); }
}

// One step of dt seconds of a loaded node, then the waiting jobs take free slots and KV room.
function step(ctx, node, state, dt) {
  const a = state.active; if (!a.length && !state.queue.length && !state.bq.length) return;
  const p = node.p, now = ctx.now(), slow = ctx.slowFactor(state), cap = p.cacheK * 1000;
  const preCap = p.prefillTps / slow;
  const decRate = p.decodeTps / slow / (1 + p.batchPenalty / 100 * Math.max(0, a.length - 1));
  const slotShare = Math.min(1, a.length / Math.max(1, p.maxSeqs)) * dt; state.slotT += slotShare; state.dSlot += slotShare;
  // The share of the KV pool reserved by the active requests. Only pinned reservations count: an inactive prefix
  // cache filling the rest of the pool is reuse, not pressure, and it gives way to the next admission.
  const kvShare = cap > 0 ? Math.min(1, (state.kvPinned || 0) / cap) * dt : 0; state.kvT += kvShare; state.dKv += kvShare;
  reapActive(state);
  let nPre = 0; for (const j of a) if (j.pre > 0) nPre++;
  const nDec = a.length - nPre, budget = p.maxBatchedTokens || 0;
  let preShareCap = 1;
  if (budget > 0 && nPre > 0 && nDec > 0) {
    const chunk = Math.max(1, budget - nDec);
    const tPre = chunk / preCap, tDec = 1 / decRate;
    preShareCap = tPre / (tPre + tDec);
  }
  const preRate = (preCap * preShareCap) / Math.max(1, nPre);
  let preUsed = 0;
  // Pass 1: Prefill
  const stepPre = preRate * dt;
  for (let i = a.length - 1; i >= 0; i--) {
    const j = a[i], req = j.req;
    if (!(j.pre > 0)) { j._preDoneAt = null; continue; }
    if (j.pre > stepPre) { j.pre -= stepPre; preUsed += stepPre; j._preDoneAt = null; continue; }
    const need = j.pre / preRate;
    preUsed += j.pre; j.pre = 0; j._preDoneAt = Math.min(dt, need);
    if (req.shared > 0 && !req.noCache && cap > 0) {   // a prefix id keeps the longest prefix seen under it
      const pk = 'P' + req.src + ':' + req.prefix, o = state.cache.get(pk);
      if (!o || o.len < req.shared) cache.put(state, pk, { len: req.shared, size: req.shared }, cacheBudget(state, cap, pk, req.shared), state.pin);
      else cache.touch(state, pk);
    }
  }
  const tPreUsed = preUsed / preCap;
  const dtDec = budget > 0 ? Math.max(0, dt - tPreUsed) : dt;
  // Pass 2: Decode
  for (let i = a.length - 1; i >= 0; i--) {
    const j = a[i], req = j.req;
    if (j.pre > 0) { j._preDoneAt = null; continue; }
    let wall, left, effRate;
    if (j._preDoneAt != null) {
      wall = dt - j._preDoneAt;
      left = budget > 0 ? Math.min(dtDec, wall) : wall;
      effRate = wall > 1e-12 && left > 1e-12 ? decRate * (left / wall) : decRate;
      j._preDoneAt = null;
    } else {
      wall = dt;
      left = dtDec;
      effRate = dt > 1e-12 && left > 1e-12 ? decRate * (left / dt) : decRate;
    }
    if (left > 0) {
      const doneBefore = j.n - j.dec;
      const gen = Math.min(j.dec, decRate * left); j.dec -= gen; state.cTok += gen; state.tOut += gen;
      const doneAfter = j.n - j.dec;
      // Record TTFT when the first output token actually finishes, so later prefill contention or pauses are reflected.
      if (j.paused0 == null && doneAfter >= 1 - 1e-9) {
        req.tft = now - wall + Math.min(wall, Math.max(0, 1 - doneBefore) / effRate);
        j.paused0 = state.pausedT;
      }
      // TPOT = (last token − first) / (n − 1): base ms/token plus correction for speed changes (batch size or prefill
      // contention). At constant speed the correction is zero and TPOT is exactly 1000 / speed.
      const tokensAfterFirst = Math.min(gen, doneAfter - 1);
      if (tokensAfterFirst > 1e-9) {
        const msPerToken = 1000 / effRate;
        if (j.msPerTokenBase == null) j.msPerTokenBase = msPerToken;
        j.msPerTokenOffset += tokensAfterFirst * (msPerToken - j.msPerTokenBase);
      }
    }
    if (j.dec <= 1e-9) {
      if (j.paused0 == null) req.tft = now - wall;
      drop(state, i);
      req.tpot = j.n > 1 && j.msPerTokenBase != null ? j.msPerTokenBase + (j.msPerTokenOffset + (state.pausedT - j.paused0) * 1000) / (j.n - 1) : null;
      if (cap > 0) {
        const all = req.prompt + req.out, tail = Math.max(0, all - req.shared);
        if (req.noCache) cache.put(state, 'U' + req.id + ':' + req.prompt, { len: 0, size: all }, cacheBudget(state, cap), state.pin);
        else if (req.session != null) {   // the tail on top of the prefix if the prefix lies whole; otherwise the whole session as its own entry
          const pk = 'P' + req.src + ':' + req.prefix, pe = req.shared > 0 ? state.cache.get(pk) : null, onTop = req.shared === 0 || (pe && pe.len >= req.shared);
          cache.put(state, 'S' + req.session, onTop ? { len: all, size: tail, pk, plen: req.shared, own: false } : { len: all, size: all, pk, plen: req.shared, own: true }, cacheBudget(state, cap), state.pin);
        } else cache.put(state, 'U' + req.id, { len: 0, size: tail }, cacheBudget(state, cap), state.pin);
      }
      j.fin(true);
    }
  }
  const preShare = preUsed / preCap; state.preT += preShare; state.dPre += preShare;
  while (a.length < p.maxSeqs && state.queue.length) {
    const j = state.queue[0];
    if (j.req.dead) { state.queue.shift(); state.nShed++; j.fin(false, 'timeout'); continue; }
    if (cap > 0 && j.req.prompt + j.req.out > cap) { state.queue.shift(); state.nKvOom = (state.nKvOom || 0) + 1; j.fin(false, 'kv_oom'); continue; }
    if (!canFitKv(state, j.req, cap)) break;
    state.queue.shift();
    admit(state, j, cap);
  }
  while (state.bq.length && canBatch(node, state)) {
    const j = state.bq[0];
    if (j.req.dead) { state.bq.shift(); state.nShed++; j.fin(false, 'timeout'); continue; }
    if (cap > 0 && j.req.prompt + j.req.out > cap) { state.bq.shift(); state.nKvOom = (state.nKvOom || 0) + 1; j.fin(false, 'kv_oom'); continue; }
    if (!canFitKv(state, j.req, cap)) break;
    state.bq.shift();
    admit(state, j, cap);
  }
  if (!a.length) { state.kvPinned = 0; if (state.pin) state.pin.clear(); }
}

module.exports = { enqueue, step, kvUsed };
