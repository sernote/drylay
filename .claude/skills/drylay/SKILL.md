---
name: drylay
description: Model LLM traffic, latency, throughput, GPU utilization and cost. Use for capacity planning, routing comparisons, prefix caching and failure scenarios.
---

# Drylay

The CLI and the offline editor run the same engine. A scenario is a JSON file. The CLI requires Node.js 18 or later.

In a checkout, run `node cli.js <command>`. In a project with the package installed, use `npx --no-install drylay <command>`. To run the published package directly, use its scoped name, for example `npx @ser_no/drylay help`. Read the installed version's catalog before selecting flags. For Russian output, put `--lang ru` before the command.

This file ships at `node_modules/@ser_no/drylay/.claude/skills/drylay/SKILL.md`. Copy it into your project's `.claude/skills/drylay/` or `.agents/skills/drylay/` directory as appropriate for your client.

## Choose a command

Run `npx --no-install drylay schema --json` for the installed operations, topics, output formats and file writes. Request details one topic at a time:

- `npx --no-install drylay schema --json --topic command.capacity` gives the search flags, units and SLO syntax.
- `--topic node.llm` lists parameters you can override, such as `--set "@llm.maxSeqs=64"`.
- `--topic metric.ttft95` gives storage and display units, direction and allowed comparisons.

An unknown topic returns exit code 2 and suggestions in `error.near`. Use `capacity` to test traffic or pool size against an SLO, `compare` for two alternatives, `sweep` for a parameter grid and `check` to validate a file.

## Interpret the evidence

Read `basis` before reporting a forecast. With `assumed` parameters, compare alternatives and label the assumptions. `calibrated` parameters come from node measurements. A `validated` scenario has also been checked against observed traffic. Give absolute latency or cost forecasts only for calibrated or validated inputs, with their evidence and limitations. Ask for missing rates, prices, concurrency or prefix distribution. See `docs/MODEL.md` for the model assumptions.

Calculations run in memory. `case record` and `case new` always write files. Only use these commands or file-writing flags (`--apply`, `--mark`, `-o`, `--report-file`) when the user requests a file change.

## Read and replay a result

```sh
npx --no-install drylay capacity my.json --find nodes --pool "@llm" --traffic 2 \
  --slo "ttft95<=1.5,okShare>=99.5" --seed 1 --seeds 3 --node-range 1:8 --format agent-v1
```

For `run`, `compare`, `check`, `case run` and `capacity`, `--format agent-v1` returns a JSON object with `status`, `basis`, `result` and a replay `recipe`. Errors include `error.code`. To retain all runs, use `--report-file` with a separate output path.

For a node search, `result.search.status` is `minimum` when every smaller size in the range was tested, `feasible` when a passing size has untested smaller sizes, `incomplete` when no size passed and untested sizes remain, and `infeasible` when every size in the range was ruled out. Inspect `search.unknown` and `search.stopped`. An explicit `--node-range` checks sizes in ascending order. The default binary search up to 256 nodes can establish feasibility. Traffic searches return the tested `highestPassing` and `lowestFailing` points. Searches are bounded at 3,000 runs and 12 million engine steps. `result.tested` and `result.conditions` identify seeds, worst values, failing conditions and units.

JSON stores `ttft95` in seconds, `tpot95` in milliseconds per token and `okShare` as a fraction. The table and SLO input express success as a percentage. A missing metric is `null`. A `capacity --slo` condition must pass on every seed. In the legacy `--json` output, `minNodes` is the size found by the search, `atMin` is its mean and `belowViolation` records a failure at the next smaller size.

A `case run` claim checks the mean of each variant over its seeds (`aggregation: mean_per_variant`). A ratio is B / A of the means and a difference is B − A. For a paired ratio or difference on every seed, run the case separately for each seed with `run.seeds: 1`. Per-variant minima and maxima are under `result.variants`.

Report the decision, alternative, latency, success rate and hourly cost, along with the evidence for the inputs and a measurement that could change the conclusion.
