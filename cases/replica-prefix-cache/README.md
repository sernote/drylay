# A second replica splits prefix cache reuse

Three identical requests arrive at 0, 6 and 12 seconds. Each has 100 input tokens, including an 80-token shared prefix (`sys`), and generates two output tokens. Both runs replay the same synthetic `trace.jsonl` for 18 seconds from a cold start. A round-robin router sends the requests to one replica in A and two in B.

| Request | A · One replica | B · Two replicas |
| --- | --- | --- |
| 1 | Replica 1 warms its cache | Replica 1 warms its cache |
| 2 | Replica 1 reuses 80 tokens | Replica 2 warms its cache |
| 3 | Replica 1 reuses 80 tokens | Replica 1 reuses 80 tokens |
| **Total input tokens served from cache** | **160 / 300 (53.3%)** | **80 / 300 (26.7%)** |

The trace's `shared` field describes the prefix available for reuse. An actual cache hit depends on whether the selected replica already holds those tokens.

The model keeps each replica's cache local. If both replicas retain the prefix and the stream continues, each subsequent request can reuse 80 tokens, so the gap between the two hit rates shrinks. The example uses default replica settings and a synthetic trace.

```sh
node cli.js case run cases/replica-prefix-cache
```
