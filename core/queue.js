'use strict';
// Drops requests that the client already abandoned on timeout from state[key] and fails them with timeout.
// Returns the length of what is left. LLM queues and the service family share this rule.
function purge(state, key) {
  const q = state[key]; let dead = 0;
  for (const j of q) if (j.req.dead) dead++;
  if (!dead) return q.length;
  state[key] = q.filter((j) => !j.req.dead);
  for (const j of q) if (j.req.dead) { state.nShed++; j.fin(false, 'timeout'); }
  return state[key].length;
}

module.exports = { purge };
