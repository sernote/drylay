'use strict';
// The prefix cache of an LLM node: an LRU of entries {len, size, ...} in state.cache, state.cacheUsed tokens in all.
// A shared prefix lies under 'P<source>:<prefix>', a session under 'S<session>', an answer without either under
// 'U<request>'.

// Reads an entry and makes it the most recent one.
function touch(state, key) {
  const e = state.cache.get(key);
  if (e) { state.cache.delete(key); state.cache.set(key, e); }
  return e;
}

// Evicts the oldest unpinned entries until cacheUsed <= cap. Single-pass iteration guarantees termination even when
// every remaining entry is pinned.
function evict(state, cap, keep, pin) {
  if (state.cacheUsed <= cap) return;
  for (const k of state.cache.keys()) {
    if (state.cacheUsed <= cap) break;
    if (k === keep || (pin && pin.has(k))) continue;
    state.cacheUsed -= state.cache.get(k).size; state.cache.delete(k);
  }
}

// Puts an entry and evicts the oldest unpinned ones beyond cap tokens. An entry that does not fit does not erase the
// one already under its key.
function put(state, key, e, cap, pin) {
  if (!(e.size > 0) || e.size > cap) return;
  const old = state.cache.get(key);
  if (old) { state.cacheUsed -= old.size; state.cache.delete(key); }
  state.cache.set(key, e); state.cacheUsed += e.size;
  evict(state, cap, key, pin);
}

// The tokens of a request's session that the cache holds. The session context lies either as a tail on top of the
// shared prefix (pk, plen) or whole (own). All of it counts if the request starts with the same prefix of the same
// length; the tail only if the cached prefix is also at least plen long. With a different prefix length only the
// common start counts: the prefix entry gives it, and a session that lies whole gives it itself.
function sessionHit(state, req, pk) {
  const key = 'S' + req.session, e = state.cache.get(key); if (!e) return 0;
  if (e.plen > 0 && req.shared > 0 && e.pk !== pk) return 0;
  let hit;
  if (e.plen === req.shared) {
    if (!e.own && e.plen > 0) { const p = state.cache.get(e.pk); if (!p || p.len < e.plen) return 0; }
    hit = Math.min(e.len, req.prompt);
  } else hit = e.own ? Math.min(e.plen, req.shared, req.prompt) : 0;
  if (hit > 0) touch(state, key);
  return hit;
}

module.exports = { touch, put, evict, sessionHit };
