'use strict';
// Rate limits shared by the gateway and the external API, and the errors that no retry can fix.

// A token bucket in state.bucket, state.lastRefill (and optional state.need): up to cap tokens at once
// (default max(1, limit)), refilled at limit per second; cost tokens per call (negative cost refunds up to cap).
// A limit of 0 or less lets everything through.
function takeToken(state, limit, now, cost = 1, cap = Math.max(1, limit)) {
  if (!(limit > 0)) return true;
  state.bucket = tokensLeft(state, limit, now, cap); state.lastRefill = now;
  if (cost < 0) {
    state.bucket = Math.min(cap, state.bucket - cost);
    if (state.need > 0 && state.bucket >= state.need) state.need = 0;
    return true;
  }
  if (state.bucket < cost) { state.need = Math.min(cap, cost); return false; }
  state.bucket -= cost; state.need = 0; return true;
}

// How many tokens the bucket holds at now, without taking any: what a router may read between calls, where the
// stored bucket is as old as the last request. A bucket no call has touched yet is full, and no limit is no bound.
function tokensLeft(state, limit, now, cap = Math.max(1, limit)) {
  if (!(limit > 0)) return Infinity;
  return state.bucket == null ? cap : Math.min(cap, state.bucket + (now - state.lastRefill) * limit);
}

// Whether no retry can fix an error. '429' is a gateway's own limit: it goes back to the client and is not retried.
// An external API's limit is 'api_429': a gateway retries it and a router goes around it. The list stays private, so
// no consumer can change it for the other simulators in the process.
const NORETRY = new Set(['429', 'blocked', 'timeout', 'kv_oom']);
const noRetry = (err) => NORETRY.has(err);

module.exports = Object.freeze({ takeToken, tokensLeft, noRetry });
