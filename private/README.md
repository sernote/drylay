# Local scenarios and measurements

Use this directory for traffic recordings, monitoring windows and scenarios calibrated against your own platform. Git ignores everything here except this README.

```sh
node cli.js calibrate --obs private/node.json --apply private/platform.json
node cli.js backtest private/platform.json --obs private/window.json --mark
node cli.js compare private/platform.json --set-b "traffic=2"
```

Check `git status --ignored` before sharing a change. Fitted parameters and graph topology can also disclose details about an installation.
