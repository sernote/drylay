# What the simulator measures

Drylay estimates the effect of a change on latency, throughput, capacity and cost. A template starts with assumed parameters. For estimates about a real system, calibrate the node with measured throughput and backtest the scenario against traffic from a matching window. [Scenario and metric reference](SCHEMA.md) · [Русская версия](MODEL.ru.md)

## Requests and routing

Each source generates traffic from its own seeded random stream. A comparison with the same seed uses the same sequence of inputs. Different seeds vary both traffic and service times. Percentile sampling uses independent randomness. Up to 40,000 samples are retained per run before reservoir replacement.

Calls follow outgoing edges in diagram order, top to bottom in horizontal layouts or left to right in vertical layouts. A router chooses one destination and counts requests already in transit. Each call adds 1 ms of network latency. In a cascade, the first available output handles the small model and the last handles escalation. With a single available output, that model receives all requests. Stopping a node changes the available order immediately. A primary / standby router sends every request to the destination named by its `primary` field while that node is available, otherwise to `standby`. Diagram order and load play no part. With failover enabled, a retryable error on the primary is retried once on the standby. `scenarios/standby.json` takes the primary offline from 60 s to 120 s.

An agent with N steps makes N model calls and N − 1 tool rounds. Its context grows with model output and tool results. Its time to first token (TTFT) ends at the first token of the final answer.

A gateway's own rate limit returns `429`. A provider limit returns `api_429`, which can trigger a gateway retry or router failover. A client timeout cancels generation and releases queue space. A gateway or router with no destination returns `no_upstream`, as does an agent without a model path. A response cache or classifier without an upstream can still answer a hit. A plain service can complete a request itself.

## LLM execution and caches

- Continuous batching shares prefill throughput among requests in prefill. With N active requests, per-request decode speed is `decodeTps / (1 + batchPenalty / 100 × (N − 1))`.
- Each LLM node has its own token-budgeted LRU prefix cache. Entries hold common prefixes and session continuations. A hit credits at most the tokens previously stored for the matching prefix. A continuation stored after a common prefix is reusable while the beginning still matches. A prefix or continuation longer than the available cache cannot be inserted. Unrelated prompt tails also consume space and can evict a useful prefix.
- The hosted API models provider cache expiry without a capacity limit. Cache hits can have a different input-token price.
- Interactive and batch requests have separate queues. Batch work starts while the interactive queue is empty and stays within its configured share of slots. When sleep is enabled under a router, it aims to keep enough nodes awake to hold slot utilization at or below 70%.

Time advances in 10 ms steps. Work can start within the step in which a request arrives, so a 5 ms gateway delay may produce the same reported TTFT as zero delay. The daily profile compresses an hour to two minutes of simulation. Timeouts, service delays and cold starts still use ordinary seconds, which increases the apparent cost of sleep and cold starts in compressed-day experiments.

## Reading the metrics

**TTFT and time per output token.** TPOT is computed per successful interactive response and then summarized across requests. On a local LLM it is the interval between the first and last generated token divided by the number of token intervals. Pauses during generation count. The external API model schedules the first-token indication before generating the answer and uses its configured token rate. An agent contributes the generation of its final answer. Ready-made responses, failed attempts, batch requests and single-token answers contribute no TPOT sample. A run with no qualifying responses reports `null`. Comparisons with missing samples report incomplete or unavailable data.

For comparison with production, supply TPOT observations in milliseconds and match the same request population. The vLLM per-request TPOT metric is in seconds. A percentile of individual inter-token gaps measures a different distribution. A healthy local node's full-batch TPOT is bounded by `1000 × (1 + batchPenalty / 100 × (maxSeqs − 1)) / decodeTps` ms. Queueing under load is visible in TTFT and success rate even when TPOT stays steady.

**Utilization and capacity.** A node's utilization is the larger of slot occupancy and prefill utilization. The reported peak is the highest one-minute average for the pool. The utilization-based node estimate scales current node count by peak load divided by the chosen target. At saturation (peak at least 95%, or more than 0.5% of requests rejected or timed out in node queues), demand can exceed what the graph served. Read the displayed node count as a lower bound. Use `capacity --find nodes` with an explicit SLO to test pool sizes.

**Cost.** Rented LLM nodes accrue their hourly price while awake. Owned hardware incurs its price continuously. The external API charges input on acceptance and output as it is generated. A cancelled request only contributes the output it actually produced. The classifier charges by token. Throughput and cost per million output tokens also use generated output.

Cost per successful request is total cost in the measurement window divided by successful completions in that window. The numerator includes work on failed or still-running requests. CLI warmup resets counters while work already in flight continues. The browser totals include cold start. Short measurement windows are especially sensitive to these boundaries.

The `even` estimate compares the LLM pool's average hourly cost with the cost of the same tokens through the first external API in the graph (`even.apiName`). It assumes the API would serve the same fraction of prompt tokens at its cached-input price.

## Limits

The simulation does not evaluate answer quality. A classifier decision or an escalation can reduce measured cost while changing the usefulness of real answers. Prefill and decode do not contend for a shared compute budget. Concurrency is limited by request slots, with no separate limit on batched tokens or KV memory. Cache evictions operate on whole entries. Block-level partial reuse, thermal throttling, shared storage or network contention, detection delays and detailed autoscaler behavior are outside the model. Tool calls and model reasoning have no separate parallel execution model. Hourly prices exclude volume discounts, network and storage charges.

## Evidence for a claim

| Claim | Evidence to collect |
| --- | --- |
| One variant improves a metric | Replay matching traffic across both variants with at least five seeds and inspect the effect on each seed. |
| A pool of N nodes meets its target | Calibrate node performance, then run the intended traffic against an explicit SLO. |
| Absolute latency or annual cost | Calibrate the model and compare it to observed metrics over a known window. |
| Reducing utilization saves money on owned hardware | Identify the actual capacity or purchase that can be avoided. |

For a calibrated case, `calibration.obs` must yield a finite prefill or decode parameter, and every selected node must agree with each fitted field within 5%. For a validated case, the observed file must contain a recognized metric or replica window. Every supplied comparison must fall within 15%. An empty observation, an unmatched selector or a non-finite result cannot establish evidence. `case check` reports these failures even if the scenario's stored label says “validated.” A runnable example and its edge cases live in [the evidence tests](https://github.com/sernote/drylay/blob/main/test/evidence.js).

The [GLM-5 decode case](../cases/inferencex-glm5-decode/) shows the calibration measurements, held-out observation and replay for one measured operating point.
