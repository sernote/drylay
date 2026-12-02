'use strict';
// A private edition as its author makes it: one definition file and one line in the node list per type, nothing else.
// Used by test/engine-contract.js, test/edition.js and the browser suites "service" and "edition"; the copy lives in a
// temporary folder.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const DEFINITION = `'use strict';
// An ordinary local service that refuses a prompt longer than its limit once the work is done.
const service = require('./families/service.js');

module.exports = {
  id: 'promptlimit',
  family: service.family,
  label: ['Prompt limit', 'Лимит промпта'],
  group: ['Controls', 'Контроль'],
  icon: 'M3 4h12M3 9h12M3 14h6',
  fields: service.fields(32, 0, [
    { k: 'maxPrompt', label: ['Longest prompt, tokens', 'Самый длинный промпт, токенов'], def: 8000, min: 1 },
  ]),
  afterService: (ctx, node, state, req) => (req.prompt > node.p.maxPrompt ? 'prompt_limit' : undefined),
};
`;
// A private tool an agent calls. It answers itself, so it calls no other node; its processing time is fitted to
// measurements, so editing it drops calibrated evidence; besides going down it declares only a cache flush.
const INDEX = `'use strict';
// A private knowledge index an agent calls as a tool. It answers itself; its lookup time comes from measurements.
const service = require('./families/service.js');

module.exports = {
  id: 'kbindex',
  family: service.family,
  terminal: true,
  role: 'tool',
  actions: ['flush'],
  label: ['Knowledge index', 'Индекс знаний'],
  group: ['Controls', 'Контроль'],
  icon: 'M4 3h10v12H4zM7 7h4M7 10h4',
  fields: service.fields(4, 40).map((f) => (f.k === 'ms' ? { ...f, calibration: true } : f)),
};
`;
// A private client as a contributor makes it: the stock source under another id and label, so it is of the source family.
const RECORDED_CLIENT = `'use strict';
const source = require('./source.js');
module.exports = { ...source, id: 'recorded-client', label: ['Recorded client', 'Записанный клиент'] };
`;
// The same client written as one object spread of the stock source: the page must link that import as Node does.
const SPREAD_CLIENT = `'use strict';
module.exports = { ...require('./source.js'), id: 'feed-client', label: ['Feed client', 'Клиент потока'] };
`;
// A private model as a contributor makes it: the stock LLM node under another id and label, so it is of the llm family.
const PRIVATE_LLM = `'use strict';
module.exports = { ...require('./llm.js'), id: 'private-llm', label: ['Private LLM', 'Своя LLM'] };
`;
const LIST = /(\nconst definitions = \[\n[\s\S]*?\n)(\];\n)/;

// Copies the source inputs of the checkout, adds each definition (id → source of nodes/<id>.js) and its line in that
// order, and builds drylay.html and edition.js there. args go to build.js, e.g.
// ['--edition', 'acme', '--share-base', 'https://tools.example/drylay/'].
function privateEdition({ files = { promptlimit: DEFINITION }, args = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-private-'));
  const skip = new Set(['.git', 'node_modules', 'private']);
  fs.cpSync(repo, dir, { recursive: true, filter: (src) => !skip.has(path.basename(src)) });
  const index = path.join(dir, 'nodes/index.js'), text = fs.readFileSync(index, 'utf8');
  if (!LIST.test(text)) throw new Error('nodes/index.js has no "const definitions = [" list to extend');
  for (const [id, source] of Object.entries(files)) fs.writeFileSync(path.join(dir, `nodes/${id}.js`), source);
  const lines = Object.keys(files).map((id) => `  require('./${id}.js'),\n`).join('');
  fs.writeFileSync(index, text.replace(LIST, (all, head, end) => head + lines + end));
  const built = spawnSync(process.execPath, ['build.js', ...args], { cwd: dir, encoding: 'utf8' });
  if (built.status !== 0) throw new Error('build of the private edition failed: ' + built.stderr);
  return { dir, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

module.exports = { privateEdition, DEFINITION, INDEX, RECORDED_CLIENT, SPREAD_CLIENT, PRIVATE_LLM };
