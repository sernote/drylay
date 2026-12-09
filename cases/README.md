# Cases

A case runs a scenario and checks its claims against the result. Ten cases are comparisons: they run variant A and variant B on the same seeds and print both. Nine keep the traffic, so both variants receive the same requests. [Stream speed](stream-speed-limit) changes the traffic itself and compares half of current traffic with current traffic. The GLM-5 case has a single variant: one run at 16 concurrent requests, compared with a held-out benchmark measurement instead of a B. `case check` runs all eleven in CI. [Русская версия](README.ru.md)

Run a case from npm or from a checkout, or open it in the simulator:

```sh
npx @ser_no/drylay case run timestamp-in-prompt
node cli.js case run cases/timestamp-in-prompt
```

The numbers below are means over the seeds of each case; the GLM-5 case uses one seed. **Assumed** means that node speeds, prices and traffic are estimates: use them to compare variants, not as absolute forecasts. **Measured** means that the model was fitted to benchmark measurements and checked against a separate run.

| Case | Question | Result | Inputs | Demo |
| --- | --- | --- | --- | --- |
| [A timestamp at the start of a prompt](timestamp-in-prompt) | What happens when the system prompt starts with a value that changes on every request? | The cached share of the prompt falls from 69.8% to 0.0%, and TTFT p95 rises from 0.28 s to 2.57 s. Hourly cost stays the same while peak pool load jumps from 53.9% to 97.4%. | Assumed | [Open](https://drylay.tech/?case=timestamp-in-prompt) |
| [An agent on an external API loses prompt caching](agent-api-cache) | What happens to the bill and TTFT when a six-step agent on an external API has a dynamic value at the start of its prompt? | The cached share falls from 87.7% to 0.9%, hourly API spend jumps from $255.00 to $811.43 (+218.2%), and TTFT p95 rises from 10.66 s to 13.00 s (+21.9%). | Assumed | [Open](https://drylay.tech/?case=agent-api-cache) |
| [External API vs an owned GPU over a full day](api-vs-gpu-day) | When traffic peaks during the day and drops to 15% overnight, is an always-on GPU cheaper than an external API? | No: the local GPU cuts TTFT p95 from 0.79 s to 0.24 s (-69.5%), but overnight idle pulls average utilization to 18.3% and leaves it 55.4% costlier ($5.00 vs $3.22/hour). | Assumed | [Open](https://drylay.tech/?case=api-vs-gpu-day) |
| [Session affinity vs. round-robin for an agent](agent-session-affinity) | An agent makes six model calls per request. What changes when the router keeps a session on one node? | The cached share rises from 62.4% to 86.4%, peak pool load falls from 100.0% to 68.9%, TTFT p95 drops 79.7%, and success climbs from 61.3% to 100%. | Assumed | [Open](https://drylay.tech/?case=agent-session-affinity) |
| [An agent with too little prefix cache](agent-tight-cache) | What happens if each node's KV cache pool shrinks from 400,000 to 20,000 tokens? | The cached share falls from 86.4% to 31.1%, paid-hour utilization rises from 52.1% to 91.4% as active contexts fill the KV pool, output throughput drops 74.3%, and only 1.20% of requests succeed. | Assumed | [Open](https://drylay.tech/?case=agent-tight-cache) |
| [A classifier handles a third of requests](classifier-frees-capacity) | A cheap model in front of the LLM answers 30% of requests. How much does the bill drop? | It rises by 9.6%, from $15.00 to $16.44 per hour. Peak pool load falls from 95.7% to 56.6%, keeping three nodes within target instead of needing a fourth. | Assumed | [Open](https://drylay.tech/?case=classifier-frees-capacity) |
| [A retry budget stops a gateway retry storm](retry-storm) | Traffic spikes threefold for 20 seconds while a gateway retries up to three times with a 3.2 s attempt timeout. What changes with a 20% retry budget? | Across the 240 s run, uncapped retries trap the pool at 94.2% load and 35.6% success. A 20% retry budget sheds the burst cleanly: whole-run success climbs to 83.2%, TTFT p95 drops 73.0% from 6.30 s to 1.70 s, and utilization falls to 57.6%. | Assumed | [Open](https://drylay.tech/?case=retry-storm) |
| [Stream speed hits its limit before TTFT](stream-speed-limit) | At what traffic does TPOT p95 exceed 32 ms per token, and do TTFT or the success rate show it? | TPOT p95 is 29.9 ms at half of current traffic and 36.6 ms at current traffic. TTFT p95 stays at 1.01 s (under 1.5 s) and 99.96% of requests succeed, so only a TPOT condition catches it. | Assumed | [Open](https://drylay.tech/?case=stream-speed-limit) |
| [A second replica splits prefix cache reuse](replica-prefix-cache) | Three identical requests go round-robin to cold replicas. How does the cached share change from one replica to two? | It halves, from 160 to 80 of 300 input tokens, because each replica warms its own cache. | Assumed | [Open](https://drylay.tech/?case=replica-prefix-cache) |
| [Sampling percentiles preserves request outcomes](percentiles-keep-outcomes) | Does slowing the chat model for one minute change which FAQ requests hit a response cache? | No. With the same seed, the success fraction stays exactly 50.11% while the slowdown shifts only chat completions. | Assumed | [Open](https://drylay.tech/?case=percentiles-keep-outcomes) |
| [GLM-5 decode time at 16 concurrent requests](inferencex-glm5-decode) | How closely does a decode model fitted at 4, 8 and 32 concurrent requests predict median time per output token at 16? | 30.67 ms/token predicted against 33.61 measured over 160 requests, 8.8% low. At 48 and 64 concurrent requests, the error exceeds 15%. | Measured: InferenceX vLLM benchmarks, validated on a held-out run | [Open](https://drylay.tech/?case=inferencex-glm5-decode) |

For the eight comparisons, the relative changes that `case run` prints are changes of the means, (B − A) / A. The GLM-5 case prints its model error against the measurement instead. For a metric in percent, such as the cached share, the change is not a difference in percentage points: 62.4% → 86.4% prints as +38.4%. [How to read the metrics](../docs/MODEL.md#reading-case-and-compare-reports)

## Add a case

`node cli.js case new cases/my-case --from scenarios/gateway.json` creates a scenario, a description and a `case.json` with its claims. Record a baseline with `node cli.js case record cases/my-case` and explain the result in the case README. See [Contributing](../CONTRIBUTING.md).
