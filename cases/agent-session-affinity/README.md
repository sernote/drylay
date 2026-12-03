# Session affinity vs. round-robin for an agent

An agent makes six model calls per request. Each call includes the context accumulated so far. How much work can the pool save by keeping a session on one node?

| Across five seeds | A · Round-robin | B · Session affinity |
| --- | ---: | ---: |
| Input tokens served from cache | 68.5% | 86.6% |
| Mean pool utilization | 60.1% | 35.4% |
| Time to first token, p95 | 13.23 s | 11.93 s |
| Nodes needed at the utilization target | 3 | 2 |

Round-robin sends successive calls to different nodes. A node can repeat prefill work that a neighbor has already cached. Session affinity usually sends the next call back to the node holding its context. Pool utilization falls by about 40%. The response arrives only a little sooner because the six generation steps and tool calls still take time.

Both runs pay for three nodes. Removing one would reduce the hourly bill. Keeping it would leave capacity for growth.

The scenario uses synthetic agent and node parameters. The model evicts entire cache entries. The router can spill work to another node when the preferred node is full. With spillover disabled, long sessions can pile up on one node and increase tail latency.

```sh
node cli.js case run cases/agent-session-affinity
```
