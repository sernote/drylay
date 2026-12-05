# An agent with too little prefix cache

An agent uses three nodes with session affinity. Both runs use the same traffic, agent and router. Only the prefix cache on each node changes.

| Across five seeds | A · 400,000 tokens per node | B · 20,000 tokens per node |
| --- | ---: | ---: |
| Input tokens served from cache | 86.4% | 31.1% |
| Output tokens per second | 1609 | 413 |
| Successful requests | 100% | 1.2% |

The agent's active contexts and cached prefixes share the same KV cache pool. At 20,000 tokens per node, active multi-step requests crowd out cached prefixes and cap concurrency before the slot limit is reached. Cached prompt share drops steeply, output throughput collapses by 74%, and nearly all requests time out.

An earlier version kept prefix cache and active request KV separate and even counted cached session history after evicting its prefix. With the 20,000-token cache, that version reported much higher success because active contexts did not consume KV memory. Both models agree at 400,000 tokens, where the pool holds both active sessions and prefixes.

The node and agent settings are synthetic and come from the `agent` template. The model evicts whole entries. Serving engines that evict individual blocks may retain part of the prefix or session history.

```sh
node cli.js case run cases/agent-tight-cache
```
