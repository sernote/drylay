# What the simulator measures

Drylay estimates the effect of a change on latency, throughput, capacity and cost. A template starts with assumed parameters. For estimates about a real system, calibrate the node with measured throughput and backtest the scenario against traffic from a matching window. [Scenario and metric reference](SCHEMA.md) · [Русская версия](MODEL.ru.md)

## Requests and routing

Each source generates traffic from its own seeded random stream. With the same seed, a source whose settings are unchanged draws the same sequence of inputs, so variants A and B that differ elsewhere receive the same requests. A variant that changes the traffic itself, for example with `traffic=0.5`, draws a different sequence: it is a comparison of two workloads. Different seeds vary both traffic and service times. Percentile sampling uses independent randomness, so collecting statistics never changes request outcomes. Up to 40,000 samples are retained per run before reservoir replacement.

Calls follow outgoing edges in diagram order, top to bottom in horizontal layouts or left to right in vertical layouts. A router chooses one destination and counts requests already in transit. Each call adds 1 ms of network latency. In a cascade, the first available output handles the small model and the last handles escalation. Middle outputs receive traffic only when an outer output fails, and `check` warns about a cascade with three or more outputs. With a single available output, that model receives all requests without escalation. Stopping a node changes the available order immediately, and the browser labels the current roles on the edges. A primary / standby router sends every request to the destination named by its `primary` field while that node is available, otherwise to `standby`. Diagram order and load play no part. With failover enabled, a retryable error on the primary is retried once on the standby. `scenarios/standby.json` takes the primary offline from 60 s to 120 s.

An agent with N steps makes N model calls and N − 1 tool rounds, whatever the layout. A step calls the model path (every neighbor except tools, in order), then the tools. The final step calls no tools. A router or a service may sit between the agent and the model. The agent's context grows with model output and tool results. Its time to first token (TTFT) ends at the first token of the final answer.

A gateway's own rate limit returns `429`. Neither the gateway nor a router retries it: the client has to slow down. A provider limit returns `api_429`, which a gateway retries and a router with `failover` sends to another destination, such as an owned node. A client timeout cancels generation and releases queue space: abandoned requests leave node and service queues at once. A gateway or router with no destination returns `no_upstream`, as does an agent without a model path. A response cache or classifier without an upstream answers a hit itself and returns `no_upstream` for a miss. A plain service without an upstream is a terminal node and completes the request itself.

## LLM execution and caches

- Continuous batching shares prefill throughput equally among requests in prefill. With N active requests, per-request decode speed is `decodeTps / (1 + batchPenalty / 100 × (N − 1))`.
- When `maxBatchedTokens > 0` (2,048 by default, matching vLLM V1 chunked prefill), prefill and decode share one GPU per 10 ms step: prefill takes at most `tPre / (tPre + tDec)` of the step (where `tPre = max(1, maxBatchedTokens − nDec) / prefillTps` and `tDec = 1 / decRate`), and decode runs in the remaining GPU time. Setting `maxBatchedTokens` to `0` disables this contention (disaggregated serving, or nodes calibrated from concurrent benchmarks where prefill contention is already embedded in measured decode time; `calibrate --apply` sets `maxBatchedTokens: 0` automatically on multi-concurrency decode fits unless overridden).
- Each LLM node has a unified token-budgeted KV cache pool (`cacheK × 1,000` tokens; `0` disables both prefix caching and KV capacity limits). Active requests reserve `prompt + out` tokens at admission (deduplicating concurrent shared prefixes once across active requests), dynamically shrinking the inactive LRU prefix cache. A request that cannot fit in the remaining KV room waits in the queue (FCFS); a single request whose `prompt + out` exceeds the entire `cacheK` pool fails immediately with non-retryable `kv_oom` (not counted as queue saturation). Active session turns are not deduplicated against prior `S<session>` entries, and `flush` clears only the inactive prefix cache while active requests retain their KV until completion.
- A hit credits at most the tokens previously stored under the matching prefix ID. If 10 tokens are stored and a request shares a 1,000-token prefix, 10 come from cache, and the cache then holds 1,000. When the next request in a session has a different prefix or prefix length, only the matching beginning counts.
- A session continuation is stored as a tail after its common prefix and counts only while that whole prefix is cached: a tail without the beginning of the prompt is useless. If the prefix is not cached when the response ends, because it did not fit or was evicted, the continuation is stored in full, and it is not stored at all if it still does not fit. An entry that does not fit never removes a shorter one under the same key.
- The hosted API cache follows the same crediting rules with provider expiry instead of a capacity limit, so a session continuation counts in full until it expires. Cache hits can have a different input-token price.
- Interactive and batch requests have separate queues. Batch work starts only while the interactive queue is empty and stays within its configured share of slots and KV room. When any node under a router can sleep, the router keeps enough nodes awake to hold slot and KV demand at or below 70%. The autoscaler reacts to slots and active KV pressure, not to prefill load or queue length.

Time advances in 10 ms steps. Sources emit requests on step boundaries, and an LLM node counts work from the start of the step in which a request reaches it. Delays shorter than 10 ms before a node are therefore lost, and TTFT can come out a few milliseconds below the physical minimum: a 5 ms gateway delay produces the same TTFT as zero delay. Decisions at the scale of hundreds of milliseconds are unaffected, but the model cannot distinguish delays of a few milliseconds. The daily profile compresses an hour to two minutes of simulation, so `1d` lasts 48 minutes. Timeouts, service delays and cold starts still use ordinary seconds, which increases the apparent cost of sleep and cold starts in compressed-day experiments.

## Reading the metrics

**TTFT and time per output token.** TPOT (`tpot50`, `tpot95`, ms per token) is computed per successful interactive response and then summarized across requests. It corresponds to `vllm:request_time_per_output_token_seconds`, not to a percentile of stream gaps (`vllm:inter_token_latency_seconds`), so do not compare a model p95 with an inter-token-latency p95. The generator records it directly rather than as end-to-end time minus TTFT.

- On an owned LLM node it is the time from the first to the last generated token divided by the number of token intervals. Both tokens fall within 10 ms steps, and each step uses the decode speed of that step. Pauses during generation count, such as warm-up after `restore` on a running node. A pause before the first token does not.
- The external API sets its first-token mark (`tft`) before emitting the answer. All `out` tokens follow at its `tps`, so the divisor is the token count.
- An agent contributes only the generation of its final answer. Generation before the agent, such as a gateway neighbor, and in intermediate steps is excluded. If the final step went to a node without generation, the request has no TPOT.
- Excluded: service delays after the model, a failed attempt that a gateway retried or a router redirected, the small model's answer in a cascade escalation, batch and failed requests, ready-made answers from a response cache or classifier, and single-token answers. Generation before a retry point is kept: if the model answered and a retry was needed further down the chain, its measurement counts. A prefix-cache hit followed by generation counts.
- A run with no qualifying responses reports `null`. TPOT samples use their own random stream, so TTFT, end-to-end time and outcomes do not depend on them. At a constant speed, TPOT is exactly 1000 / speed, so an SLO boundary such as `tpot95<=25` at 40 tokens/s is not broken by rounding.

For comparison with production, supply TPOT observations in milliseconds and match the same request population. The vLLM per-request TPOT metric is in seconds: multiply it by 1000. According to the vLLM documentation, the Prometheus histogram records zero for responses of one token or less, while `vllm bench serve` excludes them. With many short responses, percentiles of the raw histogram come out below the model's: filter them out or use benchmark data.

A healthy owned node's pure-decode full-batch TPOT (when `maxBatchedTokens` is `0` or no prefill runs) is bounded by `1000 × (1 + batchPenalty / 100 × (maxSeqs − 1)) / decodeTps` ms, 27 ms with the template parameters. With `maxBatchedTokens > 0`, concurrent prefill slows decode further within shared steps, so TPOT rises above that pure-decode bound under prefill load. The bound also does not cover `setSlow` (triples it), pauses during generation (adds their duration), or external APIs (follow `tps` regardless of batch size).

`compare` and case claims never treat a missing metric as zero. If one side has no TPOT sample (`null`), there is no difference, direction or consistency ("no data"), and a `ratio` or `diff` claim fails. If samples exist on only some seeds, no direction is named and the verdict is "partial data" with the number of comparable pairs.

**Utilization and capacity.** A node's utilization is the larger of slot occupancy and prefill utilization. The reported peak is the highest one-minute average for the pool. Nodes needed is the current LLM node count multiplied by peak load and divided by the sizing target (`cfg.thr`), rounded up to a whole node on each seed. At saturation (peak at least 95%, or more than 0.5% of requests rejected as "queue full" or timed out in node queues), demand can exceed what the graph served. The CLI then prints the node count as a lower bound, `≥ N`, and the browser says "at least N". Use `capacity --find nodes` with an explicit SLO to test pool sizes.

**Cost.** Rented LLM nodes accrue their hourly price while awake. Owned hardware incurs its price continuously. The external API charges input on acceptance and output as it is generated. A request cancelled by a client timeout or an API failure only pays for the output it actually produced. The classifier charges by token. Throughput (`tokPerSec`) and cost per million output tokens also count generated output, not the requested length.

Cost per successful request is total cost in the measurement window divided by successful completions in that window. The numerator and denominator cover different requests: the numerator includes work on failed requests and on requests that started before or finished after the window. CLI warmup resets counters, but work already in flight continues and counts in the window, while what was paid before the reset does not. Over a long window the edges balance out. Short windows, long agent runs and batch requests with deadlines longer than the window skew the result. The browser does not discard warmup, so its totals include cold start.

The `even` estimate (the break-even readout in the browser) works on the pool average, not on a single node. It compares the LLM pool's average hourly cost with the cost of the same tokens through the first external API in the graph (`even.apiName`): `u = utilization × owned LLM cost / API cost of the same tokens`. It assumes the API would serve the same fraction of prompt tokens from cache at its `priceCached`.

## Reading case and compare reports

`compare` and a case with two variants print each metric as the mean over seeds for A and B, then the relative change of those means, (B − A) / A. A case with one variant prints its means, and a validated one adds the model error against each observation.

- For a metric in percent, the change is relative, not a difference in percentage points. A cached share of 68.5% → 86.6% prints as +26.3%. A claim about a difference of shares (`on: diff`) prints in percentage points: `B − A = 9.73 pp, requires ≥ 5 pp`. A claim about one side prints in percent.
- Values in a row carry enough decimals for the change computed from them to agree with the printed change. Nodes needed is a whole number on each seed, so its mean can be fractional: 3.0 → 3.8 means four of five seeds needed a fourth node, not 3 → 4.
- A small nonzero value or change keeps one or two significant digits instead of printing as zero: a cached share of 0.0030% and a change of -0.00001%. A change of -100.0% means B is exactly zero, and a drop to a small nonzero B prints, for example, as -99.996%. Changes below floating-point noise print as 0.0%.
- A claim checks one number per variant: the mean over seeds. `ratio` divides and `diff` subtracts those means. A claim can pass while one seed is worse. Claims compare inclusively (`min` means ≥ and `max` means ≤).

The `--json` and `--format agent-v1` output keeps stored units: shares as fractions, unrounded means and the claim limits as written in `case.json`.

## Limits

- **Answer quality.** The simulation does not evaluate answers. Its classifier never errs, and a cascade's small model answers as well as the large one. A classifier decision or an escalation can reduce measured cost while changing the usefulness of real answers.
- **Prefill and decode.** GPU contention is modeled as serialized time-sharing per step via `maxBatchedTokens`, not hardware kernel overlap. Decode slowdown stays linear in active requests (`batchPenalty`) without a separate compute roofline or KV-bandwidth term.
- **KV memory and preemption.** Active requests reserve `prompt + out` up front at admission rather than allocating blocks lazily during decode, so mid-decode preemption and recomputation are not modeled.
- **Cache granularity.** Evictions operate on whole entries, and there is no block-level partial reuse: a common prefix is either cached in full or not.
- **Failure detection.** Health checks are instantaneous: a router learns about a failed node at once. A real detection window adds errors.
- **Shared infrastructure.** Shared storage or network contention, noisy neighbors and thermal throttling are outside the model. The autoscaler is simple, as described above.
- **Agents.** Model reasoning, parallel tool calls and streaming cancellation in the middle of a tool call have no separate model.
- **Prices.** Hourly prices are constant and exclude reservations, volume discounts, network and storage charges.
- **Compressed days.** With 120 seconds per hour, they overstate the relative cost of cold starts and sleep.

## Evidence for a claim

| Claim | Evidence to collect |
| --- | --- |
| One variant improves a metric | Replay matching traffic across both variants with at least five seeds and inspect the effect on each seed. |
| A pool of N nodes meets its target | The above, plus node performance calibrated from measurements, then the intended traffic against an explicit SLO. |
| Absolute latency or annual cost | Calibrate the model and compare it to observed metrics over a past window, within 15%. |
| Reducing utilization saves money on owned hardware | All of the above, plus the decision that turns capacity into money: retiring nodes, cancelling a purchase or committed growth. |

The calibrated or validated evidence of a case rests only on the case's files. `case run` and `case check` verify each:

- **Calibration** (`calibration.obs`): decode or prefill measurements must yield at least one model field (`decodeTps`, `batchPenalty`, `prefillTps`), and each must be finite. A fit on vanishingly small measurements can overflow (`prefill` with `ttft_ms` of 1e-320 gives an infinite speed), and an infinity cannot be compared. The `calibration.node` selector must select at least one node, and every fitted field of each selected node must be finite and within 5% of the fit. Settings alone, such as `costHour` or `maxSeqs`, do not confirm calibration.
- **Observation** (`observed`): the file must contain at least one recognized metric or replica window. Every supplied value must fall within 15% of the model. A number that overflowed JSON (`1e999`) cannot be compared and counts as the worst row.

If any condition fails, the case fails with a reason and exit code 1. The evidence the scenario declares stays in the report, and the list of reasons shows whether the files confirmed it, even if the stored label says “validated.” `backtest --mark` applies the same observation rules: without recognized metrics or windows it is an input error with exit code 2, and with an overflowed number it sets no mark and leaves the scenario file unchanged.

A synthetic counterexample lives in [the evidence tests](https://github.com/sernote/drylay/blob/main/test/evidence.js). The stock `scenarios/gateway.json` is calibrated from `examples/observed-node.json` and marked validated. A case built on it used to pass with an empty `{}` calibration or observation file, an observation with only an unknown metric, a calibration of only `{"costHour": 0}`, an `@gateway` selector without `decodeTps`, an observation of `{"metrics": {"perHour": 1e999}}`, and a `prefill` calibration whose `ttft_ms` points of 1e-320 and 2e-320 fit an infinite `prefillTps`. Each of these now fails, while files with real measurements still confirm the case.

The [GLM-5 decode case](../cases/inferencex-glm5-decode/) shows the calibration measurements, held-out observation and replay for one measured operating point.
