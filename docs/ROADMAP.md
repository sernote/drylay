# Roadmap

Drylay helps operators test a proposed platform change against traffic before changing production. These directions depend on evidence from real uses of the simulator. [Русская версия](ROADMAP.ru.md)

| Direction | When it becomes useful |
| --- | --- |
| Fault drills that vary timing and severity and produce an impact matrix | Several scenarios repeatedly exercise the same failure combinations. |
| A CI command that checks scenario changes against a base revision | A team maintains its platform scenario alongside its infrastructure configuration. |
| Configuration import and scheduled comparison with observed traffic | Drift between the model and production has led to a wrong conclusion. |
| A mapping from simulated parameters to serving configuration | Operators need to apply a model change to a real deployment. |
| An extension interface for externally distributed nodes | Repeated contributions expose a stable interface beyond today's build-time catalog. |
| A validated case using open measurements | Node calibration and observations from the same window can be published together. |

The portable, offline editor and deterministic CLI remain the baseline for new features. See the [architecture](../ARCHITECTURE.md) for the current implementation and the [model notes](MODEL.md) for its limits.
