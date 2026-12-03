# Calibrate a node from GuideLLM

`drylay calibrate --obs` reads GuideLLM's native `benchmarks.json` directly. Point GuideLLM at a single serving replica and keep the model, hardware and server settings fixed across the run. The fit uses the client's observed latency and concurrency, so a shared endpoint, server-side queueing or other traffic can change the fitted parameters.

## Collect a report

With GuideLLM 0.8.1 and a local OpenAI-compatible model server, this command runs three concurrency levels. The variation in prompt length also supplies points for a prefill fit when the backend reports cached token counts.

```sh
guidellm run \
  --backend kind=openai_http,target=http://localhost:8000 \
  --profile '{"kind":"concurrent","streams":[1,4,8]}' \
  --data kind=synthetic_text,prompt_tokens=512,prompt_tokens_stdev=128,output_tokens=128 \
  --constraint kind=max_duration,seconds=60 \
  --metrics kind=generative,sample_size=100 \
  --output kind=json,path=private/benchmarks.json
```

## Fit and apply

Inspect the fit, then write a calibrated copy of the scenario. These examples run from a Drylay checkout.

```sh
node cli.js calibrate --obs private/benchmarks.json --json
node cli.js calibrate --obs private/benchmarks.json --apply scenarios/gateway.json \
  --node "LLM-1" -o private/platform-calibrated.json
```

The JSON report lists the fitted fields and point counts. A case can reference the same GuideLLM file in `calibration.obs` and the same selector in `calibration.node` to reproduce its evidence.

| Fitted field | GuideLLM measurement |
| --- | --- |
| `decodeTps` and `batchPenalty` | One point per benchmark. Fit `metrics.inter_token_latency_ms.successful.mean` (milliseconds between output tokens after the first) against `metrics.request_concurrency.total.mean` (requests in flight). For a measured maximum of one, use concurrency one to account for idle gaps. Two distinct levels identify the slope. |
| `decodeTps` alone | A serial run gives single-request speed as 1,000 divided by mean inter-token latency. The scenario retains its existing batch penalty. A single loaded level cannot establish single-request speed. |
| `prefillTps` and `fixedTtftMs` | From serial runs, pair `requests.successful[].time_to_first_token_ms` with that request's `prompt_tokens - cached_tokens`. Use positive miss counts at two or more distinct lengths and first tokens inside the benchmark's measured window. Drylay reports the fixed latency separately. |

GuideLLM's `time_per_output_token_ms` includes first-token latency in v0.8.1. Using it for decode would count some prefill time twice. Aggregate output tokens per second also includes the other requests running on the replica. Drylay skips inter-token distributions with a zero minimum because this GuideLLM version can include missing timings as zero.

The simulator models per-request decode time as constant or increasing with concurrency. If observed decode time decreases with concurrency, the closest fit is a constant time per token. Its reported R² is zero.

Missing cache counts or omitted request samples leave prefill unmeasured. When the file supports neither fit, the command exits with code 2 before writing a scenario. Inspect the fit diagnostics with the text command and use independent workload observations for a backtest.

The mappings above follow the GuideLLM v0.8.1 report schema and request statistics. [Report format](https://github.com/vllm-project/guidellm/blob/v0.8.1/src/guidellm/benchmark/schemas/report.py) · [Metric aggregation](https://github.com/vllm-project/guidellm/blob/v0.8.1/src/guidellm/benchmark/schemas/metrics.py) · [Request measurements](https://github.com/vllm-project/guidellm/blob/v0.8.1/src/guidellm/schemas/base/request_stats.py)
