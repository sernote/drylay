# A retry budget stops a gateway retry storm

What happens when a transient traffic surge triggers upstream attempt timeouts while a gateway keeps retrying? Both variants run the same gateway (`retries: 3`, `attemptTimeout: 3.2 s`, `retryBackoffMs: 50`), router and two-node LLM pool across a 240 s window, with incoming traffic spiking threefold from 30 s to 50 s (`rps: 14` → `42`). Only the gateway's `retryBudget` changes: unlimited retries (`0`) in A versus a `20%` rolling retry budget in B.

| Whole-run means across five seeds (240 s) | A · Unlimited retries (`budget = 0`) | B · 20% retry budget |
| --- | ---: | ---: |
| Successful requests | 35.6% | 83.2% |
| Time to first token, p95 | 6.30 s | 1.70 s |
| End-to-end latency, p95 | 7.24 s | 2.79 s |
| Paid-hour utilization | 94.2% | 57.6% |
| Peak one-minute pool load | 100.0% | 77.8% |
| Cost per successful request | $0.000490 | $0.000205 |

Before the spike hits, the pool serves traffic comfortably near 52% utilization (`~98.9%` success). Once the 20 s surge saturates queues past the 3.2 s attempt timeout, uncapped retries in A multiply offered load up to fourfold: even after incoming traffic drops back to 14 rps at `t = 50 s`, timed-out and rejected retries keep queues full and trap the pool in a self-sustaining metastable storm (`94.2%` utilization, `100.0%` peak, `35.6%` whole-run success). Capping retries at `20%` of incoming requests in B bounds amplification during the burst, sheds excess failures immediately, and lets the pool drain its backlog and recover once the spike ends (`83.2%` whole-run success, `1.70 s` TTFT p95).

The traffic, timeouts and node speeds are synthetic (`assumed`). With a longer normal response time or higher baseline load, a shorter `attemptTimeout` can cut healthy requests too; `attemptTimeout` should stay safely above healthy tail latency while smaller than client timeouts.

```sh
node cli.js case run cases/retry-storm
```

[Open this case in the simulator](https://drylay.tech/?case=retry-storm)
