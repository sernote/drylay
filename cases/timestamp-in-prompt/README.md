# A timestamp at the start of a prompt

What happens when the system prompt starts with a different value for every request? In A, a stable prefix accounts for 70% of the configured prompt. In B, the same traffic arrives with a per-request prefix, modeling a timestamp placed at the start.

| Across five seeds | A · Stable prefix | B · Timestamp first |
| --- | ---: | ---: |
| Input tokens served from cache | 69.8% | 0.0% |
| Time to first token, p95 | 0.28 s | 2.57 s |
| Peak pool utilization | 53.9% | 97.4% |
| Nodes needed at the 75% sizing target | 3 | ≥ 4 |

Nearly every input token now needs prefill. Time to first token rises ninefold, and peak utilization jumps past the 75% sizing target to 97.4%. Throughput, hourly cost and success rate (99.61%) barely move. An alert on the share of input tokens served from cache would catch a change that an error-rate alert would miss.

The traffic (5.5 rps) and node parameters are synthetic. With chunked prefill sharing GPU time with decode (`maxBatchedTokens: 2048`), the extra uncached prefill also slows concurrent generation and pushes end-to-end p95 from 18.8 s to 32.1 s. The size of the latency increase depends on prompt length, prefill speed and the chunk budget.

```sh
node cli.js case run cases/timestamp-in-prompt
```

[Open this case in the simulator](https://drylay.tech/?case=timestamp-in-prompt)
