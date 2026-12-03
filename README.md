# drylay

drylay is an **infrastructure model for agents**. Give a coding agent a JSON diagram of your LLM platform and a traffic trace. It can replay the same requests through two routing policies, take a replica offline, or find the smallest pool that meets your latency target. Open the same scenario in the browser to inspect the queues and edit the model.

[Open the simulator](https://drylay.tech/) · [npm](https://www.npmjs.com/package/@ser_no/drylay) · [Русский](README.ru.md)

<a href="https://drylay.tech/showreel.mp4">
  <picture>
    <source media="(prefers-reduced-motion: no-preference)" srcset="docs/showreel-preview.webp">
    <img src="docs/screenshot.png" alt="A router sends traffic to three LLM replicas as one goes offline.">
  </picture>
</a>

[Watch the demo (56 seconds)](https://drylay.tech/showreel.mp4)

## Try a case

How much can the position of a timestamp in a prompt matter? Run this case with Node.js 18 or later.

```sh
npx @ser_no/drylay case run timestamp-in-prompt
```

With a stable prefix, three rented replicas serve 69.9% of prompt tokens from cache. Put a fresh timestamp first and the cache serves less than 0.01%. Across the same five seeds, p95 time to first token rises from **0.22 s to 2.00 s**. Both variants cost $15/hour. The case uses assumed node speeds and prices. [Scenario and results](cases/timestamp-in-prompt)

## Give your agent the skill

Run this once in the project where you use Claude Code, Codex or Cursor. The skills installer requires Node.js 22.20 or later.

```sh
npx --yes skills add sernote/drylay --skill drylay --agent claude-code codex cursor -y
```

Ask your agent *“With twice the traffic, how many replicas do we need for p95 time to first token under 1.5 seconds and at least 99.5% success? Show what happens with one fewer replica.”*

The agent can run `npm exec --yes --package=github:sernote/drylay -- drylay schema --json` to discover the current CLI. [Read the skill](.claude/skills/drylay/SKILL.md)

To reproduce the search from a checkout, run these commands.

```sh
node cli.js init gateway -o platform.json
node cli.js capacity platform.json --find nodes --pool "@llm" --traffic 2 --slo "ttft95<=1.5,okShare>=99.5" --node-range 1:8 --format agent-v1
```

## Use your own measurements

Start with a [scenario](scenarios) and replace its assumed rates with measurements from your serving stack. Fit node speeds on one benchmark, then check the model against a separate traffic window. To mark a calibrated scenario as validated, every compared metric must fall within 15% of its observation.

In the [InferenceX GLM-5 case](cases/inferencex-glm5-decode), drylay predicts median time per output token for a held-out vLLM benchmark at concurrency 16. The model gives 30.67 ms/token against 33.61 measured (8.8% low). At concurrency 48 and 64, its error exceeds 15%.

- [Calibrate from GuideLLM](docs/GUIDELLM.md)
- [Backtest against vLLM metrics from Prometheus](docs/VLLM.md)
- [Model assumptions](docs/MODEL.md) · [Scenario schema](docs/SCHEMA.md) · [More cases](cases)

## drylay and Vidur

Vidur uses model and GPU profiles to study scheduling, parallelism and latency inside an inference deployment. Its Python setup supports mamba, venv and conda. drylay models the request path across gateways, caches, tools and model replicas. Run a case with `npx` or edit a scenario in the standalone browser simulator. [Vidur](https://github.com/microsoft/vidur)

[Self-hosting and private editions](docs/EDITIONS.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
