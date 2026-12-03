# Cases

A case runs a scenario and checks its claims against the result. Seven cases are comparisons: they run variant A and variant B on the same seeds and print both. Six keep the traffic, so both variants receive the same requests. [Stream speed](stream-speed-limit) changes the traffic itself and compares half of current traffic with current traffic. The GLM-5 case has a single variant: one run at 16 concurrent requests, compared with a held-out benchmark measurement instead of a B. `case check` runs all eight in CI. [Русская версия](README.ru.md)

Run a case from npm or from a checkout, or open it in the simulator:

```sh
npx @ser_no/drylay case run timestamp-in-prompt
node cli.js case run cases/timestamp-in-prompt
```

The 0.1.0 package on npm includes every case except GLM-5. Run that one from a checkout until 0.1.1 is published.

The numbers below are means over the seeds of each case; the GLM-5 case uses one seed. **Assumed** means that node speeds, prices and traffic are estimates: use them to compare variants, not as absolute forecasts. **Measured** means that the model was fitted to benchmark measurements and checked against a separate run.

| Case | Question | Result | Inputs | Demo |
| --- | --- | --- | --- | --- |
| [A timestamp at the start of a prompt](timestamp-in-prompt) | What happens when the system prompt starts with a value that changes on every request? | The cached share of the prompt falls from 69.9% to 0.003%, and TTFT p95 rises from 0.22 s to 2.00 s. Hourly cost and success rate stay the same. | Assumed | [Open](https://drylay.tech/?case=timestamp-in-prompt) |
| [Session affinity vs. round-robin for an agent](agent-session-affinity) | An agent makes six model calls per request. What changes when the router keeps a session on one node? | The cached share rises from 68.5% to 86.6%, and peak pool load falls from 72.2% to 43.9%. TTFT p95 improves by 9.8%. Two nodes meet the sizing target instead of three, and the bill stays the same until one is removed. | Assumed | [Open](https://drylay.tech/?case=agent-session-affinity) |
| [An agent with too little prefix cache](agent-tight-cache) | What happens if each node's prefix cache shrinks from 400,000 to 20,000 tokens? | The cached share falls from 86.6% to 46.8%, peak pool load reaches 99.1%, and only 81.89% of requests succeed. | Assumed | [Open](https://drylay.tech/?case=agent-tight-cache) |
| [A classifier handles a third of requests](classifier-frees-capacity) | A cheap model in front of the LLM answers 30% of requests. How much does the bill drop? | It rises by 9.6%, from $15.00 to $16.44 per hour. Peak pool load falls from 67.6% to 44.4%, so the savings appear only after a node is removed. | Assumed | [Open](https://drylay.tech/?case=classifier-frees-capacity) |
| [Stream speed hits its limit before TTFT](stream-speed-limit) | At what traffic does TPOT p95 exceed 25 ms per token, and do TTFT or the success rate show it? | TPOT p95 is 22.6 ms at half of current traffic and 26.6 ms at current traffic. TTFT p95 stays at 0.22 s and 99.99% of requests succeed, so only a TPOT condition catches it. | Assumed | [Open](https://drylay.tech/?case=stream-speed-limit) |
| [A second replica splits prefix cache reuse](replica-prefix-cache) | Three identical requests go round-robin to cold replicas. How does the cached share change from one replica to two? | It halves, from 160 to 80 of 300 input tokens, because each replica warms its own cache. | Assumed | [Open](https://drylay.tech/?case=replica-prefix-cache) |
| [Sampling percentiles preserves request outcomes](percentiles-keep-outcomes) | Does slowing the chat model for one minute change which FAQ requests hit a response cache? | No. With the same seed, the success fraction stays exactly 50.11% while the slowdown shifts only chat completions. | Assumed | [Open](https://drylay.tech/?case=percentiles-keep-outcomes) |
| [GLM-5 decode time at 16 concurrent requests](inferencex-glm5-decode) | How closely does a decode model fitted at 4, 8 and 32 concurrent requests predict median time per output token at 16? | 30.67 ms/token predicted against 33.61 measured over 160 requests, 8.8% low. At 48 and 64 concurrent requests, the error exceeds 15%. | Measured: InferenceX vLLM benchmarks, validated on a held-out run | [Open](https://drylay.tech/?case=inferencex-glm5-decode) |

For the seven comparisons, the relative changes that `case run` prints are changes of the means, (B − A) / A. The GLM-5 case prints its model error against the measurement instead. For a metric in percent, such as the cached share, the change is not a difference in percentage points: 68.5% → 86.6% prints as +26.3%. [How to read the metrics](../docs/MODEL.md#reading-case-and-compare-reports)

## Add a case

`node cli.js case new cases/my-case --from scenarios/gateway.json` creates a scenario, a description and a `case.json` with its claims. Record a baseline with `node cli.js case record cases/my-case` and explain the result in the case README. See [Contributing](../CONTRIBUTING.md).
