# Glossary

[Русский](GLOSSARY.ru.md)

Short definitions of the terms that Drylay reports, the CLI prints and the cases use. [Model assumptions](MODEL.md) explains how each one is computed, and [the scenario schema](SCHEMA.md) lists every field and metric.

## Latency

- **TTFT (time to first token).** Seconds from the moment a client sends a request until the first output token arrives. It includes queueing, prefill and network delays on the way. Metrics: `ttft50`, `ttft95`.
- **TPOT (time per output token).** Milliseconds per output token after the first one, averaged within each successful interactive response and then summarized across responses. It matches vLLM's `vllm:request_time_per_output_token_seconds`, not the p95 of gaps in the stream (`vllm:inter_token_latency_seconds`). Metrics: `tpot50`, `tpot95`.
- **E2E (end-to-end time).** Seconds from sending a request until its last token arrives. Metrics: `e2e50`, `e2e95`.

## Serving an LLM

- **Prefill.** The phase in which a model reads the prompt and fills its KV cache. Its cost grows with the prompt tokens that do not come from cache. The node's speed for it is `prefillTps`.
- **Decode.** The phase in which a model generates output tokens one at a time. The node's speed for it is `decodeTps`, and every additional request in the batch adds `batchPenalty` percent to the time of each token.
- **Continuous batching.** A node serves up to `maxSeqs` requests at once and admits a new one as soon as a slot frees up, instead of waiting for the whole batch to finish. Each request in flight takes one slot.
- **Chunked prefill.** Prefill and decode share one GPU step. While both are running, `maxBatchedTokens` sets the share of each step that prefill gets: a chunk of that many tokens, less one per request in decode, against one decode token per request. It is not a hard cap: when only prefill runs, it gets the whole step. A long prompt therefore slows the generation of requests already in flight. `maxBatchedTokens: 0` turns this sharing off.
- **KV cache.** Memory on the node that holds the attention state of tokens. In Drylay it is one pool of `cacheK × 1,000` tokens per LLM node. Each active request reserves its prompt and output tokens there. A request whose prompt and output together exceed the whole pool fails at once with `kv_oom`; a request that only lacks free room waits in the queue.
- **Prefix cache.** The part of the same pool that keeps the prompt beginnings of finished requests. A new request that starts with a cached prefix skips prefill for those tokens. The prefix cache is reuse, not pressure: active requests push it out when they need room. Metric: `hit`, the share of prompt tokens served from cache.

## Capacity

- **Bottleneck (slots / prefill / KV).** The resource that holds a node back, reported per node and for the run. `slots`: decode slots are the largest share of load. `prefill`: prompt processing is, or it is at 70% or more with chunked prefill on. `KV cache`: active requests have reserved the largest share of the KV pool, so more slots or faster prefill would not admit another request.
- **Seed.** The number that starts the random streams of a run. The same scenario and seed give the same numbers in the browser, the CLI and the agent skill. With the same seed and unchanged traffic settings, variants A and B receive the same requests. Reports average several seeds.

## Evidence

Every scenario carries a `basis` label, and reports print it next to the numbers.

- **`assumed`.** Parameters are estimates. Use them to compare variants. Absolute values need measurements.
- **`calibrated`.** Node parameters were fitted to measurements with `calibrate --apply`. Predictions still need a backtest against observed traffic.
- **`validated`.** A backtest checked the model against observed traffic (`backtest --mark`). Absolute values apply only to the compared metrics under the measured conditions.
