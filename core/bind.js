'use strict';
// Which of an LLM node's three resources holds it back: its slot share, its prefill share or the share of the KV
// pool its active requests have reserved. One rule for every reader, so the CLI column, the run summary and the
// mark on the editor's card name the same resource.
//
// Active KV comes first: when the pinned reservations outweigh both other shares, the node lacks memory, and more
// slots or faster prefill would not admit one more request. Prefill comes next: ahead of slots when its share is
// larger, and from 70 % up when chunked prefill is on, because there prefill already takes GPU time away from
// decode and holds back generation while the slot share still looks comfortable.
//
// kv is null on a node without a KV pool (cacheK = 0), where nothing measures KV pressure.
const PRE_AT = 0.7;

function bindOf(slot, pre, kv, chunked) {
  if (kv != null && kv > slot && kv > pre) return 'kv';
  if (pre > slot || (chunked && pre >= PRE_AT)) return 'pre';
  return 'slot';
}

module.exports = { bindOf };
