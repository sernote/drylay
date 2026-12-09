---
name: drylay
description: Model LLM traffic, latency, throughput, GPU utilization and cost. Use for capacity planning, routing comparisons, prefix caching, API vs GPU trade-offs and failure scenarios.
---

# Drylay

The CLI and the offline browser board run the same deterministic engine on one scenario JSON file. Requires Node.js 18 or later. The npm archive ships this skill at `node_modules/@ser_no/drylay/.claude/skills/drylay/SKILL.md` (installed into `.claude/skills/drylay/` and `.agents/skills/drylay/`).

## 60-second workflow from a project repo

1. **Discover the command.** In a project with only the skill installed, run `npx @ser_no/drylay schema --json`. In a project with a matching CLI installed, use `npx --no-install drylay schema --json`; in a checkout, use `node cli.js`. For Russian output, put `--lang ru` before the command.

2. **Start from a template and the repo's own config.** Read the user's app, agent, gateway, LiteLLM, vLLM, or API config — or ask for rough numbers: RPS, prompt/output tokens, shared prefix share, agent steps, API pricing or GPU count. Pick the closest starter (`platform`, `gateway`, `rag`, `agent`, `day`). Only write a file into the repo when the user asks to save one (otherwise write to a temporary file):

```sh
npx --no-install drylay init platform -o platform.json
```

3. **Edit the JSON and validate.** Adjust node parameters directly in the scenario JSON, then run `check --format agent-v1` to catch unreachable nodes, invalid fields, or warnings. Request parameter details one topic at a time:
   - `npx --no-install drylay schema --json --topic node.llm` (and `node.api`, `node.agent`, `node.router`, `node.gateway`, `node.source`)
   - `--topic command.compare`, `--topic command.capacity`, `--topic metric.ttft95`

   High-leverage knobs to map from a real codebase:
   - **Client (`source`)**: `rps`, `prompt`, `sharedPct`, `prefixes`, `out`, `profile` (`flat` vs `day`), `nightPct`
   - **Agent (`agent`)**: `steps`, `stepOut`, `toolTokens` (+ downstream `tools` latency)
   - **External API (`api`)**: `priceIn`, `priceCached`, `priceCacheWrite`, `priceOut`, `cacheTtl`, `prefillTps`, `ttftMs`, `tps`, `limit`, `itpm`, `otpm`
   - **LLM node (`llm`)**: `maxSeqs`, `cacheK` (KV cache in thousands of tokens), `prefillTps`, `decodeTps`, `batchPenalty`, `costHour`, `billing` (`hour` vs `own`)
   - **Router (`router`)**: `strategy` (`rr`, `least`, `affinity`, `cascade`, `standby`), `spill`, `burst`, `failover`
   - **Gateway (`gateway`)**: `limit`, `retries`, `attemptTimeout`, `retryBudget`, `retryBackoffMs`

4. **Run A/B or sizing.** Use `compare` for two alternatives on the same traffic, `capacity` for minimum pool size or traffic headroom against an SLO, and `sweep` for a parameter grid:

```sh
npx --no-install drylay compare platform.json --set-b "@router.strategy=affinity" --format agent-v1
npx --no-install drylay capacity platform.json --find nodes --pool "@llm" --traffic 2 \
  --slo "ttft95<=1.5,okShare>=99.5" --seed 1 --seeds 3 --node-range 1:8 --format agent-v1
```

5. **Give the human a clickable browser link.** Always finish with `share` (with `--set-b` to embed an instant A/B comparison) so the user can inspect the diagram and share it with their team:

```sh
npx --no-install drylay share platform.json --set-b "@router.strategy=affinity"
```

## Read results and evidence

- For `run`, `compare`, `check`, `case run` and `capacity`, `--format agent-v1` returns one JSON object with `status`, `basis`, `result` and a replay `recipe`. Errors include `error.code`; an unknown schema topic returns exit code 2 with `error.near`. Use `--report-file` to save full details to a separate path.
- JSON stores `ttft95` in seconds, `tpot95` in milliseconds per token and `okShare` as a fraction. Tables and `--slo` accept percentages. A missing metric is `null`.
- A `capacity --slo` condition must pass on every seed. For `--find nodes`, check `result.search.status` (`minimum`, `feasible`, `incomplete`, `infeasible`), `search.unknown` and `search.stopped`. Searches are bounded at 3,000 runs and 12 million engine steps.
- A `case run` claim checks the mean of each variant over its seeds (`aggregation: mean_per_variant`). A ratio is B / A of the means and a difference is B − A. For a paired ratio or difference on every seed, run the case separately for each seed with `run.seeds: 1`.
- **Label assumptions honestly.** Read `basis` before reporting: with `assumed` parameters, frame numbers as directional comparisons and state the key assumptions (RPS, prompt size, prices, node speeds). Only give absolute latency or budget forecasts when inputs are `calibrated` (e.g. GuideLLM) or `validated` (e.g. vLLM Prometheus backtest, checking `result.evidence.proven` and `compared`).
- Calculations run in memory. Only use file-writing commands (`case record`, `case new`) or flags (`--apply`, `--mark`, `-o`, `--report-file`) when the user asks to write files.
- Report the decision, alternative, latency, success rate, hourly/per-request cost, key assumptions, and the clickable browser link.
