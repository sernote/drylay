# Drylay

[![CI](https://github.com/sernote/drylay/actions/workflows/ci.yml/badge.svg)](https://github.com/sernote/drylay/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@ser_no/drylay)](https://www.npmjs.com/package/@ser_no/drylay) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Drylay — a runnable platform model: test changes before prod.**

One JSON file describes the platform. Edit it on the browser board or with a coding agent, then run the same engine in the CLI to dry-test before/after queues, latency, failures and spend. Built-in nodes start with AI platforms: gateways, routers, prefix caches, LLM pools, external APIs, multi-step agents and queued services.

[Open the simulator](https://drylay.tech/) · [Cases gallery](https://drylay.tech/cases/) · [npm](https://www.npmjs.com/package/@ser_no/drylay) · [Русский](README.ru.md)

More on LLM routing and caching at [notevskii.tech](https://notevskii.tech/ai-platform/) and in my [engineering notes on Telegram](https://t.me/+5selvK-B8DlmMDNi).

<a href="https://drylay.tech/showreel.mp4">
  <picture>
    <source media="(prefers-reduced-motion: no-preference)" srcset="docs/showreel-preview.webp">
    <img src="docs/screenshot.png" alt="A router sends traffic to three LLM replicas as one goes offline.">
  </picture>
</a>

[Watch the demo (56 seconds)](https://drylay.tech/showreel.mp4)

- **One engine everywhere.** The browser simulator, the `drylay` CLI and the agent skill run the same deterministic engine. A scenario and a seed give the same numbers in each.
- **A/B on the same traffic.** With the same seed and the same traffic settings, both variants receive requests at the same times and sizes, so a change to gateways, caches, routers, tools or model replicas is measured on identical requests across several seeds. A variant that changes the traffic itself, such as `traffic=0.5`, receives a different request stream. It runs in Node.js or a browser tab, without Python or a GPU.
- **Evidence on every result.** A scenario is `assumed` until you fit its nodes to measurements (`calibrated`) and check it against observed traffic (`validated`). Reports carry that label.

## Run a dry test

How much can the position of a timestamp in a prompt matter? This bundled case runs both variants on the same requests. It needs Node.js 18 or later.

```sh
npx @ser_no/drylay case run timestamp-in-prompt
```

```text
| Metric | A: stable prefix | B: timestamp at the start | B vs. A |
| TTFT p95, s | 0.279 | 2.566 | +819.0 % |
| Peak one-minute pool load, % | 53.9 | 97.4 | +80.8 % |
| Prompt served from cache, % | 69.8 | 0.0 | -100.0 % |
| $ per hour | 15.00 | 15.00 | 0.0 % |
| Nodes needed at target utilization | 3 | ≥ 4 | +33.3 % |
```

With a stable prefix, three rented replicas serve 69.8% of prompt tokens from cache. Put a fresh timestamp first and the cache drops to 0%. Across the same five seeds, p95 time to first token rises from **0.28 s to 2.57 s**. Both variants cost $15/hour, but peak load jumps past the 75% sizing target to 97.4%, requiring at least a fourth replica. The case uses assumed node speeds and prices. [Scenario and results](cases/timestamp-in-prompt) · [Open in the simulator](https://drylay.tech/?case=timestamp-in-prompt)

## Will $25 an hour cover 50% more traffic?

When the GPU fills up, you can wait or send new requests straight to an external API. At today’s load, the second option cuts mean p95 time to first token **from 2.58 s to 0.45 s** across five runs. The closest of those five runs comes within $0.68/h of the limit. With 50% more traffic, **all five runs go over budget**.

On the [board](https://drylay.tech/), choose **A/B under load → GPU → API demo**. In the terminal, the first command checks today’s load (5/5, exit 0). The second also requires 1.5× (0/5, exit 1) and shows how the design behaves at 2×.

```sh
npx @ser_no/drylay review --demo --loads 1
npx @ser_no/drylay review --demo
```

Use **Copy Markdown** for a PR and **Save plan** to keep both diagrams and the test settings. [Try your own change and run it in CI](docs/REVIEW.md).

## Give your agent the skill

Run this once in the project where you use Claude Code, Codex or Cursor (works on Node.js 18+ without a separate installer and writes `.claude/skills/drylay/SKILL.md` and `.agents/skills/drylay/SKILL.md`):

```sh
npx @ser_no/drylay skill install
```

> “Edit a copy of `platform.json` to send requests to the external API as soon as all GPU slots fill. At 1× and 1.5×, can we stay within $25/h and one second p95 time to first token with at least 99% success? Link the comparison.”

The agent edits the JSON and runs `review` with `--format agent-v1 --link`. Its PR comment identifies the load that broke the budget and links to both diagrams. A teammate can open the board and rerun the same plan. [Read the skill](.claude/skills/drylay/SKILL.md) or inspect the contract with `npx @ser_no/drylay schema --json --topic command.review`.

## Test a change on your platform

Start from a template or your own JSON, then dry-test the change before you make it. Here every LLM replica's KV cache pool shrinks from 400,000 to 50,000 tokens:

```sh
npx @ser_no/drylay init gateway -o gateway.json
npx @ser_no/drylay compare gateway.json --set-b "@llm.cacheK=50" --slo "ttft95<=1.5,okShare>=99.5"
```

```text
| Metric | A | B | Δ | Direction | Consistency |
| Successful, % | 99.96 | 83.70 | -16.3 % | worse | consistent, 5/5 |
| TTFT p95, s | 1.013 | 32.765 | +3133.4 % | worse | consistent, 5/5 |
| $ per hour | 15.00 | 15.00 | 0.0 % | — | unchanged |
| Prompt served from cache, % | 69.1 | 51.2 | -25.9 % | worse | consistent, 5/5 |
SLO for B: failed — TTFT p95, s: 32.765 (requires <= 1.500); Successful, %: 83.70 (requires >= 99.50).
```

The bill stays the same, but active requests now wait for KV room, node queues fill and one request in six is refused. To open the same A/B comparison in the [simulator](https://drylay.tech/) and inspect where queues build up:

```sh
npx @ser_no/drylay share gateway.json --set-b "@llm.cacheK=50"
```

To size the pool instead, search for the smallest one that meets the same targets at twice the traffic:

```sh
npx @ser_no/drylay capacity gateway.json --find nodes --pool "@llm" --traffic 2 --slo "ttft95<=1.5,okShare>=99.5" --node-range 1:8 --format agent-v1
```

## Cases

Ten cases ask platform questions. Eight compare variants A and B on the same requests. [Stream speed](cases/stream-speed-limit) compares two traffic levels instead: half of current traffic in A, current traffic in B. The GLM-5 case runs a single variant fitted to measurements and checks it against a held-out benchmark. CI checks the claims of every case.

| Case | Result | Demo |
| --- | --- | --- |
| [Timestamp at the start of a prompt](cases/timestamp-in-prompt) | Cached prompt falls from 69.8% to 0.0%, TTFT p95 rises from 0.28 s to 2.57 s, cost unchanged | [Open](https://drylay.tech/?case=timestamp-in-prompt) |
| [An agent on an external API loses prompt caching](cases/agent-api-cache) | Cached prompt drops from 87.7% to 0.9%, hourly API spend jumps from $255 to $811 (+218%), TTFT p95 rises 21.9% | [Open](https://drylay.tech/?case=agent-api-cache) |
| [External API vs an owned GPU over a full day](cases/api-vs-gpu-day) | Local GPU cuts TTFT p95 by 69.5% (0.79 s to 0.24 s), but slower decode raises end-to-end p95 by 69.0% (8.8 s to 14.8 s) and overnight idle leaves it 55.4% costlier ($5.00 vs $3.22/h) | [Open](https://drylay.tech/?case=api-vs-gpu-day) |
| [GPU burst to external API](cases/gpu-burst-to-api) | Spilling to an external API when GPU slots fill cuts TTFT p95 by 82.4% (2.58 s to 0.45 s) during a 3× spike for +11.7% spend | [Open](https://drylay.tech/?case=gpu-burst-to-api) |
| [Session affinity for an agent](cases/agent-session-affinity) | Peak pool load falls from 100.0% to 68.9% and TTFT p95 drops 79.7% while success climbs to 100% | [Open](https://drylay.tech/?case=agent-session-affinity) |
| [An agent with too little prefix cache](cases/agent-tight-cache) | A 20,000-token KV pool cuts the cached prompt from 86.4% to 31.1%, and only 1.20% of requests succeed | [Open](https://drylay.tech/?case=agent-tight-cache) |
| [A classifier handles 30% of requests](cases/classifier-frees-capacity) | The bill rises 9.6%; peak pool load falls from 95.7% to 56.6%, freeing headroom without adding a fourth node | [Open](https://drylay.tech/?case=classifier-frees-capacity) |
| [A retry budget stops a gateway retry storm](cases/retry-storm) | Across a 240 s run with a 20 s burst, success jumps from 35.6% to 83.2% and TTFT p95 drops 73.0% as pool load falls from 94.2% to 57.6% | [Open](https://drylay.tech/?case=retry-storm) |
| [Stream speed hits its limit before TTFT](cases/stream-speed-limit) | TPOT p95 crosses 32 ms while TTFT p95 stays under 1.5 s (1.01 s) and 99.96% succeed | [Open](https://drylay.tech/?case=stream-speed-limit) |
| [GLM-5 decode time at 16 concurrent requests](cases/inferencex-glm5-decode) | Measured: 30.67 ms/token predicted against 33.61 in a held-out vLLM benchmark | [Open](https://drylay.tech/?case=inferencex-glm5-decode) |

Two more cases pin engine invariants: [a second replica splits prefix cache reuse](cases/replica-prefix-cache) ([open](https://drylay.tech/?case=replica-prefix-cache)) and [sampling percentiles preserves outcomes](cases/percentiles-keep-outcomes) ([open](https://drylay.tech/?case=percentiles-keep-outcomes)). [Questions, results and evidence for every case](cases)

## Optional: calibrate with your own measurements

Start with a [scenario](scenarios) and replace its assumed rates with measurements from your serving stack. Fit node speeds on one benchmark, then check the model against a separate traffic window. To mark a calibrated scenario as validated, every compared metric must fall within 15% of its observation.

In the [InferenceX GLM-5 case](cases/inferencex-glm5-decode), Drylay predicts median time per output token for a held-out vLLM benchmark at concurrency 16. The model gives 30.67 ms/token against 33.61 measured (8.8% low). At concurrency 48 and 64, its error exceeds 15%.

Where the LLM node numbers come from: `calibrate` fits `prefillTps` and `decodeTps` from a GuideLLM benchmark of your model on your GPU ([GuideLLM](docs/GUIDELLM.md)), and `backtest` checks the result against vLLM metrics from Prometheus ([vLLM](docs/VLLM.md)). `cacheK` is the KV cache size in thousands of tokens. vLLM logs it at startup in tokens (`GPU KV cache size: 120,000 tokens`), so divide by 1,000 (`cacheK: 120`); [Model assumptions](docs/MODEL.md) explain how Drylay uses it.

- [Calibrate from GuideLLM](docs/GUIDELLM.md)
- [Backtest against vLLM metrics from Prometheus](docs/VLLM.md)
- [Model assumptions](docs/MODEL.md) · [Scenario schema](docs/SCHEMA.md) · [Glossary](docs/GLOSSARY.md) · [All cases](cases)

[Self-hosting and private editions](docs/EDITIONS.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
