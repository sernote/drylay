'use strict';
// Rate limits shared by the gateway and the external API, and the errors that no retry can fix.

// A token bucket in state.bucket and state.lastRefill: up to max(1, limit) requests at once, refilled at limit per
// second. A limit of 0 or less lets everything through.
function takeToken(state, limit, now) {
  if (!(limit > 0)) return true;
  const burst = Math.max(1, limit);
  if (state.bucket == null) { state.bucket = burst; state.lastRefill = now; }
  state.bucket = Math.min(burst, state.bucket + (now - state.lastRefill) * limit); state.lastRefill = now;
  if (state.bucket < 1) return false;
  state.bucket -= 1; return true;
}

// Whether no retry can fix an error. '429' is a gateway's own limit: it goes back to the client and is not retried.
// An external API's limit is 'api_429': a gateway retries it and a router goes around it. The list stays private, so
// no consumer can change it for the other simulators in the process.
const NORETRY = new Set(['429', 'blocked', 'timeout', 'kv_oom']);
const noRetry = (err) => NORETRY.has(err);

module.exports = Object.freeze({ takeToken, noRetry });
