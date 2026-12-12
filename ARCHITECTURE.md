# Drylay architecture

Drylay runs the same discrete-time simulation in a browser and in Node.js. The editor, CLI and automation clients exchange a [scenario JSON document](docs/SCHEMA.md). A local simulation needs no account, network connection or backend service.

## From a scenario to a result

1. [Scenario tools](scenario/document.js) validate the graph against the installed node catalog and turn saved JSON into an editable document. Node IDs identify individual nodes in a graph. A node's type ID identifies its definition in the catalog. The family identifies its simulation behavior.
2. The [simulator](core/sim.js) creates a fresh state for each node and owns simulated time, the event queue, random streams and report counters. The [node catalog](nodes/index.js) supplies the definitions. A definition provides field defaults and behavior hooks such as request handling, scheduling and fault recovery.
3. Each simulation step advances time and processes work. Reports feed the [metric catalog](metrics/catalog.js), [experiment runners](experiments/) and [calibration and backtest tools](evidence/). Given the same scenario, settings, seed and build, the simulated result can be replayed.

## A/B under load

[The review runner](experiments/review.js) validates a complete schedule before it starts. Each side starts from a fresh graph at each load. The runner yields between simulation chunks for the [browser controller](ui/review.js) and runs synchronously for the [CLI adapter](cli/review.js). Both use the same [portable plan](review/portable.js) and [Markdown report](review/report.js). Plans carry inputs, including embedded trace rows. Results are recomputed locally. [Decision rules and replay](docs/REVIEW.md).

## Entry points

| Reader or caller | Entry point | Where changes belong |
| --- | --- | --- |
| Browser editor | [ui/ui.js](ui/ui.js) | The session owns the running graph and its simulator. The graph view, inspector and results render that state. Storage and sharing handle browser addresses, drafts and export. |
| CLI and automation | [cli.js](cli.js) | The CLI reads files, parses flags, selects an experiment and formats its output. The operation catalog exposes flags, units and file writes to clients via `schema --json`. |
| Node.js caller | [sim.js](sim.js) and [types.js](types.js) | These modules expose the simulator, scenario helpers and stock catalog. Node behavior belongs in its definition or family. |
| Standalone distribution | [build.js](build.js) | The build bundles the browser entry point and its local dependencies into `drylay.html` and writes the edition identity in `edition.js`. The npm package includes both outputs. GitHub Pages serves the editor, and tagged releases distribute the offline HTML file. |

## Extending a build

For a new node in an existing family, add a definition and register it in catalog order. The editor, CLI schema and simulator read that entry. A private edition can include extra definitions and set its own share URL. The [contribution guide](CONTRIBUTING.md#add-a-node-type) gives a complete example.

Changes to the meaning or units of a metric affect simulations, case assertions, automation and saved results. Keep those changes visible in the [model notes](docs/MODEL.md), update the relevant [case](cases/) and regenerate the [scenario reference](docs/SCHEMA.md) when its public fields change.
