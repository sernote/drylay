# Stream speed hits its limit before TTFT

At what load do more than 5% of successful interactive responses take longer than 32 ms per output token? This case runs the gateway template with three LLM nodes and prefix-affinity routing.

| Across five seeds | A · Half traffic | B · Current traffic |
| --- | ---: | ---: |
| Time per output token (TPOT), p95 | 29.9 ms | 36.6 ms |
| Time to first token (TTFT), p95 | 0.24 s | 1.01 s |
| Successful requests | 99.99% | 99.96% |

Current traffic already exceeds the streaming threshold. Searching directly for the load that meets it gives about 0.57 times current traffic using the default three seeds (7–9). The case itself uses five seeds (7–11). The separate targets of TTFT p95 at or below 1.5 s and at least 99.5% success hold up to 1.00 times current traffic.

```sh
node cli.js capacity cases/stream-speed-limit/scenario.json --slo "tpot95<=32"
```

For each successful interactive response with at least two tokens, TPOT is the time between the first and last tokens divided by the number of tokens after the first. The simulator takes the 95th percentile across responses. Its vLLM counterpart is `vllm:request_time_per_output_token_seconds`. The separate `vllm:inter_token_latency_seconds` histogram measures individual gaps within streams.

The synthetic model combines linear decode batch slowdown (`batchPenalty`) with chunked-prefill GPU sharing (`maxBatchedTokens: 2048`): while another request runs prefill on the same node, concurrent decodes receive only the remaining GPU time share. Under heavier load, queueing also shows up in TTFT and success rate.

```sh
node cli.js case run cases/stream-speed-limit
```
