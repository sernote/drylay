# An agent with too little prefix cache

An agent uses three nodes with session affinity. Both runs use the same traffic, agent and router. Only the prefix cache on each node changes.

| Across five seeds | A · 400,000 tokens per node | B · 20,000 tokens per node |
| --- | ---: | ---: |
| Input tokens served from cache | 86.6% | 46.8% |
| Mean pool utilization | 35.4% | 92.4% |
| Successful requests | 100% | 81.9% |

The agent's session history follows a shared system prompt. When the smaller cache evicts that prefix, the node can no longer reuse the session history that followed it. The next agent step has to prefill the context again. Pool utilization more than doubles and some requests time out.

An earlier version counted the entire cached session history even after evicting its prefix. With the 20,000-token cache, that version reported 100% success and about 50% utilization. Both versions agreed at 400,000 tokens, where the cache could hold the prefix.

The node and agent settings are synthetic and come from the `agent` template. The model evicts whole entries. Serving engines that evict individual blocks may retain part of the prefix or session history.

```sh
node cli.js case run cases/agent-tight-cache
```
