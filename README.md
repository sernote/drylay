[**Open the live simulator →**](https://notevskii.tech/drylay/) · [npm](https://www.npmjs.com/package/@ser_no/drylay) · [Читать по-русски](README.ru.md)

# drylay

drylay simulates traffic through an LLM platform. Change the routing policy or the number of nodes, replay the same requests and compare latency, queue lengths, utilization and cost. You can draw the scenario in a browser and run the same JSON file from the command line.

Compare time to first token with and without a timestamp in the prompt (Node.js 18+).

```sh
npx @ser_no/drylay case run timestamp-in-prompt
```

[![drylay reroutes traffic after a node goes offline, then compares first-token latency with and without a shared prompt prefix](docs/showreel.avif)](https://notevskii.tech/drylay/showreel.mp4)

[Watch the original video with sound (720p60, 30 seconds)](https://notevskii.tech/drylay/showreel.mp4)

## Try a node failure

With traffic running, take one of the three LLM nodes offline and watch where the router sends the next requests. The remaining nodes show how many slots are busy and how many requests are waiting.

The **Scenario** menu also has a RAG pipeline, an agent that calls tools, a daily traffic profile and a blank canvas. Choose **Share scenario** to give someone an editable copy. The URL fragment holds the diagram, parameters and scheduled events. Use JSON export for large scenarios or to keep changes in Git. If the scenario references a local trace by filename, send the trace alongside it for CLI replay. The browser opens and exports such a scenario but cannot read the file, so Run and fast-forward name the trace and stop: replay it with the CLI, or embed the requests as a `trace` array. A scenario with a node type this build does not include is refused instead of loaded without that node. The editor keeps the open diagram and the saved draft, and offers the refused JSON for copying. Commands that run or rewrite the scenario exit with code 2, and `check` names the node and its type.

For offline use, [download the standalone HTML file](https://github.com/sernote/drylay/raw/refs/heads/main/drylay.html).

## A timestamp in the prompt

Three rented nodes handle the same traffic in two runs. In the first, requests share a stable prompt prefix. In the second, each prompt starts with a fresh timestamp.

| Simulated metric | Stable prefix | Timestamp first |
| --- | ---: | ---: |
| Successful requests | 99.99% | 99.99% |
| Hourly cost | $15.00 | $15.00 |
| Prompt tokens served from cache | 69.9% | <0.01% |
| Time to first token, p95 | 0.22 s | 2.00 s |
| Nodes estimated for a 75% peak utilization target | 3 | 3–4 |

The bill stays at $15 an hour because both runs rent the same three nodes. The timestamp breaks prefix reuse, so the nodes repeat the prefill work and p95 time to first token rises ninefold. Four of the five seeds put peak utilization above 75% with the timestamp, enough to call for a fourth node.

## Compare routing, traffic and pool size

```sh
npx @ser_no/drylay init gateway -o platform.json
npx @ser_no/drylay compare platform.json --set-b "@router.strategy=rr"
npx @ser_no/drylay run platform.json --set "traffic=2"
npx @ser_no/drylay run platform.json --event "120:kill:LLM-2"
npx @ser_no/drylay capacity platform.json --find nodes --pool "@llm" --traffic 2 --slo "ttft95<=1.5,okShare>=99.5"
npx @ser_no/drylay capacity platform.json --slo "tpot95<=25"
npx @ser_no/drylay sweep platform.json --vary "traffic=1:2:0.5" --vary "pool:@llm=3,4,5" --csv
```

The first capacity command finds the smallest pool that can serve twice the traffic with at least 99.5% success and p95 TTFT at or below 1.5 seconds. The second finds how much traffic the pool can serve before p95 time per output token exceeds 25 ms. Comparisons use the same five random seeds for both variants. Capacity checks require each of three seeds to pass. Set `--seeds` to change the count.

Run `npx @ser_no/drylay help` for the full command list. Most reports accept `--json`.

## Agents

An agent starts with `node cli.js schema --json`: a short catalog with the build ID, every operation, its output formats, the files it may write and the topic names. It then asks for one topic at a time, for example `--topic command.capacity` for flags, defaults, units and SLO conditions, `--topic node.llm` for node parameters or `--topic metric.ttft95` for units. An unknown topic exits with code 2, `error.code` `unknown_topic` and the closest topics. Calculations write nothing. `case record` and `case new` always write files; `--apply`, `--mark` and `-o` write only when given.

Run `npm pack` in the checkout to build a tarball with both the current CLI and its [agent skill](.claude/skills/drylay/SKILL.md). In the project where the agent will run:

```sh
npm install /path/to/ser_no-drylay-0.1.0.tgz # the archive made by npm pack in a checkout
mkdir -p .claude/skills/drylay                # Claude Code
cp node_modules/@ser_no/drylay/.claude/skills/drylay/SKILL.md .claude/skills/drylay/
mkdir -p .agents/skills/drylay                # Codex
cp node_modules/@ser_no/drylay/.claude/skills/drylay/SKILL.md .agents/skills/drylay/
npx --no-install drylay schema --json
```

From the repository root, run the CLI directly with `node cli.js`. From a project with the tarball installed, use `npx --no-install drylay` to run the matching version.

## Where the numbers come from

Templates use **assumed** node speeds and traffic. To estimate latency or cost for your own platform, measure a node first, then check the simulation against a traffic window from production.

1. **Calibrate** prefill speed, decode speed and batch slowdown from node measurements.
2. **Backtest** the calibrated scenario against observed metrics. To mark it **validated**, every metric you compare must be within 15% of the observation. If you supply replica load by time window, every window must pass too.

```sh
npx @ser_no/drylay calibrate --obs private/node.json --apply private/platform.json
npx @ser_no/drylay backtest private/platform.json --obs private/window.json --mark
```

Examples cover [node measurements](examples/observed-node.json), [observed metrics](examples/observed-window.json), [per-replica windows](examples/observed-replicas.json) and a [request trace](examples/trace.jsonl). The [scenario schema](docs/SCHEMA.md) lists node types, parameters, trace fields and metric units. The [model notes](docs/MODEL.md) describe the assumptions.

## Built-in cases

Each case runs two variants and checks its prediction against the simulation results. The linked case write-ups are in Russian.

| Case | Result in the bundled scenario |
| --- | --- |
| [Timestamp in the prompt](cases/timestamp-in-prompt) | A fresh timestamp at the start of each prompt raises p95 TTFT from 0.22 to 2.00 s. |
| [Session affinity](cases/agent-session-affinity) | Sending an agent back to the same node cuts p95 TTFT by 9.8%. Two nodes meet the utilization target. Round-robin needs three. |
| [Tight agent cache](cases/agent-tight-cache) | Cutting the prefix cache from 400,000 to 20,000 tokens per node drops the cached share from 87% to 47%. |
| [Classifier before the pool](cases/classifier-frees-capacity) | With the classifier set to handle 30% of requests, the three nodes still cost $15/hour. The classifier adds $1.44/hour. |
| [Percentile sampling](cases/percentiles-keep-outcomes) | Slowing the chat node changes when chat responses finish. Sampling their latency leaves cache hits on the independent FAQ stream unchanged. |
| [Prefix cache across replicas](cases/replica-prefix-cache) | One cold replica serves 160 of 300 input tokens from cache. Round-robin across two cold replicas serves 80. |
| [Streaming speed limit](cases/stream-speed-limit) | Going from half to full traffic takes p95 time per output token from 22.6 to 26.6 ms, past the 25 ms target. |

## Self-hosting and private editions

`node build.js` builds the official edition: `drylay.html` and `edition.js`, which holds the edition ID, the build ID and the address used for links from a page opened from disk. The page works as `index.html` under any folder of a static host and straight from disk. A company that adds its own node types builds a private edition from its own copy of the sources:

```sh
node build.js                                                        # official edition
node build.js --edition acme --share-base https://tools.example/drylay/  # private edition with a link address
node build.js --edition acme                                         # private edition without one
```

- **Links.** A page served over HTTP(S) links to its own origin and folder, for example `https://tools.example/one/#s=1g.…`. Opened from disk, the official page links to `https://notevskii.tech/drylay/`, and a private page links to its `--share-base`. A private page without that address offers the JSON export instead: send the file to a colleague with the same edition. <!-- rename: keep -->
- **Drafts.** The official edition keeps its draft under `drylay.v1`. A private edition keeps one draft per installation, keyed by its ID and the page folder (or the file when opened from disk). A mount without the trailing slash, such as `/one` behind a reverse proxy, is the same installation as `/one/` and `/one/index.html`. Two installations under one origin never open each other's draft. If the browser refuses storage, editing and export keep working. <!-- rename: keep -->
- **Fonts and network.** A private page uses the system fonts and sends no request outside its own origin. The official page served over HTTP(S) may load its web font.
- **Build ID.** The build ID is a SHA-256 of every released input: the CLI and engine sources, cases, scenarios, docs and other shipped files, the build step, the page sources, the skills and the edition configuration. The npm archive and the page of one build carry the same `edition.js`. Building the same sources in another folder, time zone or locale gives the same bytes.
- **Renaming.** `node scripts/rename.js <name>` renames the fork, the page and the skill folder and rebuilds them. The fork becomes its own edition with no link address until you build it with `--share-base`.

To serve a build, copy the page as `index.html` into any folder of a static host and keep its hash. Then check the address. `release-check.js` compares the bytes the address serves with that hash. The browser suite runs the reference scenario in Chromium and compares the numbers with the CLI of the same checkout. The suite needs the separate browser kit:

```sh
mkdir -p site && cp drylay.html site/index.html && sha256sum site/index.html
node scripts/release-check.js --url https://tools.example/drylay/ --sha256 <hash>
npm ci --prefix test/qa && npm exec --prefix test/qa -- playwright-core install chromium
node test/browser.mjs --suite release --url https://tools.example/drylay/
```

For the CLI, `npm pack` makes the archive and prints its file name. Install that file in a clean folder: it works offline. The downloaded HTML file works straight from disk.

**Official page releases.** Only `ci.yml` on `main` publishes the official page. After deployment, the same call of `pages.yml` reads the address GitHub Pages reports, compares the SHA-256 of the served file and runs the reference scenario there in Chromium. Only then does it write a release record: a GitHub Deployment in the `drylay-release` environment with the commit, the hash and the run ID. A rollback publishes one of these records again. The owner runs `ci.yml` on `main` by hand with the record's commit, hash and run ID. The run takes the same publish lock and does the same check. The bytes come from the kept artifact or from the recorded commit, never from a rebuild. The runbook is in the [release runbook](CONTRIBUTING.md#release-and-rollback).

## Development

```sh
npm test                 # CLI, editions, replica windows, model and case regressions
npm run build            # rebuild drylay.html and edition.js from the engine and ui/
node build.js --check    # fail if drylay.html or edition.js is out of date; writes nothing
node test/browser.mjs    # browser checks in Chromium; needs the QA kit: npm ci --prefix test/qa

```

Any change to a released input changes the build ID, even a change only to the CLI. Rebuild and commit `drylay.html` and `edition.js` together.

See [Architecture](ARCHITECTURE.md) for the flow from scenario input to simulation output. The [contribution guide](CONTRIBUTING.md) explains how to add a node, verify a model change and release a new page.

Released under the [MIT License](LICENSE).
