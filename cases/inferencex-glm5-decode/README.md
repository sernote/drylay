# GLM-5 decode time at 16 concurrent requests

Drylay predicts **30.67 ms per output token** for GLM-5-FP8 at 16 concurrent requests. The median over 160 completed requests in the held-out InferenceX run was **33.61 ms/token**. The model underestimates it by 8.8%, inside Drylay’s 15% validation threshold.

| Concurrent requests | Completions | Role | Measured median, ms/token | Simulated median, ms/token | Error |
| ---: | ---: | --- | ---: | ---: | ---: |
| 4 | 40 | Calibration | 21.37 | | |
| 8 | 80 | Calibration | 24.73 | | |
| 16 | 160 | Held-out interpolation | 33.61 | 30.67 | −8.8% |
| 32 | 320 | Calibration | 42.85 | | |
| 48 | 480 | Extrapolation | 72.93 | 55.08 | −24.5% |
| 64 | 640 | Extrapolation | 87.86 | 67.29 | −23.4% |

At 48 and 64 concurrent requests, the same fit understates decode time by nearly a quarter. The `validated` label covers the held-out median at 16 for this model, server configuration and token count.

## Measurements and fit

SemiAnalysis published six runs recorded on 13 February 2026 using `zai-org/GLM-5-FP8` on vLLM with eight GPUs, tensor parallelism 8 and one MTP speculative token. Each request had 1,024 input tokens and 128 output tokens. The client warmed the server before each run, capped concurrent requests with a semaphore and immediately submitted the next request as a slot opened. The authors describe this as an experimental benchmark. [Result files](https://github.com/SemiAnalysisAI/InferenceX/tree/5969d0ad2ddbf32b69e31340643e465705868b8e/experimental/token_position_decode_slo/glm-5/results) · [Server](https://github.com/SemiAnalysisAI/InferenceX/blob/5969d0ad2ddbf32b69e31340643e465705868b8e/experimental/token_position_decode_slo/glm-5/serve_glm5_sbatch.sh) · [Client](https://github.com/SemiAnalysisAI/InferenceX/blob/5969d0ad2ddbf32b69e31340643e465705868b8e/experimental/token_position_decode_slo/glm-5/bmk_glm5_sbatch.sh) · [Upstream scope](https://github.com/SemiAnalysisAI/InferenceX/tree/5969d0ad2ddbf32b69e31340643e465705868b8e/experimental/token_position_decode_slo)

For each successful response, the benchmark divides the time from the first token to completion by the remaining 127 tokens. It publishes the median of these values in seconds per token. Multiplying by 1,000 gives the units of Drylay’s `tpot50`. For an even sample the benchmark averages the middle two values, while Drylay uses the lower middle value. All simulated requests here have the same decode rate. [Upstream calculation](https://github.com/SemiAnalysisAI/InferenceX/blob/5969d0ad2ddbf32b69e31340643e465705868b8e/experimental/token_position_decode_slo/glm-5/benchmark_serving_random.py)

The three calibration rows pair `max_concurrency` with `median_tpot × 1000`. Drylay fits a line through these medians as a function of concurrency and estimates 52.01 tokens/s for a single request, with a 3.968% increase in time per token for each additional request. The concurrency cap approximates the active batch size under sustained demand. The separate cap-16 run supplies the observation. The cap-48 and cap-64 runs show what happens beyond the fitted range. [Calibration input](calibration.json) · [Held-out observation](observed.json)

## Replay

From the repository root, run the case and reproduce the source comparison offline.

```sh
node cli.js case run inferencex-glm5-decode
node test/public-case.js
```

To inspect the fit and the error separately, run the two CLI commands.

```sh
case_dir=cases/inferencex-glm5-decode
node cli.js calibrate --obs "$case_dir/calibration.json"
node cli.js backtest "$case_dir/scenario.json" --obs "$case_dir/observed.json" --duration 90 --warmup 0 --seed 7 --seeds 1
```

The published summaries contain aggregate request counts and token lengths. Drylay reconstructs ten groups of 16 requests, eight seconds apart, so each group finishes before the next arrives. The trace starts at zero and the simulated run lasts 90 seconds to drain all 160 completions. The actual benchmark completed in 50.746 seconds. This reconstruction preserves the active count during decode. Arrival timing, prefill, tail latency, total throughput, cost and utilization are outside the validation. [Reconstructed workload](requests.jsonl) · [Scenario](scenario.json)

## Provenance

The six JSON files under `upstream/` are byte-for-byte copies from SemiAnalysisAI/InferenceX revision `5969d0ad2ddbf32b69e31340643e465705868b8e`, distributed under Apache License 2.0. The reproduction test verifies their SHA-256 hashes, checks the derived calibration and held-out observation, and runs all three comparisons through the engine. [Bundled originals](upstream/) · [Upstream license](upstream/LICENSE) · [Reproduction test](../../test/public-case.js)
