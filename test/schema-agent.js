'use strict';
// Discovery for an agent in a clean installation. The real npm archive is installed into an empty directory and asked
// from another one: schema --json answers briefly with the build and the operations, one topic answers in detail from
// the same command, node and metric catalogs the CLI validates with. The archive carries the one agent skill, a private
// node of a private edition appears among the topics, and a renamed fork ships its skill under the new name.
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { privateEdition } = require('./private-node.js');

const repo = path.join(__dirname, '..');
const SKILL = '.claude/skills/drylay/SKILL.md';
const SKIP = new Set(['.git', 'node_modules', 'private']);
const temps = [];
const temp = (prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(dir); return dir; };
after(() => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true }); });

// The npm name of the official package and the command it installs. The owner scope is part of the npm name only.
const NPM_NAME = '@ser_no/drylay', BIN = 'drylay';
// npm pack of a source tree, installed as a copy into an empty directory: {pkg, bin, tarball, files}. The package lands
// under its npm name, its command under the bin name of the manifest.
function install(src) {
  const manifest = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
  const [name] = Object.keys(manifest.bin);
  const out = temp('drylay-agent-');
  const [{ filename, files }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', out], { cwd: src, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const tarball = path.join(out, path.basename(filename)), into = path.join(out, 'project');
  fs.mkdirSync(into);
  fs.writeFileSync(path.join(into, 'package.json'), '{"private":true}\n');
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd: into, stdio: 'ignore' });
  const pkg = path.join(into, 'node_modules', ...manifest.name.split('/'));
  assert.equal(fs.lstatSync(pkg).isSymbolicLink(), false, 'the archive is installed as a copy');
  return { pkg, bin: path.join(into, 'node_modules', '.bin', name), tarball, files: files.map((f) => f.path) };
}
// The CLI of an installation, asked from an empty directory outside every source tree.
let elsewhere;
const ask = (bin, args, lang = 'en') => spawnSync(bin, args, { cwd: elsewhere, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
const json = (r) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };

let official;
before(() => {
  elsewhere = temp('drylay-cwd-');
  official = install(repo);
  assert.equal(official.pkg, path.join(path.dirname(official.bin), '..', ...NPM_NAME.split('/')), 'the official archive installs under its scoped name');
  assert.equal(path.basename(official.bin), BIN, 'and its command keeps the name drylay');
});
const schema = (...args) => ask(official.bin, ['schema', '--json', ...args]);
const topic = (name, lang) => json(ask(official.bin, ['schema', '--json', '--topic', name], lang));

test('schema --json answers briefly with the contract version, the build and every operation', () => {
  const r = schema(), top = JSON.parse(r.stdout);
  assert.equal(r.status, 0, r.stderr);
  const edition = require(path.join(official.pkg, 'edition.js'));
  assert.equal(top.v, 1);
  assert.equal(top.editionId, edition.editionId);
  assert.equal(top.buildId, edition.buildId);
  assert.match(top.buildId, /^[0-9a-f]{64}$/);
  const ids = top.operations.map((o) => o.id);
  assert.deepEqual(ids, ['run', 'compare', 'sweep', 'capacity', 'calibrate', 'backtest', 'schema', 'init', 'check', 'help', 'case.run', 'case.record', 'case.check', 'case.new']);
  const capacity = top.operations.find((o) => o.id === 'capacity');
  assert.equal(capacity.topic, 'command.capacity');
  assert.equal(typeof capacity.summary, 'string');
  assert.deepEqual(capacity.formats, ['markdown', 'json', 'agent-v1']);
  assert.deepEqual([capacity.writes, capacity.writeFlags], ['on-flag', ['-o', '--report-file']]);
  assert.deepEqual(top.topics.node, ['source', 'gateway', 'router', 'classifier', 'agent', 'service', 'llm', 'api', 'embedder', 'reranker', 'vectordb', 'cache', 'guardrails', 'tools']);
  assert.deepEqual(top.topics.metric.slice(0, 4), ['arr', 'okShare', 'ttft50', 'ttft95']);
  assert.equal(top.topics.command.length, ids.length);
  // Brief: no parameter or flag lists on the first answer, details come by topic.
  assert.equal(/"fields"|"flags"/.test(r.stdout), false);
  assert.ok(Buffer.byteLength(r.stdout) < 6000, `the first answer stays brief: ${Buffer.byteLength(r.stdout)} bytes`);
});

test('command.capacity describes its inputs, defaults, units, conditions, formats and writes', () => {
  const c = topic('command.capacity');
  assert.equal(c.topic, 'command.capacity');
  assert.deepEqual(c.args, [{ name: 'scenario', required: true }]);
  const flag = (name) => c.flags.find((f) => f.flag === name);
  assert.equal(flag('--slo').required, true);
  assert.deepEqual([flag('--find').default, flag('--find').values], ['traffic', ['traffic', 'nodes']]);
  assert.equal(flag('--pool').default, '@llm');
  assert.equal(flag('--traffic').default, 1);
  assert.deepEqual([flag('--seed').default, flag('--seeds').default], [7, 3], 'capacity runs three seeds unless told');
  assert.deepEqual([flag('--duration').default, flag('--duration').unit], [600, 's']);
  assert.equal(flag('--set').repeatable, true);
  assert.deepEqual(c.flags.map((f) => f.flag), ['--duration', '--warmup', '--seed', '--seeds', '--set', '--event', '--slo', '--find', '--pool', '--traffic', '--json', '-o']);
  assert.deepEqual(c.conditions.operators, ['<=', '>=', '<', '>']);
  assert.ok(c.conditions.metrics.includes('ttft95') && c.conditions.metrics.includes('okShare'));
  assert.deepEqual(c.formats, [{ id: 'markdown', default: true }, { id: 'json', flag: '--json' }, { id: 'agent-v1', flag: '--format agent-v1' }]);
  assert.deepEqual(c.writes.map((w) => w.flag), ['-o', '--report-file']);
  // The run defaults of other commands keep five seeds.
  assert.equal(topic('command.run').flags.find((f) => f.flag === '--seeds').default, 5);
});

test('writes are discoverable: case record and case new always write, --apply, --mark and -o only on request', () => {
  const ops = Object.fromEntries(JSON.parse(schema().stdout).operations.map((o) => [o.id, o]));
  assert.deepEqual([ops['case.record'].writes, ops['case.new'].writes], ['always', 'always']);
  assert.deepEqual(ops.calibrate.writeFlags, ['--apply', '-o']);
  assert.deepEqual(ops.backtest.writeFlags, ['--mark', '-o']);
  for (const id of ['sweep', 'schema']) assert.deepEqual([ops[id].writes, ops[id].writeFlags], ['on-flag', ['-o']], id);
  // The commands that answer with --format agent-v1 also write the report it names with --report-file.
  for (const id of ['run', 'compare', 'check', 'case.run', 'capacity']) assert.deepEqual([ops[id].writes, ops[id].writeFlags], ['on-flag', ['-o', '--report-file']], id);
  assert.ok(topic('command.case.record').writes.some((w) => w.always === true));
  assert.ok(topic('command.backtest').writes.some((w) => w.flag === '--mark'));
});

test('node.llm comes from the node registry: the parameters, defaults and limits of the scenario format', () => {
  const T = require(path.join(official.pkg, 'types.js'));
  const llm = topic('node.llm');
  assert.equal(llm.type, 'llm');
  assert.equal(llm.label, T.TYPES.llm.label);
  const maxSeqs = llm.fields.find((f) => f.key === 'maxSeqs');
  assert.deepEqual(maxSeqs, { key: 'maxSeqs', label: 'Concurrent requests', default: 32, min: 1, max: 1024 });
  assert.deepEqual(llm.fields.map((f) => f.key), T.TYPES.llm.fields.map((f) => f.k));
  assert.deepEqual(llm.fields.find((f) => f.key === 'billing').options.map((o) => o.value), ['hour', 'own']);
  assert.equal(llm.fields.find((f) => f.key === 'warmup').label, 'Model load time, s', 'the unit of a parameter is in its label');
  assert.equal(topic('node.router').fields.find((f) => f.key === 'spill').type, 'boolean');
  assert.match(llm.set, /@llm\.maxSeqs=32/);
  // Labels follow the language of the output.
  assert.equal(topic('node.llm', 'ru').fields.find((f) => f.key === 'maxSeqs').label, 'Одновременных запросов');
});

test('metric topics come from the metric catalog with stored and shown units', () => {
  const ttft = topic('metric.ttft95');
  assert.deepEqual([ttft.key, ttft.unit, ttft.displayUnit, ttft.displayScale, ttft.better, ttft.slo, ttft.nullable], ['ttft95', 's', 's', 1, 'low', true, true]);
  assert.equal(ttft.label, 'TTFT p95, s');
  const ok = topic('metric.okShare');
  assert.deepEqual([ok.unit, ok.displayUnit, ok.displayScale], ['share', '%', 100]);
  assert.equal(topic('metric.tpot95').unit, 'ms/token');
  assert.match(topic('metric.tpot95').note, /vllm:request_time_per_output_token_seconds/);
  const { METRICS } = require(path.join(official.pkg, 'metrics/catalog.js'));
  for (const m of METRICS) assert.equal(topic('metric.' + m.key).unit, m.unit, m.key);
});

test('an unknown topic exits 2 with unknown_topic and close topics to try', () => {
  for (const [asked, close] of [['node.lm', 'node.llm'], ['command.capcity', 'command.capacity'], ['capacity', 'command.capacity'], ['metric.TTFT95', 'metric.ttft95'], ['command.case', 'command.case.run']]) {
    const r = schema('--topic', asked);
    assert.equal(r.status, 2, asked);
    const { v, error } = JSON.parse(r.stdout);
    assert.equal(v, 1);
    assert.equal(error.code, 'unknown_topic');
    assert.equal(error.field, 'topic');
    assert.equal(error.topic, asked);
    assert.ok(error.near.includes(close), `${asked} → ${error.near}`);
    assert.ok(error.near.length <= 5);
    assert.match(error.hint, /schema --json/);
    assert.match(r.stderr, new RegExp(asked.replace('.', '\\.')));
  }
  const far = JSON.parse(schema('--topic', 'zzzzzz').stdout).error;
  assert.deepEqual(far.near, [], 'nothing is close');
  assert.match(far.hint, /command\.<id>.*node\.<type>.*metric\.<key>/);
  const ru = ask(official.bin, ['schema', '--json', '--topic', 'node.lm'], 'ru');
  assert.equal(JSON.parse(ru.stdout).error.code, 'unknown_topic');
  assert.match(ru.stderr, /^Ошибка: /);
});

test('the catalog is immutable: a caller changing one answer does not change the next', () => {
  const { OPERATIONS } = require('../cli/operations.js');
  const { describe } = require('../cli/schema.js');
  assert.ok(Object.isFrozen(OPERATIONS) && OPERATIONS.every((o) => Object.isFrozen(o) && Object.isFrozen(o.flags) && o.flags.every(Object.isFrozen)));
  const T = require('../types.js'), { METRICS } = require('../metrics/catalog.js');
  const catalog = { operations: OPERATIONS, types: T.TYPES, metrics: METRICS.map((m) => ({ ...m, label: m.key })), conditions: { metrics: ['ttft95'] }, messages: { out: 'out' } };
  const edition = { editionId: 'x', buildId: '0'.repeat(64) };
  const first = describe('command.capacity', catalog, edition);
  first.flags.length = 0;
  first.conditions.metrics.push('nope');
  const again = describe('command.capacity', catalog, edition);
  assert.ok(again.flags.length > 0);
  assert.equal(again.conditions.metrics.includes('nope'), false);
  const llm = describe('node.llm', catalog, edition);
  llm.fields[0].default = -1;
  assert.equal(describe('node.llm', catalog, edition).fields[0].default, 32);
});

// The legacy interface keeps its outputs. The only changes are the ones schema --json and --topic bring: the list of
// commands with --json now names schema, and schema lists its two new flags.
test('the legacy interface keeps its text, except where schema now takes --json and --topic', () => {
  const r = (lang, ...args) => { const x = ask(official.bin, args, lang); return [x.status, x.stderr]; };
  const json = 'run, compare, sweep, capacity, calibrate, backtest, schema, case run, case record, case check';
  assert.deepEqual(r('en', 'help', '--json'), [2, `Error: Flag --json does not apply to help. Supported commands: ${json}\n`]);
  assert.deepEqual(r('en', 'check', 'x.json', '--json'), [2, `Error: Flag --json does not apply to check. Supported commands: ${json}\n`]);
  assert.deepEqual(r('ru', 'help', '--json'), [2, `Ошибка: Флаг --json не действует в команде help. Он есть у: ${json}\n`]);
  assert.deepEqual(r('ru', 'check', 'x.json', '--json'), [2, `Ошибка: Флаг --json не действует в команде check. Он есть у: ${json}\n`]);
  assert.deepEqual(r('en', 'schema', '--bogus'), [2, 'Error: Unknown flag --bogus. Flags for schema: --json, --topic, -o.\n']);
  assert.deepEqual(r('en', 'run', 'x', '--topic', 'a'), [2, 'Error: Flag --topic does not apply to run. Supported commands: schema\n']);
  assert.deepEqual(r('ru', 'run', 'x', '--topic', 'a'), [2, 'Ошибка: Флаг --topic не действует в команде run. Он есть у: schema\n']);
  // Unchanged: the flags of other commands, inapplicable flags and the --topic of schema without --json.
  assert.deepEqual(r('en', 'run', 'x', '--bogus'), [2, 'Error: Unknown flag --bogus. Flags for run: --duration, --warmup, --seed, --seeds, --set, --event, --json, -o.\n']);
  assert.deepEqual(r('en', 'run', 'x', '--slo', 'a'), [2, 'Error: Flag --slo does not apply to run. Supported commands: compare, sweep, capacity\n']);
  assert.deepEqual(r('en', 'schema', '--topic', 'node.llm'), [2, 'Error: --topic needs --json, e.g. node cli.js schema --json --topic node.llm\n']);
  assert.deepEqual(r('ru', 'schema', '--topic', 'node.llm'), [2, 'Ошибка: --topic работает только с --json, например node cli.js schema --json --topic node.llm\n']);
  // Markdown schema and help are the same bytes as the checkout's in both languages.
  for (const lang of ['en', 'ru']) for (const args of [['schema'], ['help']]) {
    assert.equal(ask(official.bin, args, lang).stdout, execFileSync(process.execPath, ['cli.js', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } }), `${lang} ${args}`);
  }
});

test('every command and flag the help text names is in the catalog, and the catalog adds only discovery', () => {
  const { OPERATIONS } = require('../cli/operations.js');
  const { main } = require('../cli.js');
  const help = main(['help']);
  const named = new Set([...help.matchAll(/--[a-z][a-z-]*/g)].map((m) => m[0]).filter((f) => f !== '--help' && f !== '--lang' && f !== '--out'));
  const catalog = new Set(OPERATIONS.flatMap((o) => o.flags.map((f) => f.flag)).filter((f) => f !== '-o'));
  assert.deepEqual([...named].filter((f) => !catalog.has(f)), [], 'the help names no flag the CLI rejects');
  assert.deepEqual([...catalog].filter((f) => !named.has(f)), ['--topic'], 'only the discovery flag is missing from the legacy help');
  for (const o of OPERATIONS.filter((x) => x.name !== 'help')) {
    const [command, sub] = o.name.split(' ');
    assert.match(help, new RegExp(`node cli\\.js ${command}${sub ? ` [a-z|]*\\b${sub}\\b` : '\\b'}`), o.name);
  }
});

test('the archive carries one brief skill, byte for byte, and runs a bundled case', () => {
  const skills = official.files.filter((f) => f.startsWith('.claude/'));
  assert.deepEqual(skills, [SKILL]);
  const dry = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))[0];
  assert.ok(dry.files.some((f) => f.path === SKILL), 'npm pack --dry-run lists the skill');
  assert.ok(fs.readFileSync(path.join(official.pkg, SKILL)).equals(fs.readFileSync(path.join(repo, SKILL))), 'the installed skill is the source file');
  const text = fs.readFileSync(path.join(repo, SKILL), 'utf8');
  assert.match(text, /^---\nname: drylay\ndescription: .+\n---\n/);
  assert.ok(text.split('\n').length <= 80, 'the skill stays brief; details come from schema topics');
  assert.match(text, /schema --json --topic/);
  // The installed command runs without a download; the first run names the scoped package, never an unscoped one.
  assert.match(text, /npx --no-install drylay schema --json/);
  assert.match(text, /npx @ser_no\/drylay /);
  assert.match(text, /node_modules\/@ser_no\/drylay\/\.claude\/skills\/drylay\/SKILL\.md/);
  assert.match(text, /\.agents\/skills\/drylay/);
  const ran = json(ask(official.bin, ['case', 'run', 'timestamp-in-prompt', '--json']));
  assert.equal(ran.ok, true);
});

// Every drylay command the READMEs show runs on the installed scoped archive from an empty directory, in the order the
// page shows it: the bundled case by its short name, help and the catalog in both languages, a template, the reports,
// calibration and backtest on the shipped examples, and the case commands. Each one is the scoped package or the
// installed command: no line downloads an unscoped package of the same name.
const INVOCATION = /npx (@ser_no\/drylay|--no-install drylay) ([^`#\n]*)/g;
function readmeCommands(text) {
  const out = [], vars = {};
  for (const line of text.split('\n')) {
    const assign = /^([A-Z]+)=(\S+)$/.exec(line.trim());
    if (assign) { vars[assign[1]] = assign[2]; continue; }
    for (const m of line.matchAll(INVOCATION)) {
      out.push([...m[2].trim().matchAll(/"([^"]*)"|(\S+)/g)].map((w) => (w[1] ?? w[2]).replace(/\$([A-Z]+)/g, (_, k) => vars[k])));
    }
  }
  return out;
}
test('every command of the English and Russian READMEs runs on the installed scoped archive', () => {
  for (const file of ['README.md', 'README.ru.md', SKILL]) {
    const text = fs.readFileSync(path.join(repo, file), 'utf8');
    const npx = [...text.matchAll(/npx[ \t]+([^\s`]+)(?:[ \t]+([^\s`]+))?/g)].map((m) => [m[1], m[2]]);
    assert.ok(npx.length > 0, file);
    for (const [first, second] of npx) {
      assert.ok(first === NPM_NAME || (first === '--no-install' && second === BIN), `${file}: npx ${first} ${second || ''} may download a package other than ${NPM_NAME}`);
    }
  }
  for (const [file, lang] of [['README.md', 'en'], ['README.ru.md', 'ru']]) {
    const commands = readmeCommands(fs.readFileSync(path.join(repo, file), 'utf8'));
    assert.ok(commands.length >= 12, `${file}: ${commands.length} commands`);
    const cwd = temp('drylay-readme-');
    // Measurements and a window of one's own go to private/; the shipped examples stand in for them.
    fs.mkdirSync(path.join(cwd, 'private'));
    fs.copyFileSync(path.join(official.pkg, 'examples', 'observed-node.json'), path.join(cwd, 'private', 'node.json'));
    fs.copyFileSync(path.join(official.pkg, 'examples', 'observed-window.json'), path.join(cwd, 'private', 'window.json'));
    fs.copyFileSync(path.join(official.pkg, 'scenarios', 'gateway.json'), path.join(cwd, 'private', 'platform.json'));
    const seen = new Set();
    for (const args of commands) {
      const r = spawnSync(official.bin, args, { cwd, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
      assert.equal(r.status, 0, `${file}: drylay ${args.join(' ')}\n${r.stderr}`);
      seen.add(args.filter((a) => !a.startsWith('-') && a !== 'ru').slice(0, 2).join(' '));
    }
    for (const command of ['case run', 'help', 'schema', 'init gateway', 'compare', 'run', 'capacity', 'sweep', 'calibrate', 'backtest']) {
      assert.ok([...seen].some((c) => c === command || c.startsWith(command + ' ')), `${file} shows ${command}`);
    }
    assert.ok(commands.some((a) => a.includes('timestamp-in-prompt') && a.length <= 5), `${file}: the bundled case opens by its short name`);
  }
});

// A case claim compares one number per variant, the mean over its seeds, while a capacity condition must hold on every
// seed. The catalog topic and the shipped skill say so in both languages, with the value a claim row of agent-v1 carries.
test('the case run topic and the skill say how a claim is checked: the mean of each variant over its seeds', () => {
  for (const lang of ['en', 'ru']) {
    const claims = topic('command.case.run', lang).agent.claims;
    assert.equal(claims.aggregation, 'mean_per_variant', lang);
    assert.equal(typeof claims.note, 'string', lang);
    assert.match(claims.note, lang === 'en' ? /mean.*seeds.*B \/ A.*B − A.*every seed/s : /средн.*seed.*B \/ A.*B − A.*каждом seed/s, lang);
    // min and max of one variant bound one side only; a ratio or a difference on every seed needs the pair of each seed.
    assert.match(claims.note, /run\.seeds 1/, lang);
  }
  const skill = fs.readFileSync(path.join(official.pkg, SKILL), 'utf8');
  assert.match(skill, /mean_per_variant/);
  assert.match(skill, /case run[^\n]*mean[^\n]*seed/, 'the skill says a case claim checks the mean over seeds');
  // The every-seed rule names its command: no unscoped sentence an agent could read as the rule of a case claim.
  assert.doesNotMatch(skill, /(^|[.\n] )A condition must pass on every seed/, 'no unscoped every-seed rule');
  assert.match(skill, /A `capacity --slo` condition must pass on every seed/);
  assert.match(skill, /`run\.seeds: 1`/, 'the skill says how to check a ratio or a difference on every seed');
});

// One descriptor in cli/operations.js drives the parser, the human help and schema --json. In a copy of the checkout
// only that file changes: a new capacity flag and a renamed run flag reach all three in both languages, and a flag the
// help prose names, renamed alone, stops the help with its name instead of leaving it stale.
test('a changed command descriptor reaches the parser, the help and the catalog together', () => {
  const src = path.join(temp('drylay-descriptor-'), 'src');
  fs.cpSync(repo, src, { recursive: true, filter: (p) => !SKIP.has(path.basename(p)) });
  const file = path.join(src, 'cli', 'operations.js');
  const edit = (from, to) => { const text = fs.readFileSync(file, 'utf8'); assert.equal(text.split(from).length, 2, from); fs.writeFileSync(file, text.replace(from, to)); };
  edit("value('duration', ", "value('window', ");
  edit("value('pool', ", "value('probe', '3', 'Probe depth', { default: 3 }), value('pool', ");
  const cli = (lang, ...args) => spawnSync(process.execPath, [path.join(src, 'cli.js'), ...args], { cwd: elsewhere, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });

  for (const lang of ['en', 'ru']) {
    const help = cli(lang, 'help');
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /\n {2}capacity {3}.*, --probe 3 \(Probe depth\)\n/, lang);
    assert.match(help.stdout, /\n {2}--window 600\|10m\|1h\|1d {3,}\S/, lang);
    assert.equal(help.stdout.includes('--duration'), false, lang);
    assert.equal(cli(lang, '-h').stdout, help.stdout, lang);
  }
  const fails = (args, stderr) => { const r = cli('en', ...args); assert.deepEqual([r.status, r.stderr], [2, stderr], args.join(' ')); };
  fails(['run', 'x', '--probe', '1'], 'Error: Flag --probe does not apply to run. Supported commands: capacity\n');
  fails(['run', 'x', '--duration', '5'], 'Error: Unknown flag --duration. Flags for run: --window, --warmup, --seed, --seeds, --set, --event, --json, -o.\n');
  const flags = (id) => JSON.parse(cli('en', 'schema', '--json', '--topic', 'command.' + id).stdout).flags;
  assert.deepEqual(flags('capacity').find((f) => f.flag === '--probe'), { flag: '--probe', description: 'Probe depth', value: '3', default: 3 });
  assert.deepEqual(flags('run').map((f) => f.flag).slice(0, 2), ['--window', '--warmup']);

  edit("value('find', ", "value('search', ");
  const stale = cli('en', 'help');
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /\{--find\}/);
  assert.equal(cli('en', 'schema', '--json').status, 0, 'other commands still run');
});

test('a private edition lists its registered node among the topics of its archive', () => {
  const acme = privateEdition({ args: ['--edition', 'acme'] });
  try {
    const installed = install(acme.dir);
    const top = json(ask(installed.bin, ['schema', '--json']));
    assert.equal(top.editionId, 'acme');
    assert.ok(top.topics.node.includes('promptlimit'));
    const node = json(ask(installed.bin, ['schema', '--json', '--topic', 'node.promptlimit']));
    assert.deepEqual(node.fields.find((f) => f.key === 'maxPrompt'), { key: 'maxPrompt', label: 'Longest prompt, tokens', default: 8000, min: 1 });
    assert.equal(JSON.parse(ask(official.bin, ['schema', '--json', '--topic', 'node.promptlimit']).stdout).error.code, 'unknown_topic');
  } finally { acme.remove(); }
});

test('a renamed fork packs its skill under the new name and its CLI answers under that name', () => {
  const src = path.join(temp('drylay-fork-'), 'src');
  fs.cpSync(repo, src, { recursive: true, filter: (p) => !SKIP.has(path.basename(p)) });
  const renamed = spawnSync(process.execPath, ['scripts/rename.js', 'fork-sim'], { cwd: src, encoding: 'utf8' });
  assert.equal(renamed.status, 0, renamed.stderr);
  const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('.claude/skills/fork-sim/SKILL.md'));
  assert.equal(pkg.files.some((f) => f.includes('drylay')), false);
  assert.equal(pkg.name, '@ser_no/fork-sim', 'the project name changes, its npm owner scope stays');
  const fork = install(src);
  assert.equal(path.basename(fork.bin), 'fork-sim');
  assert.deepEqual(fork.files.filter((f) => f.startsWith('.claude/')), ['.claude/skills/fork-sim/SKILL.md']);
  const text = fs.readFileSync(path.join(fork.pkg, '.claude/skills/fork-sim/SKILL.md'), 'utf8');
  assert.match(text, /^---\nname: fork-sim\n/);
  assert.match(text, /npx --no-install fork-sim schema --json/);
  assert.equal(/\bdrylay\b/.test(text), false, 'the instruction calls the CLI by its new name only');
  const top = json(ask(fork.bin, ['schema', '--json']));
  assert.equal(top.editionId, 'fork-sim');
  assert.equal(top.buildId, require(path.join(fork.pkg, 'edition.js')).buildId);
});
