'use strict';
// Serving on an LLM node: admission into the batch, prefill shared by the requests that need it, decode slowed down
// by each neighbor in the batch, the prefix cache written when a prefill ends and when an answer ends, and the busy
// slot and prefill shares of each step. state.active holds the admitted jobs, state.queue the interactive ones waiting
// for a slot, state.bq the batch ones waiting for their share of slots.
const cache = require('./cache.js');
const { purge } = require('../../core/queue.js');

// Whether a batch job may take a slot now: no interactive job waits, a slot is free and the batch share is not full.
const canBatch = (node, state) => !state.queue.length && state.active.length < node.p.maxSeqs && state.nBatch < Math.floor(node.p.maxSeqs * node.p.batchCap / 100);

// Admits a job: what the cache holds of its prompt needs no prefill.
function admit(state, job) {
  const req = job.req; let cached = 0;
  if (!req.noCache) {
    const pk = 'P' + req.src + ':' + req.prefix;
    if (req.session != null) cached = cache.sessionHit(state, req, pk);
    if (req.shared > 0) { const e = cache.touch(state, pk); if (e) cached = Math.max(cached, Math.min(e.len, req.shared, req.prompt)); }
  }
  job.pre = Math.max(1, req.prompt - cached); job.dec = job.n = req.out;
  state.cPrompt += req.prompt; state.cCached += cached;
  state.nCalls++; state.tIn += req.prompt - cached; state.tCached += cached;   // answer tokens are counted as they are generated
  if (job.b) state.nBatch++;
  state.active.push(job);
}

function drop(state, i) { const j = state.active[i]; state.active.splice(i, 1); if (j.b) state.nBatch--; return j; }

// A request arrives: a batch one takes its share of slots or waits in the batch queue, an interactive one takes a
// slot or waits in the queue. Nothing is admitted while the model loads. A full queue first drops the requests whose
// client already gave up.
function enqueue(ctx, node, state, req, fin) {
  const p = node.p;
  const job = { req, fin, pre: 0, dec: 0, n: 0, msPerTokenBase: null, msPerTokenOffset: 0, paused0: null, b: !!req.batch };   // n is the answer's tokens; the rest measures TPOT, see step()
  if (job.b) {
    if (state.loadingUntil <= ctx.now() && canBatch(node, state)) admit(state, job);
    else if (state.bq.length < 5000 || purge(state, 'bq') < 5000) state.bq.push(job);
    else { state.nShed++; fin(false, 'queue_full'); }
    return;
  }
  if (state.loadingUntil <= ctx.now() && state.active.length < p.maxSeqs) admit(state, job);
  else if (state.queue.length < p.queueMax || purge(state, 'queue') < p.queueMax) state.queue.push(job);
  else { state.nShed++; fin(false, 'queue_full'); }
}

// One step of dt seconds of a loaded node, then the waiting jobs take the free slots.
function step(ctx, node, state, dt) {
  const a = state.active; if (!a.length && !state.queue.length && !state.bq.length) return;
  const p = node.p, now = ctx.now(), slow = ctx.slowFactor(state), cap = p.cacheK * 1000;
  let nPre = 0; for (const j of a) if (j.pre > 0) nPre++;
  const preCap = p.prefillTps / slow, preRate = preCap / Math.max(1, nPre);
  const decRate = p.decodeTps / slow / (1 + p.batchPenalty / 100 * Math.max(0, a.length - 1));
  const slotShare = Math.min(1, a.length / Math.max(1, p.maxSeqs)) * dt; state.slotT += slotShare; state.dSlot += slotShare;
  let preUsed = 0;
  for (let i = a.length - 1; i >= 0; i--) {
    const j = a[i], req = j.req;
    if (req.dead) { drop(state, i); j.fin(false, 'timeout'); continue; }   // a timeout during generation is not a lack of slots
    let left = dt;
    if (j.pre > 0) {
      const need = j.pre / preRate;
      if (need > left) { j.pre -= preRate * left; preUsed += preRate * left; continue; }
      left -= need; preUsed += j.pre; j.pre = 0;
      req.tft = now - left + 1 / decRate;
      if (req.shared > 0 && !req.noCache) {   // a prefix id keeps the longest prefix seen under it
        const pk = 'P' + req.src + ':' + req.prefix, o = state.cache.get(pk);
        if (!o || o.len < req.shared) cache.put(state, pk, { len: req.shared, size: req.shared }, cap); else cache.touch(state, pk);
      }
    }
    const gen = Math.min(j.dec, decRate * left); j.dec -= gen; state.cTok += gen; state.tOut += gen;
    // TPOT = (last token − first) / (n − 1) = the sum over steps of the tokens after the first times the ms per token at
    // the step's speed. The first and the last token come out inside a step, not at its edge. It is counted as a base
    // (ms per token in the first stretch after the first token) plus a correction for speed changes: at a constant
    // speed the correction is exactly zero and TPOT exactly 1000 / speed, with no subtraction of absolute times.
    // Skipped steps of the node (a warmup after restore) between the first and the last token are added whole through
    // state.pausedT; on continuous steps it does not change.
    const tokensAfterFirst = Math.min(gen, j.n - j.dec - 1);
    if (tokensAfterFirst > 1e-9) {
      const msPerToken = 1000 / decRate;
      if (j.msPerTokenBase == null) j.msPerTokenBase = msPerToken;
      j.msPerTokenOffset += tokensAfterFirst * (msPerToken - j.msPerTokenBase);
    }
    if (j.paused0 == null && j.n - j.dec >= 1 - 1e-9) j.paused0 = state.pausedT;   // the first token is out: pauses of the node from now on fall inside the answer
    if (j.dec <= 1e-9) {
      drop(state, i);
      req.tpot = j.n > 1 && j.msPerTokenBase != null ? j.msPerTokenBase + (j.msPerTokenOffset + (state.pausedT - j.paused0) * 1000) / (j.n - 1) : null;
      const all = req.prompt + req.out, tail = Math.max(0, all - req.shared);
      if (req.noCache) cache.put(state, 'U' + req.id + ':' + req.prompt, { len: 0, size: all }, cap);
      else if (req.session != null) {   // the tail on top of the prefix if the prefix lies whole; otherwise the whole session as its own entry
        const pk = 'P' + req.src + ':' + req.prefix, pe = req.shared > 0 ? state.cache.get(pk) : null, onTop = req.shared === 0 || (pe && pe.len >= req.shared);
        cache.put(state, 'S' + req.session, onTop ? { len: all, size: tail, pk, plen: req.shared, own: false } : { len: all, size: all, pk, plen: req.shared, own: true }, cap);
      } else cache.put(state, 'U' + req.id, { len: 0, size: tail }, cap);
      j.fin(true);
    }
  }
  const preShare = preUsed / preCap; state.preT += preShare; state.dPre += preShare;
  while (a.length < p.maxSeqs && state.queue.length) {
    const j = state.queue.shift();
    if (j.req.dead) { state.nShed++; j.fin(false, 'timeout'); continue; }
    admit(state, j);
  }
  while (state.bq.length && canBatch(node, state)) {
    const j = state.bq.shift();
    if (j.req.dead) { state.nShed++; j.fin(false, 'timeout'); continue; }
    admit(state, j);
  }
}

module.exports = { enqueue, step };
