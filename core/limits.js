'use strict';
// Rate limits shared by the gateway and the external API, and the errors that no retry can fix.

// A token bucket in state.bucket and state.lastRefill: up to max(1, limit) requests at once, refilled at limit per
// second. A limit of 0 or less lets everything through.
function takeToken(state, limit, now) {
  if (!(limit > 0)) return true;
  state.bucket = tokensLeft(state, limit, now); state.lastRefill = now;
  if (state.bucket < 1) return false;
  state.bucket -= 1; return true;
}

// How many tokens the bucket holds at now, without taking one: what a router may read between calls, where the
// stored bucket is as old as the last request. A bucket no call has touched yet is full, and no limit is no bound.
function tokensLeft(state, limit, now) {
  if (!(limit > 0)) return Infinity;
  const burst = Math.max(1, limit);
  return state.bucket == null ? burst : Math.min(burst, state.bucket + (now - state.lastRefill) * limit);
}

// Whether no retry can fix an error. '429' is a gateway's own limit: it goes back to the client and is not retried.
// An external API's limit is 'api_429': a gateway retries it and a router goes around it. The list stays private, so
// no consumer can change it for the other simulators in the process.
const NORETRY = new Set(['429', 'blocked', 'timeout', 'kv_oom']);
const noRetry = (err) => NORETRY.has(err);

module.exports = Object.freeze({ takeToken, tokensLeft, noRetry });
