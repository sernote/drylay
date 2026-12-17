# Releasing Drylay

These are the maintainer steps for publishing a version. CI tests every change, deploys the site from `main` and attaches downloads to a published GitHub release. It never publishes to npm or changes repository settings: a maintainer does those steps by hand, in the order below.

## This release

- **Version:** 0.3.1, tag `v0.3.1`. Versions 0.1.0, 0.2.0, 0.2.1, 0.2.2, 0.2.3 and 0.3.0 are on npm and cannot be published again.
- **Release notes:** `docs/releases/v0.3.1.md`, with the Russian translation in `docs/releases/v0.3.1.ru.md`
- **Description:** Runnable platform model: test changes in browser or CLI on the same JSON before prod.
- **Website:** https://drylay.tech/
- **Topics:** `capacity-planning`, `discrete-event-simulation`, `inference`, `llm`, `llmops`, `prefix-caching`, `simulation`
- **Social preview:** `docs/social-preview.png`, a 1200 × 630 PNG under 1 MB. The site serves the same image at https://drylay.tech/og.png.

The description is the `description` of `package.json` and the page's meta description, and it states the headline of both READMEs; step 5 sets it as the repository's About text. The topics are the repository's current topics; `package.json` keywords include them. `npm test` checks that these values match.

## 1. Check the release from a clean checkout

```sh
npm ci --prefix test/qa
npm exec --prefix test/qa -- playwright-core install chromium
npm test
node build.js --check
node cli.js schema | diff -u docs/SCHEMA.md -
DRYLAY_LANG=ru node cli.js schema | diff -u docs/SCHEMA.ru.md -
node test/browser.mjs
node scripts/release-assets.js v0.3.1 "$(mktemp -d)/downloads"
```

The last command refuses any tag other than `v` plus the version in `package.json`. It writes the downloads the GitHub release will get, `drylay.html` and `ser_no-drylay-0.3.1.tgz`, and prints their sizes and SHA-256 digests.

## 2. Merge to main

CI deploys the site with `index.html`, `og.png` and `showreel.mp4`. When the deployment finishes, check that https://drylay.tech/og.png returns the preview image and that a link to https://drylay.tech/ shows the title, description and image in a link preview.

## 3. Tag and publish to npm

The editor can reach the site before npm has the matching CLI. In this interval, install the tarball from step 1 in a clean project before using the copied `npx` command. After publishing, check the registry version and replay the same plan in an empty directory. In 0.3.1, `review --demo --loads 1` exits 0 and `review --demo` exits 1 on the 1.5× budget.

Tag the merged commit and publish from it. The `prepare` step builds the page into the archive.

```sh
git switch --detach <merged commit>
git status --short
git tag -a v0.3.1 -m "Drylay 0.3.1"
npm publish --access public --dry-run
npm publish --access public
git push origin v0.3.1
npm view @ser_no/drylay@0.3.1 version homepage
```

`git status --short` must print nothing. `npm view` should print 0.3.1 and https://drylay.tech/.

## 4. Publish the GitHub release

```sh
gh release create v0.3.1 --verify-tag --title "Drylay 0.3.1" --notes-file docs/releases/v0.3.1.md
```

The `release` workflow run checks the tag with `scripts/release-assets.js` and attaches `drylay.html` and the npm archive. If the tag and the version differ, the run fails and attaches nothing.

## 5. Update the repository page

The website and topics above are already set. Set the About description to the one above:

```sh
gh repo edit sernote/drylay --description "$(node -p "require('./package.json').description")"
```

The issue forms in `.github/ISSUE_TEMPLATE` apply the `bug`, `enhancement` and `case` labels; GitHub applies only labels that exist, so create the new one once:

```sh
gh label create case --repo sernote/drylay --description "A case or a measurement"
```

To upload the social preview, go to **Settings → General → Social preview**, select **Edit → Upload an image**, and choose `docs/social-preview.png`. GitHub has no API for this setting.

## Good first issues

Open these after the release, with the `good first issue` label. Each is small, needs no new dependency and has a check that can fail.

### Translate the GuideLLM and vLLM guides into Russian

- **Scope:** add `docs/GUIDELLM.ru.md` and `docs/VLLM.ru.md` with the same commands and examples. Link each language from the other, as `docs/EDITIONS.md` does, and ship both files: change the `files` entries in `package.json` to `docs/GUIDELLM*.md` and `docs/VLLM*.md`.
- **Acceptance:** every command in the translation is identical to the English guide. `npm test` passes, including the archive contents check in `test/release.js`.

### Add a scenario with guardrails

- **Scope:** no bundled scenario or case uses the `guardrails` node type. Add `scenarios/guardrails.json`: a client, guardrails and an LLM pool behind a router, with assumed parameters, where guardrails block a stated share of requests.
- **Acceptance:** `node cli.js check scenarios/guardrails.json` reports no warnings, and the scenario opens in the editor from **Export or import JSON**. A test in `test/smoke.js` runs it for one seed and checks that the blocked share is within one percentage point of the configured share. `npm test` passes.

### Ship a GuideLLM report in `examples/`

- **Scope:** `docs/GUIDELLM.md` calibrates from `private/benchmarks.json`, which a checkout does not have, so its commands cannot run without a model server. Add a small GuideLLM `benchmarks.json` with three concurrency levels to `examples/`, label it as a sample in the guide, and point the guide's `calibrate` commands at it.
- **Acceptance:** `node cli.js calibrate --obs examples/<file> --json` exits 0 and reports fitted fields from a test. `npm test` passes, including the archive contents check.
