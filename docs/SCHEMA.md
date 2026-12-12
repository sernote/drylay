# drylay scenario format

A scenario is a JSON object with `{ dir, cfg, events?, nodes, edges }`. Both the browser JSON export and the CLI use this format.

- `dir`: `h` for left-to-right flow, `v` for top-to-bottom flow. Nodes call their targets in y order for `h`, x order for `v`.
- `basis`: evidence behind the numbers, either `assumed`, `calibrated` or `validated`. Use `calibrate --apply` and `backtest --mark` for the latter two.
- `cfg.thr`: target peak utilization for sizing, in percent.
- `cfg.traceClock`: time origin for file-backed traffic traces. With `shared`, traces share a clock. The earliest timestamp across all files becomes zero, preserving offsets between clients. With `per-file` or no setting, each file starts at its own first request. Default duration extends to the final request on the selected timeline. The `traffic` multiplier scales that timeline.
- `nodes[]`: `{ id, type, name, x, y, p }`. A source can specify a `trace` file path (CLI) or an embedded array of requests (CLI and browser).
- `edges[]`: `{ from, to }`, using node IDs. The loader drops cycles, calls to sources, and calls from LLM nodes or external APIs.
- `events[]`: `{ t, do, node, sec? }`. Schedule failures with `t` in seconds from the start of measurement and `node` as a name or ID. An action on a node type outside its list changes nothing and is reported as a warning. Actions:
  - `kill` (any node): takes the node down, and the requests it is serving fail. A client stops sending new requests; requests it already sent may still finish.
  - `restore` (any node): brings a killed node back. An LLM node loads its model again for its warmup time.
  - `slow` (`gateway`, `classifier`, `agent`, `service`, `llm`, `api`, `embedder`, `reranker`, `vectordb`, `cache`, `guardrails`, `tools`): runs the node at one-third speed.
  - `unslow` (`gateway`, `classifier`, `agent`, `service`, `llm`, `api`, `embedder`, `reranker`, `vectordb`, `cache`, `guardrails`, `tools`): returns a slowed node to normal speed.
  - `flush` (`llm`, `api`): clears the node's prompt cache.
  - `spike` (`source`): triples the client's request rate for `sec` seconds, 30 by default. A client that replays a traffic trace is unaffected.
  - `bust` (`source`): puts a timestamp at the start of every prompt of the client, so its requests get no prompt-cache hits on LLM nodes or external APIs.
  - `unbust` (`source`): removes the timestamp that bust added.
  - `bloat` (`source`): adds 20,000 shared tokens to every prompt of the client, as if every scenario were pasted into it.
  - `unbloat` (`source`): removes the tokens that bloat added.

## Traffic traces

Embedded rows use `{ t, prompt, out, prefix?, shared?, session? }`. The time `t` is seconds from scenario start. Use positive input/output token counts, a nonnegative shared-token count, and string or numeric IDs. Requests are replayed in time order, preserving the order of ties. An empty array produces no requests. An invalid row prevents the scenario from loading.

File-backed traces accept JSONL or a JSON array. The CLI reports and skips invalid data rows if other rows can be replayed. Invalid JSON or a file containing only invalid rows fails to load.
One request per line. Supply `t` in seconds or `ts`/`timestamp` in ISO or epoch format, and token counts in `prompt_tokens` and `completion_tokens`.
Optional: `prefix` (system prompt ID), `shared` (number of leading prompt tokens common to requests with this prefix, regardless of cache hits) and `session` (conversation ID for cached session context). The [replica-prefix-cache case](../cases/replica-prefix-cache/README.md) shows how changing the number of replicas affects cache hits.

## Node types

### source — Client

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `rps` | Requests per second | 8 | min 0 max 2000 |
| `prompt` | Prompt length, tokens | 3000 | min 1 |
| `sharedPct` | Shared prefix, % of prompt | 70 | min 0 max 100 |
| `prefixes` | Distinct prefixes | 20 | min 1 max 10000 |
| `out` | Response length, tokens | 300 | min 1 |
| `profile` | Traffic profile | flat | `flat` — Steady; `day` — Daily, daytime peak |
| `nightPct` | Night traffic, % of peak | 15 | min 0 max 100 |
| `klass` | Priority | interactive | `interactive` — Interactive (a user is waiting); `batch` — Batch (can wait) |
| `timeout` | Timeout, s | 60 | min 1 |
| `deadline` | Deadline, s | 1800 | min 1 |

### gateway — Gateway

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `ms` | Processing latency, ms | 5 | min 0 |
| `limit` | Rate limit, rps (0 for unlimited) | 0 | min 0 |
| `retries` | Retries on failure | 1 | min 0 max 5 |
| `attemptTimeout` | Attempt timeout, s (0 for none) | 0 | min 0 |
| `retryBudget` | Retry budget, % of requests (0 for unlimited) | 0 | min 0 max 100 |
| `retryBackoffMs` | Retry backoff, ms | 50 | min 0 |

### router — Router

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `strategy` | Routing strategy | least | `rr` — Round robin; `least` — Least loaded; `affinity` — Prefix and session affinity; `cascade` — Cascade (small model, then large model); `standby` — Primary / standby |
| `primary` | Primary destination | none | ID of a node this one calls |
| `standby` | Standby destination (used while the primary is offline) | none | ID of a node this one calls |
| `easyPct` | Requests sent to small model, % | 70 | min 0 max 100 |
| `escalatePct` | Small-model requests escalated, % | 10 | min 0 max 100 |
| `spill` | Spill over when the preferred node is busy | true | true | false |
| `spillGap` | Early spillover load gap, requests (0 to disable) | 0 | min 0 |
| `spillRatio` | Early spillover load ratio (0 to disable) | 0 | min 0 |
| `burst` | Use the external API only when local nodes are overloaded | true | true | false |
| `failover` | Try another node on error | true | true | false |

### classifier — Classifier

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `ms` | Response time, ms | 100 | min 0 |
| `tokens` | Tokens read per request | 1000 | min 0 |
| `price` | Price per million tokens, $ | 0.05 | min 0 |
| `resolvePct` | Requests resolved without the LLM, % | 0 | min 0 max 100 |
| `trimPct` | Shared prefix retained, % | 100 | min 0 max 100 |

### agent — Agent

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `steps` | Steps per request | 6 | min 1 max 50 |
| `stepOut` | Tokens per tool call | 80 | min 1 |
| `toolTokens` | Tokens per tool response | 600 | min 0 |
| `ms` | Processing latency per step, ms | 20 | min 0 |

### service — Service

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `conc` | Concurrent requests | 100 | min 1 |
| `ms` | Processing time, ms | 5 | min 0 |
| `queueMax` | Queue capacity, requests | 500 | min 0 |
| `costHour` | Hourly cost, $ | 0 | min 0 |

### llm — LLM node

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `maxSeqs` | Concurrent requests | 32 | min 1 max 1024 |
| `queueMax` | Queue capacity, requests | 64 | min 0 |
| `prefillTps` | Prefill throughput, tokens/s | 12000 | min 1 |
| `decodeTps` | Decode throughput per request, tokens/s | 60 | min 0.1 |
| `batchPenalty` | Decode slowdown per additional request in batch, % | 2 | min 0 max 1000 |
| `maxBatchedTokens` | Token budget per step (0 to disable) | 2048 | min 0 max 65536 |
| `cacheK` | KV cache, thousands of tokens | 400 | min 0 |
| `warmup` | Model load time, s | 30 | min 0 |
| `costHour` | Hourly cost, $ | 5 | min 0 |
| `billing` | Billing model | hour | `hour` — Rented (billed while awake); `own` — Owned (billed continuously) |
| `sleepAfter` | Sleep after idle time, s (0 for never) | 0 | min 0 |
| `batchCap` | Batch limit, % of slots | 50 | min 0 max 100 |

### api — External API

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `ttftMs` | Time to first token, ms | 600 | min 0 |
| `tps` | Output throughput, tokens/s | 80 | min 1 |
| `limit` | Rate limit, rps (0 for unlimited) | 0 | min 0 |
| `priceIn` | Input | 0.5 | min 0 |
| `priceCached` | Cached input | 0.05 | min 0 |
| `priceOut` | Output | 1.5 | min 0 |
| `cacheTtl` | Provider cache lifetime, s | 300 | min 0 |
| `prefillTps` | Prefill throughput, tokens/s (0 to disable) | 0 | min 0 |
| `itpm` | Input token limit, tokens/min (0 for unlimited) | 0 | min 0 |
| `otpm` | Output token limit, tokens/min (0 for unlimited) | 0 | min 0 |
| `priceCacheWrite` | Cache write, $ per 1M tokens (0 to use input price) | 0 | min 0 |

### embedder — Embedder

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `conc` | Concurrent requests | 32 | min 1 |
| `ms` | Processing time, ms | 15 | min 0 |
| `queueMax` | Queue capacity, requests | 500 | min 0 |
| `costHour` | Hourly cost, $ | 0 | min 0 |

### reranker — Reranker

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `conc` | Concurrent requests | 16 | min 1 |
| `ms` | Processing time, ms | 40 | min 0 |
| `queueMax` | Queue capacity, requests | 500 | min 0 |
| `costHour` | Hourly cost, $ | 0 | min 0 |

### vectordb — Vector database

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `conc` | Concurrent requests | 64 | min 1 |
| `ms` | Processing time, ms | 10 | min 0 |
| `queueMax` | Queue capacity, requests | 500 | min 0 |
| `costHour` | Hourly cost, $ | 0 | min 0 |

### cache — Response cache

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `hitPct` | Cache hit rate, % | 20 | min 0 max 100 |
| `ms` | Lookup time, ms | 3 | min 0 |

### guardrails — Guardrails

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `conc` | Concurrent requests | 32 | min 1 |
| `ms` | Processing time, ms | 30 | min 0 |
| `queueMax` | Queue capacity, requests | 500 | min 0 |
| `blockPct` | Requests blocked, % | 1 | min 0 max 100 |
| `costHour` | Hourly cost, $ | 0 | min 0 |

### tools — Tools

| Parameter | Description | Default | Allowed values |
|---|---|---|---|
| `conc` | Concurrent requests | 100 | min 1 |
| `ms` | Processing time, ms | 400 | min 0 |
| `queueMax` | Queue capacity, requests | 500 | min 0 |
| `costHour` | Hourly cost, $ | 0 | min 0 |

## Cases

Each `cases/<name>/` directory contains `scenario.json`, `README.md` and `case.json`:

- `title`, `question`, `answer`: the question under test and the author's conclusion.
- `translations`: optional per-language dictionaries mapping authored display strings to translations for case titles, questions, answers, variant labels and claims.
- `run`: `{ duration, seeds, warmup, seed }`.
- `variants`: `{ a: { label, set[], events[] }, b: { ... } }`. Use the same syntax as `--set` and `--event`. Variant B is optional.
- `claims[]`: `{ metric, on, min?, max?, text }`. Set `on` to `a`, `b`, `ratio` (B/A) or `diff` (B − A). Use fractions for shares, e.g. 0.99 for 99 %.
- `reviewSlo` sets the initial A/B targets in the editor and in `review --demo`. It is optional outside the demo. Use `--slo` syntax, e.g. `hit>=70,okShare>=99`. A case can reproduce a failure and pass its `claims` while B misses these targets.
- `golden`: reference values and tolerances, generated by `case record`.
- `calibration`: `{ obs, node }` and `observed` point to files in the case directory that substantiate `calibrated` and `validated` evidence.

## Backtest observations

JSON object: `{ duration?, metrics?, replicas? }`. See `examples/observed-replicas.json`.

- `metrics`: aggregate metrics for the measurement window. See the Metrics section for keys. Shares can be expressed as percentages.
- `replicas`: `{ intervalSeconds, windows }` for LLM replica load across consecutive equal windows after warmup. Each `windows[]` maps LLM node IDs to average in-flight requests: occupied slot-seconds divided by the full window duration. Idle, sleeping and unavailable time counts in the denominator. Queued requests do not occupy slots. Only listed nodes are compared.
- `intervalSeconds` must be a positive multiple of the 0.01 s simulation step. Windows must be nonempty, loads nonnegative, and IDs must refer to LLM nodes. Windows set the total measurement duration. Any `duration` or `--duration` must match that total.
- Windows run consecutively once per seed, preserving queues, caches and timers. Average simulated load across seeds before comparing with observations. Window error is the sum of absolute deviations divided by total observed load. When observed load is zero, deviations are in requests. The window passes only if simulated replicas are also idle.
- The 15 % and 30 % thresholds apply to the worst window and aggregate metrics. `--mark` sets validated evidence after calibration only if all windows and metrics agree. `case check` verifies `validated` against the same windows in the `observed` file.

## Early spillover with affinity routing

An `affinity` router keeps each prefix or session on the same node to reuse cached prompt tokens. Ordinary `spill` redirects work when that node is saturated. Early spillover redirects it sooner if its load is sufficiently higher than a peer's. Enable it with `spill` set to true and both thresholds above zero. The defaults `spillGap` = 0 and `spillRatio` = 0 preserve routing and random-number sequences in existing scenarios.

- `spillGap`, in requests: minimum difference between the assigned node and its peer.
- `spillRatio`: minimum ratio of assigned-node load to peer load. If peer load is zero, its load times the ratio is zero, leaving the gap threshold to decide.
- Load counts active, queued interactive and in-transit requests, as in the `least` strategy. It excludes the batch queue.
- The peer is the least-loaded ready LLM node with the same `maxSeqs`. Unavailable, sleeping or warming nodes, nodes with different slot counts, and external APIs are excluded. With no eligible peer, the assigned node keeps the request.
- Both thresholds must be strictly exceeded. With thresholds of 4 and 1.2, loads of 7/2 trigger spillover, while 6/2 and 30/25 keep the request on the assigned node. Ordinary `spill` still handles saturation.

Spillover can reduce queueing and TTFT on the busy node at the cost of a cache miss on the peer. Compare both effects on the same traffic and seeds:

```bash
node cli.js compare scenarios/gateway.json --set-b "@router.spillGap=4" --set-b "@router.spillRatio=1.2"
```

Compare TTFT p95 and the share of prompt tokens served from cache.

## Metrics

| Key | Description |
|---|---|
| `arr` | Requests |
| `okShare` | Successful, % |
| `ttft50` | TTFT p50, s |
| `ttft95` | TTFT p95, s |
| `e2e50` | End-to-end p50, s |
| `e2e95` | End-to-end p95, s |
| `tpot50` | TPOT p50, ms per token: for each successful interactive response, compute the average generation time per token after the first, then take a percentile across responses. For an LLM node this is (last token time − first token time) / (token count − 1), including pauses such as warming up after restore. An external API records its first-token timestamp before emitting its output, so divide the time after that timestamp by all output tokens. An agent counts only model generation in the final answer. Calls before the agent and intermediate steps are excluded, and a final step without a model has no TPOT. Downstream service latency, failed attempts, batch requests, cache and classifier shortcuts, and one-token responses are excluded. The analogous vLLM metric is vllm:request_time_per_output_token_seconds. Stream gaps use a different metric, vllm:inter_token_latency_seconds. For a healthy LLM node on pure decode (maxBatchedTokens 0 or no prefill running), a full batch sets an upper bound of 1000 × (1 + batchPenalty/100 × (maxSeqs − 1)) / decodeTps ms. With maxBatchedTokens > 0, running prefill slows decode further and TPOT can exceed that bound. Check TTFT and success rate for saturation beyond that point. setSlow triples the bound, a pause during generation adds its duration, and an external API uses its configured tps regardless of batch size |
| `tpot95` | TPOT p95, ms per token: for each successful interactive response, compute the average generation time per token after the first, then take a percentile across responses. For an LLM node this is (last token time − first token time) / (token count − 1), including pauses such as warming up after restore. An external API records its first-token timestamp before emitting its output, so divide the time after that timestamp by all output tokens. An agent counts only model generation in the final answer. Calls before the agent and intermediate steps are excluded, and a final step without a model has no TPOT. Downstream service latency, failed attempts, batch requests, cache and classifier shortcuts, and one-token responses are excluded. The analogous vLLM metric is vllm:request_time_per_output_token_seconds. Stream gaps use a different metric, vllm:inter_token_latency_seconds. For a healthy LLM node on pure decode (maxBatchedTokens 0 or no prefill running), a full batch sets an upper bound of 1000 × (1 + batchPenalty/100 × (maxSeqs − 1)) / decodeTps ms. With maxBatchedTokens > 0, running prefill slows decode further and TPOT can exceed that bound. Check TTFT and success rate for saturation beyond that point. setSlow triples the bound, a pause during generation adds its duration, and an external API uses its configured tps regardless of batch size |
| `perHour` | $ per hour |
| `perReq` | $ per successful request: total cost during the measurement window divided by successful completions in that window. Cost includes work on failed requests and on requests that started before or finished after the window. Short windows with long requests can skew the result |
| `perYear` | $ per year |
| `perMTok` | $ per million output tokens |
| `util` | Paid-hour utilization, % |
| `peak` | Peak one-minute pool load, % |
| `need` | Nodes needed at target utilization |
| `nLlm` | LLM nodes |
| `hit` | Prompt served from cache, % |
| `tokPerSec` | Output tokens per second |
| `bOk` | Batch requests completed |
| `bFail` | Batch requests missed deadline |

Break-even is available per seed in `run --json` as `runs[].even` = `{ u, apiCall, ownCall, apiName, nApi }`. It is a pool-wide estimate. `u` is the utilization above which the LLM pool is cheaper than the external API. `ownCall` estimates cost per call on your pool and `apiCall` prices those tokens on the API. The first external API in `nodes[]` supplies prices. Its name is `apiName`, and `nApi` counts the APIs on the graph. The estimate assumes the provider would cache the same fraction of the prompt and charge `priceCached` for those tokens. Missing external API, no calls on your nodes, zero prices, or active `priceCacheWrite` (`priceCacheWrite > 0` with `cacheTtl > 0`) give `even` = null. `run --format agent-v1` gives the mean over seeds as `result.even`, null when a seed has none, and the `run` report prints it in one line. No SLO or `--metrics` selector is available for break-even.

## Command-line overrides

- `--set "node.parameter=value"`: select a node by name, ID, wildcard (`LLM-*`) or type (`@llm`, `@source`, `@router`).
- `--set "traffic=1.5"`: scale traffic from all sources.
- `--set "pool:@llm=6"`: resize the pool to six nodes by cloning the first node or removing extra nodes.
- `--set "cfg.thr=80"`: set the target peak utilization for sizing.
