'use strict';
// The command a reader types to run this CLI again, for the help and every hint that shows a command line.
//   - A command npm linked under its own name (node_modules/.bin/drylay, a global install, a fork's renamed command)
//     is that name.
//   - A script inside node_modules run by its path, as the Windows shims of npm do, is the command of its package.
//   - A checkout is node and the script path: relative to the working directory when the script is below it, otherwise
//     absolute. From the root of a checkout this is node cli.js, as the generated references say.
// The CLI texts name the command as node cli.js; msg in cli/message.js puts this name in its place.
//   invocation({argv1, mainFile, cwd, script, bin}) → string; every field defaults to this process and package
const path = require('path');

const SCRIPT = path.join(__dirname, '..', 'cli.js');
const CHECKOUT = 'node cli.js';

// The command name the package installs: the first bin entry, or the package name without its owner scope.
function packageCommand() {
  const pkg = require('../package.json');
  if (pkg.bin && typeof pkg.bin === 'object') { const [name] = Object.keys(pkg.bin); if (name) return name; }
  return String(pkg.name).replace(/^@[^/]+\//, '');
}

const quoted = (p) => (/^[\w@%+=:,./\\-]+$/.test(p) ? p : JSON.stringify(p));

function invocation(o = {}) {
  const { argv1 = process.argv[1], mainFile = require.main && require.main.filename, cwd = process.cwd(), script = SCRIPT } = o;
  // Only the process that started with this script was named by its command line; a library caller was not.
  const ran = argv1 && mainFile && path.resolve(mainFile) === path.resolve(script) ? path.resolve(argv1) : path.resolve(script);
  if (path.basename(ran) !== path.basename(script)) return path.basename(ran);
  if (ran.split(path.sep).includes('node_modules')) return o.bin || packageCommand();
  const rel = path.relative(cwd, ran);
  return 'node ' + quoted(rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : ran);
}

let cached = null;
const program = () => (cached == null ? (cached = invocation()) : cached);

module.exports = { invocation, program, CHECKOUT };
