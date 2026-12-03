# Stream speed hits its limit before TTFT

At what load do more than 5% of successful interactive responses take longer than 25 ms per output token? This case runs the gateway template with three LLM nodes and prefix-affinity routing.

| Across five seeds | A · Half traffic | B · Current traffic |
| --- | ---: | ---: |
| Time per output token (TPOT), p95 | 22.6 ms | 26.6 ms |
| Time to first token (TTFT), p95 | 0.17 s | 0.22 s |
| Successful requests | 100% | 99.99% |

Current traffic already exceeds the streaming threshold. Searching directly for the load that meets it gives about 0.66 times current traffic using the default three seeds (7–9). The case itself uses five seeds (7–11). The separate targets of TTFT p95 at or below 1.5 s and at least 99.5% success hold until somewhere between 1.3 and 1.5 times current traffic.

```sh
node cli.js capacity cases/stream-speed-limit/scenario.json --slo "tpot95<=25"
```

For each successful interactive response with at least two tokens, TPOT is the time between the first and last tokens divided by the number of tokens after the first. The simulator takes the 95th percentile across responses. Its vLLM counterpart is `vllm:request_time_per_output_token_seconds`. The separate `vllm:inter_token_latency_seconds` histogram measures individual gaps within streams.

The synthetic model increases token time linearly with the number of other requests in the batch. A healthy node with no pauses has a ceiling of `1000 × (1 + batchPenalty / 100 × (maxSeqs − 1)) / decodeTps` milliseconds per token. Here that ceiling is 27 ms. Under heavier load, queueing shows up in TTFT and success rate. Real engines can also slow neighboring decodes during a long prefill.

```sh
node cli.js case run cases/stream-speed-limit
```
