# Drylay

[![CI](https://github.com/sernote/drylay/actions/workflows/ci.yml/badge.svg)](https://github.com/sernote/drylay/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@ser_no/drylay)](https://www.npmjs.com/package/@ser_no/drylay) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Drylay simulates LLM traffic, latency, capacity and cost in your browser or terminal. It is an **infrastructure model for agents**. Give a coding agent a JSON diagram of your LLM platform and a traffic trace. It can replay the same requests through two routing policies, take a replica offline, or find the smallest pool that meets your latency target. Open the same scenario in the browser to inspect the queues and edit the model.

[Open the simulator](https://drylay.tech/) · [npm](https://www.npmjs.com/package/@ser_no/drylay) · [Русский](README.ru.md)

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

## Try a case

How much can the position of a timestamp in a prompt matter? Run this case with Node.js 18 or later.

```sh
npm exec --yes --package=github:sernote/drylay -- drylay case run timestamp-in-prompt
```

npm still serves version 0.1.0, which prints older numbers for this case (TTFT p95 0.22 → 2.00 s). Running from GitHub, as above, or from a checkout reproduces the table below.

```text
| Metric | A: stable prefix | B: timestamp at the start | B vs. A |
| TTFT p95, s | 0.279 | 2.566 | +819.0 % |
| Peak one-minute pool load, % | 53.9 | 97.4 | +80.8 % |
| Prompt served from cache, % | 69.8 | 0.0 | -100.0 % |
| $ per hour | 15.00 | 15.00 | 0.0 % |
| Nodes needed at target utilization | 3 | ≥ 4 | +33.3 % |
```

With a stable prefix, three rented replicas serve 69.8% of prompt tokens from cache. Put a fresh timestamp first and the cache drops to 0%. Across the same five seeds, p95 time to first token rises from **0.28 s to 2.57 s**. Both variants cost $15/hour, but peak load jumps past the 75% sizing target to 97.4%, requiring at least a fourth replica. The case uses assumed node speeds and prices. [Scenario and results](cases/timestamp-in-prompt) · [Open in the simulator](https://drylay.tech/?case=timestamp-in-prompt)

## Cases

Seven cases compare variants A and B with assumed parameters. Six keep the traffic, so with the same seeds both variants receive the same requests. [Stream speed](cases/stream-speed-limit) compares two traffic levels instead: half of current traffic in A, current traffic in B. The GLM-5 case runs a single variant fitted to measurements and checks it against a held-out benchmark. CI checks the claims of all eight.

| Case | Result | Demo |
| --- | --- | --- |
| [Timestamp at the start of a prompt](cases/timestamp-in-prompt) | Cached prompt falls from 69.8% to 0.0%, TTFT p95 rises from 0.28 s to 2.57 s, cost unchanged | [Open](https://drylay.tech/?case=timestamp-in-prompt) |
| [Session affinity for an agent](cases/agent-session-affinity) | Peak pool load falls from 100.0% to 68.9% and TTFT p95 drops 79.7% while success climbs to 100% | [Open](https://drylay.tech/?case=agent-session-affinity) |
| [An agent with too little prefix cache](cases/agent-tight-cache) | A 20,000-token KV pool cuts the cached prompt from 86.4% to 31.1%, and only 1.20% of requests succeed | [Open](https://drylay.tech/?case=agent-tight-cache) |
| [A classifier handles 30% of requests](cases/classifier-frees-capacity) | The bill rises 9.6%; peak pool load falls from 95.7% to 56.6%, freeing headroom without adding a fourth node | [Open](https://drylay.tech/?case=classifier-frees-capacity) |
| [Stream speed hits its limit before TTFT](cases/stream-speed-limit) | TPOT p95 crosses 32 ms while TTFT p95 stays under 1.5 s (1.01 s) and 99.96% succeed | [Open](https://drylay.tech/?case=stream-speed-limit) |
| [A second replica splits prefix cache reuse](cases/replica-prefix-cache) | Cached input halves, from 160 to 80 of 300 tokens | [Open](https://drylay.tech/?case=replica-prefix-cache) |
| [Sampling percentiles preserves outcomes](cases/percentiles-keep-outcomes) | A slowdown on one stream leaves the other's success fraction at exactly 50.11% | [Open](https://drylay.tech/?case=percentiles-keep-outcomes) |
| [GLM-5 decode time at 16 concurrent requests](cases/inferencex-glm5-decode) | Measured: 30.67 ms/token predicted against 33.61 in a held-out vLLM benchmark | [Open](https://drylay.tech/?case=inferencex-glm5-decode) |

[Questions, results and evidence for every case](cases)

## Give your agent the skill

Run this once in the project where you use Claude Code, Codex or Cursor. The skills installer requires Node.js 22.20 or later.

```sh
npx --yes skills add sernote/drylay --skill drylay --agent claude-code codex cursor -y
```

On Node.js 18 or 20, copy the skill file into the project instead. Claude Code reads it from `.claude/skills/drylay/SKILL.md`, Codex and Cursor from `.agents/skills/drylay/SKILL.md`. These commands write both.

```sh
mkdir -p .claude/skills/drylay .agents/skills/drylay
curl -fsSL https://raw.githubusercontent.com/sernote/drylay/main/.claude/skills/drylay/SKILL.md -o .claude/skills/drylay/SKILL.md
cp .claude/skills/drylay/SKILL.md .agents/skills/drylay/SKILL.md
```

Ask your agent *“With twice the traffic, how many replicas do we need for p95 time to first token under 1.5 seconds and at least 99.5% success? Show what happens with one fewer replica.”*

The agent can run `npm exec --yes --package=github:sernote/drylay -- drylay schema --json` to discover the current CLI. [Read the skill](.claude/skills/drylay/SKILL.md)

`--format agent-v1`, the skill file, the GLM-5 case and the primary / standby router arrived in 0.1.1. With 0.1.0, run them from GitHub as above or from a checkout. To reproduce the search from a checkout, run these commands.

```sh
node cli.js init gateway -o platform.json
node cli.js capacity platform.json --find nodes --pool "@llm" --traffic 2 --slo "ttft95<=1.5,okShare>=99.5" --node-range 1:8 --format agent-v1
```

## Use your own measurements

Start with a [scenario](scenarios) and replace its assumed rates with measurements from your serving stack. Fit node speeds on one benchmark, then check the model against a separate traffic window. To mark a calibrated scenario as validated, every compared metric must fall within 15% of its observation.

In the [InferenceX GLM-5 case](cases/inferencex-glm5-decode), Drylay predicts median time per output token for a held-out vLLM benchmark at concurrency 16. The model gives 30.67 ms/token against 33.61 measured (8.8% low). At concurrency 48 and 64, its error exceeds 15%.

- [Calibrate from GuideLLM](docs/GUIDELLM.md)
- [Backtest against vLLM metrics from Prometheus](docs/VLLM.md)
- [Model assumptions](docs/MODEL.md) · [Scenario schema](docs/SCHEMA.md) · [Glossary](docs/GLOSSARY.md) · [All cases](cases)

[Self-hosting and private editions](docs/EDITIONS.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
