# Roadmap

Drylay helps operators test a proposed platform change against traffic before changing production. These directions depend on evidence from real uses of the simulator. [Русская версия](ROADMAP.ru.md)

## Directions

| Direction | Why | When it becomes useful |
| --- | --- | --- |
| Fault drills that vary timing and severity and produce an impact matrix. Any parameter can also change at a set moment, beyond today's “down” and “three times slower”. | Check a platform against typical problems with one command. | Several scenarios repeatedly exercise the same failure combinations. |
| [Review](REVIEW.md) now checks two files in CI. A Git revision shortcut could load the base and its related traces. | Use a repository’s baseline without writing a separate checkout step. | Teams use the two-file flow repeatedly and need trace-aware checkout. |
| Configuration import and scheduled comparison with observed traffic. | Keep the model in step with the platform. | Drift between the model and production has led to a wrong conclusion. |
| A mapping from simulated parameters to serving configuration. | Apply a model change to a real deployment without guessing. | Operators need to apply a model change to a real deployment, together with the CI check. |
| An extension interface for externally distributed nodes. Today a node type is a module in `nodes/` and a line in `nodes/index.js`, with no change to the engine, editor or CLI. | Other people's nodes do not break other people's cases. | Repeated contributions expose a stable interface beyond today's build-time catalog, such as a third external pull request with a new node type. |

## What we keep in mind

- **The model goes stale.** The platform changes while the scenario is edited by hand. For now the only safeguard is keeping the scenario in Git next to the infrastructure code, so a review shows whether it was touched.
- **Noise in diffs.** Git includes the layout. The review report ignores cosmetic moves and shows changes in the order of calls, which can affect routing.
- **Baselines with a 10% tolerance.** Cases do not notice small model drift within the tolerance.

## What we will not build

A backend, accounts, runtime dependencies, general system design, AI-generated diagrams, or evaluation of model answer quality.

The portable, offline editor and deterministic CLI remain the baseline for new features. See the [architecture](../ARCHITECTURE.md) for the current implementation and the [model notes](MODEL.md) for its limits.
