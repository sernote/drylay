'use strict';
// The command a reader types to run this CLI again, for the help and every hint that shows a command line.
//   - A command npm linked under its own name (node_modules/.bin/drylay, a global install, a fork's renamed command)
//     is that name.
//   - A script inside node_modules run by its path, as the Windows shims of npm do, is the command of its package.
//   - A checkout is node and the script path: the shorter of the path relative to the working directory and the
//     absolute one, both on real paths. From the root of a checkout this is node cli.js.
// The CLI texts name the command as node cli.js; msg in cli/message.js puts this name in its place.
// A document the CLI writes, such as the README of case new or the schema reference, outlives this working directory:
// it names the installed command, or node cli.js as from the root of a checkout (documentName).
//   invocation({argv1, mainFile, cwd, script, bin}) → string; every field defaults to this process and package
const fs = require('fs'), path = require('path');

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
  const real = (p) => { try { return fs.realpathSync(p); } catch (e) { return p; } };
  const file = path.join(real(path.dirname(ran)), path.basename(ran)), rel = path.relative(real(cwd), file);
  return 'node ' + quoted(rel && !path.isAbsolute(rel) && rel.length <= file.length ? rel : file);
}

let cached = null;
const program = () => (cached == null ? (cached = invocation()) : cached);
const documentName = () => (program().startsWith('node ') ? CHECKOUT : program());

module.exports = { invocation, program, documentName, CHECKOUT };
