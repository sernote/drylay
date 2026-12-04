# A timestamp at the start of a prompt

What happens when the system prompt starts with a different value for every request? In A, a stable prefix accounts for 70% of the configured prompt. In B, the same traffic arrives with a per-request prefix, modeling a timestamp placed at the start.

| Across five seeds | A · Stable prefix | B · Timestamp first |
| --- | ---: | ---: |
| Input tokens served from cache | 69.9% | 0.003% |
| Time to first token, p95 | 0.22 s | 2.00 s |
| Peak pool utilization | 67.6% | 77.3% |
| Nodes needed at the 75% sizing target | 3 | 3.8 (4 on four of five seeds) |

Nearly every input token now needs prefill. Time to first token rises ninefold, and peak utilization passes the 75% sizing target. Throughput, hourly cost and success rate barely move. An alert on the share of input tokens served from cache would catch a change that an error-rate alert would miss.

The traffic and node parameters are synthetic. The size of the latency increase depends on prompt length and prefill speed. The model schedules prefill and decode independently. In a serving engine where they share resources, a long prefill can also slow the generation of neighboring requests.

```sh
node cli.js case run cases/timestamp-in-prompt
```

[Open this case in the simulator](https://drylay.tech/?case=timestamp-in-prompt)
