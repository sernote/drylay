# Backtest a vLLM serving window

Drylay can read a saved Prometheus HTTP API response directly as the observations for a backtest. Use a scenario with the traffic, model, topology and capacity of the serving window. For instance, a histogram measured at one vLLM engine can be compared with a scenario for that engine. Gateway retries, network time or extra model calls can make the two latency distributions differ.

## Capture one engine

Run this against the Prometheus server that scrapes vLLM. Replace the three example label values with those from your deployment. The range selector returns raw samples for the last ten minutes. To select a historical window, append `--data-urlencode 'time=2026-01-15T12:00:00Z'` to the curl command and substitute your window’s end time. [Prometheus instant query API and range-vector format](https://prometheus.io/docs/prometheus/latest/querying/api/)

```bash
curl --fail --silent --show-error --get 'http://localhost:9090/api/v1/query' \
  --data-urlencode 'query={__name__=~"vllm:(generation_tokens_total|prefix_cache_(hits|queries)_total|(time_to_first_token_seconds|e2e_request_latency_seconds|request_time_per_output_token_seconds)_bucket)",instance="vllm:8000",model_name="example-model",engine="0"}[10m]' \
  --output vllm-window.json

node cli.js backtest scenario.json --obs vllm-window.json --json
```

Each series in a successful `matrix` response has a `metric` label set and `values` pairs of Unix seconds and quoted counter values. Preserve each metric’s `__name__` and all classic histogram `le` buckets. The importer compares raw counter increases from the first scrape to the last. For example, if the generation counter rises from 5,000 to 5,060 over 20 seconds, the observed throughput is 3 tokens/s. The response can contain any subset of the metrics below. Include both cache counters when comparing the cache hit share.

| vLLM series | Drylay observations | Calculation |
| --- | --- | --- |
| `vllm:generation_tokens_total` | `tokPerSec` | Increase in generated tokens divided by elapsed seconds |
| `vllm:prefix_cache_hits_total`, `vllm:prefix_cache_queries_total` | `hit` | Increase in cached tokens divided by increase in queried tokens, expressed as a fraction |
| `vllm:time_to_first_token_seconds_bucket` | `ttft50`, `ttft95` | Estimated p50 and p95 time to first token in seconds |
| `vllm:e2e_request_latency_seconds_bucket` | `e2e50`, `e2e95` | Estimated p50 and p95 request latency in seconds |
| `vllm:request_time_per_output_token_seconds_bucket` | `tpot50`, `tpot95` | Estimated p50 and p95 of per-request mean time per output token, converted to milliseconds per token |

vLLM v0.15.1 defines these counters and histograms. Older versions can export fewer families. The per-request TPOT histogram records zero for responses of at most one token, and includes finished requests that were cancelled, while Drylay samples successful interactive responses that generated at least two tokens. Select traffic with comparable output lengths and outcomes. Inter-token latency histograms describe individual gaps. The importer skips them, along with gauges and unsupported families. [vLLM metrics implementation](https://github.com/vllm-project/vllm/blob/v0.15.1/vllm/v1/metrics/loggers.py) · [vLLM request statistics](https://github.com/vllm-project/vllm/blob/v0.15.1/vllm/v1/metrics/stats.py)

## Interpret the comparison

The first and last sample timestamps determine the duration in seconds. A ten-minute range with scrapes every 15 seconds may contain 585 seconds between its first and last scrape. If you supply `--duration`, it must match that elapsed time. Set `--warmup` to reflect whether the server already had active work at the start.

All recognized series must cover the same scrape times and share the same labels apart from the metric name and bucket bound. Drylay reports an input error for duplicate series, observed counter resets, query warnings or incompatible windows. For a restart, choose a window contained in one process lifetime. Counter data alone cannot reveal a reset if the counter already exceeded its old value by the next scrape.

Histogram estimates use linear interpolation within the finite bucket containing the percentile. Coarse buckets limit precision. If the requested percentile falls above the highest finite boundary, Drylay reports an input error. Empty histograms and cache windows with zero queries contribute no percentile or cache share.

The usual backtest rules apply. A calibrated scenario can receive `--mark` only if its compared metrics agree within 15%. Review the bucket widths and request population before recording that evidence. For a reproducible case, set its `observed` field to the same saved matrix and match `run.duration`, warmup and seeds to the backtest. [Backtest and calibration rules](MODEL.md)
