'use strict';
// The bundled cases still reproduce their recorded results: node cli.js case check, as a suite of npm test.
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), 'case', 'check'], { stdio: 'inherit' });
process.exitCode = r.status ?? 1;
