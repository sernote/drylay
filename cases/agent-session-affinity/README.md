# Session affinity vs. round-robin for an agent

An agent makes six model calls per request. Each call includes the context accumulated so far. How much work can the pool save by keeping a session on one node?

| Across five seeds | A · Round-robin | B · Session affinity |
| --- | ---: | ---: |
| Input tokens served from cache | 62.4% | 86.4% |
| Mean pool utilization | 96.9% | 52.1% |
| Time to first token, p95 | 92.03 s | 18.66 s |
| Successful requests | 61.3% | 100.0% |
| Nodes needed at the utilization target | ≥ 4.0 | 3.2 |

Round-robin sends successive calls to different nodes. A node repeats prefill work that a neighbor has already cached, and with chunked prefill sharing GPU time with decode, the extra prefill starves generation until requests time out. Session affinity keeps each session on the node holding its context: cached input rises from 62.4% to 86.4%, pool utilization drops nearly in half, TTFT p95 falls by 79.7%, and all requests succeed.

Both runs pay for three nodes. Removing one would reduce the hourly bill. Keeping it would leave capacity for growth.

The scenario uses synthetic agent and node parameters. The model evicts entire cache entries. The router can spill work to another node when the preferred node is full. With spillover disabled, long sessions can pile up on one node and increase tail latency.

```sh
node cli.js case run cases/agent-session-affinity
```
