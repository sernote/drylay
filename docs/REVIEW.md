# Will this change hold under load?

[По-русски](REVIEW.ru.md) · [Model](MODEL.md) · [Scenario format](SCHEMA.md)

Use `review` when a change has to meet specific targets. A is the reference. B is the proposed change. The same engine powers the browser, terminal, CI and agent output. Everything runs locally, including the example.

## Will the budget cover 50% more traffic?

Open **A/B under load → GPU → API demo** on the starter board, or run the following with the installed CLI.

```sh
drylay review --demo
```

The terminal shows the verdict, the binding target, and how to replay the observation. A filled circle marks a required load. Redirect standard output or use `-o review.md` for a Markdown note with every target. Use `--format agent-v1` for a single JSON record.

A waits for the GPU queue to reject a request before sending it to the external API. B sends overflow to the API as soon as all GPU slots fill. We require at most one second p95 time to first token, spending at most $25/h and at least 99% success among completed requests.

| Load | TTFT p95, A → B¹ | B cost/h¹ | B cost/h range | A passes | B passes |
|---|---:|---:|---:|---:|---:|
| 1× required | 2.58 → 0.45 s | $19.28 | $15.31–24.32 | 0/5 | **5/5** |
| 1.5× required | 2.73 → 0.55 s | $40.56 | $36.28–46.75 | 0/5 | **0/5** |
| 2× advisory | 2.97 → 0.56 s | $74.62 | $70.07–83.23 | 0/5 | 0/5 |

¹ Mean over five runs with seeds 7–11. TTFT p95 is computed within each run first. Prices and service speeds are assumptions.

At 1× B has at least $0.68/h to spare. At 1.5× even its cheapest run exceeds the budget by $11.28/h. Both designs miss and the command **exits 1**. The 0.5× and 2× stress points do not affect that decision. These samples cannot locate the exact limit between 1× and 1.5×.

Check today’s load alone, then replay the most expensive run at the required 1.5× load.

```sh
drylay review --demo --loads 1
drylay review --demo --loads 1.5 --seed 10 --seeds 1
```

An explicit `--loads` replaces the entire schedule. Add exploratory loads with `--stress`. To check more arrival patterns, run `drylay review --demo --loads 1,1.5 --seed 1 --seeds 20`. B passes 20/20 at 1× and 0/20 at 1.5× in this example.

### Why costs vary across runs

Each run lasts 120 s. At 1× the average arrival rate is two requests per second, rising to six from second 30 to 50. Arrivals follow a Poisson process. A few more requests spilling to the API during the peak can move the total. Drylay multiplies the two-minute cost by 30 to estimate an hourly rate. That assumes the pattern repeats. A real service may see peaks less or more often.

With a $20/h target at 1× the $19.28 mean fits, but only three of five runs pass. Seed 10 reaches $24.32/h and seed 11 reaches $21.57/h. Reproduce the spread with the same seeds and build.

```sh
drylay review --demo --loads 1 --slo "ttft95<=1,perHour<=20,okShare>=99"
```

For CI, choose a window that captures a representative peak. Fix the starting seed, run count and limits. If one burst can flip the decision, check a longer traffic trace.

Latency counts successful interactive requests. Rejecting most requests can make a system look faster and cheaper. Pair latency with an `okShare` target. When success falls at a required load, the report highlights the largest drop on a shared seed. It checks both the overall rate and every client whose ID exists in both diagrams, including clients without a target. To protect an individual client, add a condition such as `source:n3.okShare>=99`. An overall rate can hide losses on a small client. A custom `--slo` replaces all targets. A warning alone never changes the exit code.

## Inspect a live run

Press **Run** and select a node to highlight its incoming and outgoing calls. A shortcut beneath the diagram takes you to a down node, a queue or a node with errors. The summary separates arrivals, successes, failures and work still in flight. The success rate uses finished requests. Zoom in on a small screen for detailed labels. In the overview of a diagram with 32 or more connections, hover over or select a connection to see the flow move. Zoom in to see all active flows.

## What a green result means in a case

In [the API cache example](../cases/agent-api-cache), a dynamic prefix is expected to destroy cache reuse. The case can reproduce that failure correctly. The review asks a different question. Can B keep at least 70% of prompt tokens cached and at least 99% of completed requests successful? It fails the first target.

Bundled A/B cases use editable example targets. A case can supply `reviewSlo` in `case.json`. The GPU → API demo shares its targets with `review --demo`. The fallback for other A/B cases is `okShare>=99`. Choose the limits for your own service before using a plan in CI. Saved plans keep their targets.

## Try your own change

Select a load to make it required. Keep at least one checked. For custom loads, enter a comma-separated list such as `0.5,1,1.5` in the English UI and CLI.

Before editing, choose **A/B under load → Pin board as A**. You can pin at time zero. Change the diagram, reopen **A/B under load** and choose your targets. The pin stays on this page until you unpin it or reload.

If the simulation has already started, choose **Save this run** in the run summary. After editing, **Run for the same duration** replays one interval with its recorded events. **Test under load** opens the saved run’s diagram as A and the current board as B. Both start from zero with their scheduled events. Live counters, warmed caches and manual faults stay with the live run.

If you edited the model during the run, choose **Run for the same duration** before saving. This starts the edited diagram with its scheduled events. Inject manual faults again if needed. Renaming a node or changing the sizing threshold needs no repeat.

A shared comparison or a case can also supply both diagrams. An edited case compares the original A with your current board.

On the starter board the shortcut adds a copy of the first LLM to the existing router. Here is the equivalent experiment.

```sh
drylay init platform -o platform.json
drylay review platform.json --add-replica \
  --loads 1 --stress 0.5,1.5,2 --seed 7 --seeds 3 --duration 120 --warmup 30 \
  --slo "e2e95<=19,okShare>=99.5"
```

At 1×, mean E2E p95 falls from 19.18 to 14.28 s while hourly spend rises from $10 to $15. At 2× the third replica is cheaper because it avoids some external API use. Both variants miss the latency target there. Choose a load row and expand **Runs** to inspect the individual seeds. The bars show each side’s worst observation for the selected target. They can come from different seeds. The numbers below are means. The pass count includes every target, regardless of which one you are plotting.

Choose **Edit plan** and check **2×** under **Required loads**. Run it again. The same three misses at 2× now fail B. **Custom multipliers** lets you enter your own lists. The editor requires at least one checked load.

`--add-replica` builds B after common `--set` overrides. In `agent-v1`, the B entry in `recipe.variants` includes `"derive":"add-replica"`. Keep the flag in `recipe.argv` when replaying it. For one always-on LLM with one direct caller it inserts a router with failover off. The default is round-robin. When the KV cache is enabled and the path uses sessions, shared prefixes or an agent, the router prefers the same replica for related requests. It may spill to another replica under load.

When all LLMs share the same `rr`, `least` or `affinity` routers, B adds a copy of the first LLM to those routers. For a cascade, standby or separate pools, supply a second file. Choose `--set-b` instead of `--add-replica` for a custom change.

`pool:@llm=2` and `capacity --find nodes` copy edges literally. A client connected directly to an LLM will call both models in sequence. Inspect the diagram first with `drylay check platform.json`.

For two files, use `drylay review before.json after.json --slo "ttft95<=1"`. The review rejects an empty numeric override or an out-of-range value. One `--set` changes both inputs, then `--set-b` applies to B. Repeat either flag for more changes. `--event "30:kill:n7"` adds an event to both scenarios after their own events. Both must support it. Use `source:c1.okShare>=99.5%` to check a client by ID or unique name. The browser accepts the same text under **Edit SLO**.

## How a decision works

| Exit | `result.verdict` | What happened |
|---:|---|---|
| 0 | `pass` | All B conditions held at every required point on every seed. |
| 1 | `fail` | At least one measured B result broke a required condition. |
| 2 | No result | Invalid input, unreadable file or a plan over budget. |
| 3 | `missing` | Some required B observations are unavailable and none is a confirmed violation. |

A can fail while B passes. The default required load is 1×, with three seeds starting at 7 and no extra stress points. Each multiplier starts from the input diagrams. It scales every synthetic client’s RPS and each recording’s playback speed. A trace normally runs through its last request plus 30 s. Synthetic traffic defaults to 600 s after 60 s warmup, a daily profile to a compressed day with no warmup. Set `--duration` and `--warmup` to align windows explicitly.

- A condition can use `<`, `<=`, `>` or `>=`. Margins use the metric’s stored unit. Positive is inside the target. Zero fails a strict inequality. Display rounding never decides a result.
- Ratios in JSON are fractions. In a target, `0.995`, `99.5` and `99.5%` all mean 99.5%. For one percent write `1%`. A bare `1` means 100%. TTFT and E2E are seconds, TPOT is milliseconds per token. `perHour` uses USD per hour.
- No arrivals, no completions or an unavailable metric give a missing observation. A lower bound on pool size is decisive only if it proves the inequality or its violation. Success is measured among completions. Work already in flight at the end of warmup can complete inside the window.
- `trafficMatched: false` means inputs, windows or observed arrivals differ. B still has an absolute target, but a difference cannot be attributed solely to the proposed change. If both pools saturate, compare completions and drops before interpreting latency. No point between the tested loads has been measured.
- The runner accepts up to 12 distinct loads across both lists (positive, increasing within each list, at most 64×), 12 targets and 20 seeds. Seed IDs are 1 through 4,294,967,295. The entire plan must fit 12 million 10 ms steps and five million nominal arrivals. This is a preflight estimate. Traffic spikes and fan-out can still make a run expensive.

Use `compare` to describe differences in means, `capacity` to find a pool size or traffic limit, and `review` to decide a specific candidate under explicit loads.

## Take the result into a PR

**Copy Markdown** gives the decision, assumptions and worst observations. **Save plan** writes `review.json` with both scenarios, the run settings and the build ID. Send that file alongside the note. Open it with **Open plan** or use the CLI.

```sh
drylay review --demo --export-plan -o review.json
drylay review --spec review.json --format agent-v1 --report-file review-report.json
```

The first command only exports inputs. The second reruns the plan, so exit 1 is expected here. A `drylay-review` v1 plan carries no trusted result. A different build produces a warning. Use the same build for exact replay. `--json` prints the full report. A report is not a plan.

**More** contains the CLI command and report JSON. **More → Link** or `--link` explicitly embeds both scenarios and settings in the URL fragment. Anyone with the link or file can read the diagrams and embedded traffic. Inspect them before sharing. A review will not pack a local trace file or follow a path inside a received plan. Keep file-backed traces next to their source scenarios and run those scenarios with the CLI. Large plans travel better as files. Browser import accepts up to 32 MiB.

## CI and agents

For a repository with a locked installation of Drylay and a self-contained scenario, have CI supply a trusted base commit in `BASE_SHA`. Keep the limits in the CI configuration so editing the candidate cannot quietly change the question.

```sh
set -eu
work=$(mktemp -d)
git show "${BASE_SHA}:infra/platform.json" > "$work/before.json"
status=0
./node_modules/.bin/drylay review "$work/before.json" infra/platform.json \
  --loads 1 --stress 1.5,2 --seeds 3 --duration 120 --warmup 30 \
  --slo "e2e95<=19,okShare>=99.5" --format agent-v1 \
  --report-file "$work/detail.json" > "$work/decision.json" || status=$?
cat "$work/decision.json"
exit "$status"
```

For file-backed traffic, check out the base revision with its trace files in their original relative locations instead of extracting a single file. Retain reports as CI artifacts according to your project’s data policy. An input error can occur before a detailed report exists.

An agent can discover the contract with `drylay schema --json --topic command.review`. Read `result.verdict`, `basis`, `warnings` and `result.points`. Each point has A/B status and pass counts in A, B order. Its checks follow `result.conditions`. Each names the worst B seed, value, margin, misses, missing samples, its mean, and the reference mean and worst value. A failed result has `error.replay` for isolating the observation. Replace the original load and seed options with those values. The recipe lists input references and SHA-256 digests. It does not contain scenario bytes. Pass arguments as an array. Never execute scenario text as shell code.
