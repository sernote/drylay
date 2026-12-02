# Contributing to Drylay

Run Drylay with Node.js 18 or newer. The simulator and CLI use only built-in modules. Chromium checks use the separate QA kit.

## First checkout

```sh
node build.js --check
npm test
npm ci --prefix test/qa
npm exec --prefix test/qa -- playwright-core install chromium
node test/browser.mjs
```

Open `drylay.html` locally for the editor. Run `node cli.js help` for the CLI. [Architecture](ARCHITECTURE.md) maps these entry points to the modules they share.

## Add a node type

1. Create `nodes/moderation.js`. For a service that queues requests and spends time processing them, reuse the service family. For example, this definition processes up to eight requests concurrently with a nominal duration of 20 ms:

   ```js
   'use strict';
   const service = require('./families/service.js');

   module.exports = {
     id: 'moderation',
     family: service.family,
     label: ['Moderation', 'Модерация'],
     group: ['Controls', 'Контроль'],
     icon: 'M3 4h12v10H3z',
     fields: service.fields(8, 20),
   };
   ```

2. Add `require('./moderation.js')` to the definitions array in [nodes/index.js](nodes/index.js). Array order determines palette and schema order. The editor reads labels, defaults and constraints from the same registry as the CLI. Keep the type ID stable so existing scenarios open.
3. For a decision after service completes, implement `afterService(ctx, node, state, req)`. Return an error code to reject a request or leave the result undefined to continue. [Guardrails](nodes/guardrails.js) shows a custom field and a seeded decision. For a different scheduling model, see the [LLM node](nodes/llm.js). Behavior uses the context for simulated time, timers, calls and random numbers. The engine bills hourly costs unless a family or definition declares `billsOwnHours: true`.
4. Check how the type is used. A terminal node declares `terminal: true`, a tool declares `role: 'tool'`, `actions` lists supported fault controls, and a parameter with `calibration: true` invalidates calibration when edited. For stock catalog additions, update the expected palette order in [the registry tests](test/engine-contract.js). A private edition can keep its definition in its own checkout.
5. Add a scenario and regression case that demonstrate the new behavior. Rebuild and regenerate the English and Russian references before committing:

   ```sh
   node cli.js schema > docs/SCHEMA.md
   DRYLAY_LANG=ru node cli.js schema > docs/SCHEMA.ru.md
   node build.js
   node cli.js schema --json --topic node.moderation
   npm test
   ```

For a browser-facing change, run the Chromium suite and open the edited scenario from a saved draft. Include `edition.js` and `drylay.html` together whenever a released input changes.

## Change a model or add a case

Each case states a question, runs variants and checks a claim that can fail. Use the same seeds for comparable variants. Record actual outputs separately from the claim, so reviewers can see both the measured difference and the reason it matters.

```sh
node cli.js case new cases/my-case --from scenarios/gateway.json
# Edit scenario.json, case.json and README.md in the new directory.
node cli.js case run cases/my-case
node cli.js case record cases/my-case
node cli.js case check
```

A scenario with assumed parameters can illustrate a mechanism. For a calibrated result, include the measurements and how they were taken. For a validated result, also include observations from the comparison window. Document the model, hardware, serving configuration and metric units required to reproduce the evidence. [Model assumptions and evidence rules](docs/MODEL.md)

## Compatibility and performance

CI checks CLI compatibility and portable simulation baselines. For a performance comparison between two revisions in this clone, choose a baseline and a fresh output directory. For example, after a second commit:

```sh
node test/scale.js --base HEAD^ --candidate HEAD --out /tmp/drylay-scale
```

Repeat with `--only reference` for the representative profile. Use `--browser` with the QA kit installed for browser measurements. Inspect raw results, the measured environment, wall times, memory and output hashes together. An intentional baseline change in `test/scale-baseline.json` uses an entry in `approved` with the affected profile, previous and expected result hashes, and the reason for the difference.

## Release and rollback

Each CI run builds the standalone page and npm tarball. The `evidence-<sha>` artifact is retained for 30 days. It includes a package, reproducible inputs, a recipe and the reference scale measurement. After downloading and extracting it, run the verifier on the extracted evidence directory. To make and replay the same bundle locally:

```sh
node scripts/ci-evidence.js make --only reference --out evidence-tmp
node scripts/ci-evidence.js verify evidence-tmp
```

The Pages workflow publishes the verified HTML from an eligible `main` build and the video from the same Git revision. After deployment, it checks the served page hash and replays the reference scenario at the public address. Successful verification creates a GitHub Deployment in the `drylay-release` environment. Each record identifies the commit, page SHA-256 and workflow run.

To restore a verified release, open **Actions → ci → Run workflow**, select `main`, then enter `rollback_sha`, `rollback_sha256` and `rollback_run_id` from its release record. The workflow retrieves the original bytes from the stored artifact or matching committed HTML and checks the restored site. If its record or bytes can no longer be verified, choose another verified release or ship a fix through `main`.
