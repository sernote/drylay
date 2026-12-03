# Self-hosting and private editions

[Русский](EDITIONS.ru.md)

Build a standalone editor from a checkout with Node.js 18 or later. Open the resulting `drylay.html` directly from disk, or copy it to `index.html` in any folder on a static host.

```sh
node build.js
```

## Private installations

A team that adds node types or distributes its own editor can give its build an edition ID. Set a share address if colleagues should be able to open links from an offline copy of the page.

```sh
node build.js --edition acme --share-base https://tools.example/drylay/
```

- **Shared scenarios.** Over HTTP(S), the editor creates links to its current origin and folder. From disk, the official edition links to `https://drylay.tech/` and private editions use their configured share address. Omit `--share-base` when building to have the offline private editor offer a JSON export instead. <!-- rename: keep -->
- **Drafts.** The official edition stores its draft under `drylay.v1`. A private installation keys its draft by edition ID and page folder (or file path for a local file). On a host, `/one`, `/one/` and `/one/index.html` share a draft. If browser storage is unavailable, you can still edit and export a scenario. <!-- rename: keep -->
- **Network access.** A private editor uses system fonts and only makes same-origin requests. The official page may load a web font over HTTP(S).
- **Fork names.** Run `node scripts/rename.js <name>` to rename the fork, page and skill folder. It rebuilds as a private edition. Supply its share address explicitly on a subsequent build.

## Matching the CLI to the page

The page and CLI read the same edition ID and build ID from the generated `edition.js`. The build ID is a SHA-256 over the packaged source inputs, build step, page sources, skills and edition settings. Rebuilding the same inputs produces the same page bytes.

After a build, run `npm pack` in the checkout. Install the resulting tarball in the project where the agent will run, then use `npx --no-install drylay schema --json` to inspect the matching CLI. The npm archive also includes the standalone page. See the [contribution guide](../CONTRIBUTING.md) for build and test commands.
