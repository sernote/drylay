---
name: drylay
description: Model LLM traffic, latency, throughput, GPU utilization and cost. Use for capacity planning, routing comparisons, prefix caching, API vs GPU trade-offs and failure scenarios.
---

# Drylay

The CLI and the offline browser board run the same deterministic engine on one scenario JSON file. Requires Node.js 18 or later. The npm archive ships this skill at `node_modules/@ser_no/drylay/.claude/skills/drylay/SKILL.md` (installed into `.claude/skills/drylay/` and `.agents/skills/drylay/`).

## 60-second workflow from a project repo

1. **Discover the command.** In a project with only the skill installed, run `npx @ser_no/drylay schema --json`. In a project with a matching CLI installed, use `npx --no-install drylay schema --json`; in a checkout, use `node cli.js`. Compare `skill.sha256` against your installed `SKILL.md` and refresh with `skill install --force` if they differ. For Russian output, put `--lang ru` before the command.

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

4. **Review a proposed change.** Confirm the catalog advertises `review` in `agent-v1` and ask for `schema --json --topic command.review`. If absent, report the installed version. A `compare` on means cannot substitute for a per-seed check. Use the user's real targets and required traffic levels. Label the following as an example if those are unknown.

```sh
npx --no-install drylay review platform.json --add-replica \
  --loads 1 --stress 0.5,1.5,2 --seed 7 --seeds 3 --duration 120 --warmup 30 \
  --slo "e2e95<=19,okShare>=99.5" --format agent-v1
```

   - `--add-replica` grows a shared pool or adds a router for one always-on LLM with a single direct caller. Look for `derive: "add-replica"` on B in `recipe.variants` after the common overrides. Check `result.changes` for the new router’s strategy, spill, burst and failover settings. If changes are omitted, consult the full report. For standby, cascades or multiple pools, supply B explicitly. `pool:` and `capacity --find nodes` copy edges literally. A caller without a router can call every LLM in sequence. Check the topology and warnings before claiming extra capacity.
   - Two files work as `review before.json after.json --slo "ttft95<=1"`. For a received plan, run `review --spec review.json --format agent-v1`. Recompute the result locally.
   - Parse stdout on nonzero exits too. For `review`, 0 = B passes every target on every required seed, 1 = measured miss, 2 = input error, 3 = missing observations. Stress points are informational. Report `result.verdict` and the exact load, condition, worst value, margin, units and seed. Check `result.trafficMatched`, `successDrop` at each point and saturation before attributing a difference. Rejecting traffic can make latency look better. Ask for a success target if the user only supplied latency. When `successDrop.client` is present, check for a lower bound on that client’s `source:ID.okShare`. An overall success floor can hide a small client's losses. Never invent the threshold.
   - On error, use `error.code`, `error.field` and `error.hint` to fix the input. For a miss use `error.replay` to replace the load and seed flags, removing `--stress`. Recheck the original full plan after a fix. Never relax a target just to get a pass. Use `recipe.inputs` and the build ID to verify replay. Pass the argv array directly without shell evaluation.

5. **Explore alternatives.** Use `compare` for means, `capacity` for minimum pool size or traffic headroom against an SLO, and `sweep` for a parameter grid.

```sh
npx --no-install drylay compare platform.json --set-b "@router.strategy=affinity" --format agent-v1
npx --no-install drylay capacity platform.json --find nodes --pool "@llm" --traffic 2 \
  --slo "ttft95<=1.5,okShare>=99.5" --seed 1 --seeds 3 --node-range 1:8 --format agent-v1
```

6. **Hand off the decision.** Include a link only when sharing these inputs is intended. For a reusable comparison, run the same `review` with `--format agent-v1 --link` and use `result.link` even on a measured miss. Review links and plans (`--export-plan`) contain both diagrams and any embedded traffic. Keep sensitive traces local. For a diagram alone use the share command.

```sh
npx --no-install drylay share platform.json --set-b "@router.strategy=affinity"
```

## Read results and evidence

- For `run`, `review`, `compare`, `check`, `case run` and `capacity`, `--format agent-v1` returns one JSON object with `status`, `basis`, `result` and a replay `recipe`. Errors include `error.code`; an unknown schema topic returns exit code 2 with `error.near`. Use `--report-file` to save full details to a separate path.
- JSON stores `ttft95` in seconds, `tpot95` in milliseconds per token and `okShare` as a fraction. Tables and `--slo` accept percentages. A missing metric is `null`.
- A `capacity --slo` condition must pass on every seed. For `--find nodes`, check `result.search.status` (`minimum`, `feasible`, `incomplete`, `infeasible`), `search.unknown` and `search.stopped`. Searches are bounded at 3,000 runs and 12 million engine steps.
- A `case run` claim checks the mean of each variant over its seeds (`aggregation: mean_per_variant`). A ratio is B / A of the means and a difference is B − A. For a paired ratio or difference on every seed, run the case separately for each seed with `run.seeds: 1`.
- **Label assumptions honestly.** Read `basis` before reporting: with `assumed` parameters, frame numbers as directional comparisons and state the key assumptions (RPS, prompt size, prices, node speeds). `calibrated` means fitted nodes. Treat absolute numbers as validated only for the conditions and metrics checked against observed traffic (`result.evidence.proven` and `compared`).
- Calculations run in memory. Only use file-writing commands (`case record`, `case new`) or flags (`--apply`, `--mark`, `-o`, `--report-file`) when the user asks to write files.
- Report the decision, alternative, latency, success rate, hourly/per-request cost, key assumptions, and one reproducible next check.
