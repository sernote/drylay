'use strict';
// Editions: node build.js writes one edition.js {editionId, buildId, offlineShareBase} for the CLI archive and the page,
// the official edition by default and a private one by explicit flags. These checks pin the identity of a build, the
// address a link from a file opens, the draft key of each installation, the rename of a fork and the packed archives.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync, execFileSync } = require('node:child_process');
const { privateEdition, DEFINITION, INDEX, SPREAD_CLIENT } = require('./private-node.js');

const repo = path.join(__dirname, '..');
const OFFICIAL_BASE = 'https://drylay.tech/'; // rename: keep
// The npm name of the official package. Its owner scope names the publisher, not the edition or the page file.
const NPM_NAME = '@ser_no/drylay';
const ACME = ['--edition', 'acme', '--share-base', 'https://tools.example/drylay/'];
const SKIP = new Set(['.git', 'node_modules', 'private']);

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-edition-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// The source inputs of the checkout in a clean directory, as a fresh checkout has them.
function checkout(t, name = 'src') {
  const dir = path.join(temp(t), name);
  fs.cpSync(repo, dir, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) && !['drylay.html', 'edition.js'].includes(path.relative(repo, src)) });
  return dir;
}
const run = (cwd, args, env = {}) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
function build(dir, args = [], env) {
  const r = run(dir, ['build.js', ...args], env);
  assert.equal(r.status, 0, r.stderr);
  return r;
}
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
// edition.js evaluated on its own, without the module cache of this process.
function editionOf(text) {
  const module = { exports: {} };
  vm.runInNewContext(text, { module, exports: module.exports });
  return { ...module.exports };
}
// The page carries edition.js as one module of its bundle, byte for byte.
const embeds = (html, text) => html.includes(`"edition.js": [{}, function (require, module, exports) {\n${text}\n}]`);
// An unpacked archive or a checkout: the edition.js it carries and whether its page embeds exactly that module. The page
// is named after the package without its npm scope.
function pagePair(dir) {
  const name = JSON.parse(read(dir, 'package.json')).name.replace(/^@[^/]+\//, ''), text = read(dir, 'edition.js');
  return { module: editionOf(text), problem: embeds(read(dir, name + '.html'), text) ? null : `edition.js is not the build embedded in ${name}.html` };
}

// The modules of a page as it runs from disk: its inline bundle in a sandbox with no window and no network, handing out
// its load() instead of starting the editor.
function pageModules(html) {
  const start = html.indexOf('(() => {\nconst modules = '), end = html.indexOf('load("ui/ui.js");\n})();', start);
  assert.ok(start >= 0 && end > start, 'the page carries one module bundle that starts the editor');
  const out = {};
  vm.runInNewContext(html.slice(start, end) + 'out.load = load;\n})();', { out });
  return out.load;
}

test('the source CLI and the built official page identify the same edition in a clean checkout', (t) => {
  const dir = checkout(t);
  const schema = run(dir, ['cli.js', 'schema', '--json']);
  assert.equal(schema.status, 0, schema.stderr);
  build(dir);
  const text = read(dir, 'edition.js'), edition = editionOf(text);
  assert.deepEqual(Object.keys(edition), ['editionId', 'buildId', 'offlineShareBase']);
  assert.equal(edition.editionId, 'drylay');
  assert.match(edition.buildId, /^[0-9a-f]{64}$/);
  assert.equal(edition.offlineShareBase, OFFICIAL_BASE);
  assert.equal(JSON.parse(schema.stdout).buildId, edition.buildId);
  assert.ok(embeds(read(dir, 'drylay.html'), text), 'the page embeds the same edition.js');
  assert.match(read(dir, 'drylay.html'), /fonts\.googleapis\.com/, 'the official page keeps its optional web font');
});

// npm publishes the package under its owner scope. The scope is not part of the project name: the official edition,
// its page file, its public address and its draft key are the same for the scoped, the unscoped and another owner's name.
test('the npm scope of the package name changes neither the edition, the page file nor its address', (t) => {
  assert.equal(JSON.parse(read(repo, 'package.json')).name, NPM_NAME, 'the official package is published under its scope');
  const { draftKey } = require('../ui/storage.js');
  for (const name of [NPM_NAME, 'drylay', '@another-owner/drylay']) {
    const dir = checkout(t, 'src-' + name.replace(/\W/g, '-'));
    const manifest = path.join(dir, 'package.json');
    fs.writeFileSync(manifest, read(dir, 'package.json').replace(`"name": "${NPM_NAME}"`, `"name": "${name}"`));
    assert.equal(JSON.parse(read(dir, 'package.json')).name, name);
    const r = build(dir);
    assert.match(r.stdout, /^Built drylay\.html \(\d+ bytes\) and edition\.js: drylay, build [0-9a-f]{12}\n$/, name);
    const edition = editionOf(read(dir, 'edition.js'));
    assert.deepEqual([edition.editionId, edition.offlineShareBase], ['drylay', OFFICIAL_BASE], name);
    assert.ok(read(dir, 'drylay.html').includes(`data-npm="${name}"`), 'the CLI command keeps this package scope');
    assert.equal(draftKey(edition.editionId, 'file:///Users/a/drylay.html'), 'drylay.v1', name);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.html')), ['drylay.html'], `${name}: one page, named after the project`);
    assert.equal(fs.existsSync(path.join(dir, '@ser_no')) || fs.existsSync(path.join(dir, '@another-owner')), false, `${name}: no folder named after the scope`);
    assert.equal(pagePair(dir).problem, null, name);
    assert.equal(run(dir, ['build.js', '--check']).status, 0, `${name}: the official check accepts the pair`);
  }
});

test('a private edition takes its ID and address from explicit flags, without one it has no link address', (t) => {
  const dir = checkout(t);
  build(dir, ACME);
  const configured = editionOf(read(dir, 'edition.js'));
  assert.equal(configured.editionId, 'acme');
  const schema = run(dir, ['cli.js', 'schema', '--json']);
  assert.equal(schema.status, 0, schema.stderr);
  assert.equal(JSON.parse(schema.stdout).editionId, 'acme');
  assert.equal(JSON.parse(schema.stdout).buildId, configured.buildId);
  assert.equal(configured.offlineShareBase, 'https://tools.example/drylay/');
  const html = read(dir, 'drylay.html');
  build(dir, ['--edition', 'acme']);
  const bare = editionOf(read(dir, 'edition.js'));
  assert.equal(bare.editionId, 'acme');
  assert.equal(bare.offlineShareBase, '');
  assert.notEqual(bare.buildId, configured.buildId, 'the address is part of the edition configuration');
  for (const page of [html, read(dir, 'drylay.html')]) {
    assert.doesNotMatch(page, /fonts\.googleapis|fonts\.gstatic|preconnect|dns-prefetch|notevskii\.tech/i, 'a private page names no outside host');
  }
  assert.ok(embeds(read(dir, 'drylay.html'), read(dir, 'edition.js')));
});

for (const [name, args, problem] of [
  ['an address that is not HTTP(S)', ['--edition', 'acme', '--share-base', 'ftp://tools.example/drylay/'], /share-base/],
  ['a relative address', ['--edition', 'acme', '--share-base', 'tools.example/drylay/'], /share-base/],
  ['an address with credentials', ['--edition', 'acme', '--share-base', 'https://user:secret@tools.example/drylay/'], /share-base/],
  ['an address with a query', ['--edition', 'acme', '--share-base', 'https://tools.example/drylay/?lang=ru'], /share-base/],
  ['an address with a fragment', ['--edition', 'acme', '--share-base', 'https://tools.example/drylay/#s=1j.e30'], /share-base/],
  ['an empty address', ['--edition', 'acme', '--share-base', ''], /share-base/],
  ['an edition ID with capitals', ['--edition', 'Acme'], /edition/],
  ['an edition ID with a path', ['--edition', '../acme'], /edition/],
  ['another address for the official edition', ['--edition', 'drylay', '--share-base', 'https://tools.example/drylay/'], /official/],
  ['an unknown flag', ['--editon', 'acme'], /--editon/],
  ['a flag without its value', ['--edition'], /edition/],
]) {
  test(`${name} stops the build before edition.js and the page are written`, (t) => {
    const dir = checkout(t);
    fs.writeFileSync(path.join(dir, 'edition.js'), 'previous module');
    fs.writeFileSync(path.join(dir, 'drylay.html'), 'previous page');
    const r = run(dir, ['build.js', ...args]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, problem);
    assert.equal(read(dir, 'edition.js'), 'previous module');
    assert.equal(read(dir, 'drylay.html'), 'previous page');
  });
}

test('two checkouts in different directories, locales, time zones and clocks build the same bytes', (t) => {
  const first = checkout(t, 'one'), second = checkout(t, 'another-place');
  const clock = path.join(temp(t), 'clock.js');
  fs.writeFileSync(clock, 'const D = Date; globalThis.Date = class extends D { constructor(...a) { super(...(a.length ? a : [86400000 * 4000])); } static now() { return 86400000 * 4000; } };\n');
  build(first, ACME);
  build(second, ACME, { LANG: 'ru_RU.UTF-8', LC_ALL: 'ru_RU.UTF-8', TZ: 'Asia/Kamchatka', DRYLAY_LANG: 'ru', NODE_OPTIONS: `--require ${clock}` });
  assert.equal(read(second, 'edition.js'), read(first, 'edition.js'));
  assert.equal(read(second, 'drylay.html'), read(first, 'drylay.html'));
});

test('the build identity covers the released inputs and nothing else', (t) => {
  const { releaseInputs } = require('../build.js');
  const dir = checkout(t);
  build(dir);
  const id = () => editionOf(read(dir, 'edition.js')).buildId, start = id();
  const rebuilt = () => { build(dir); return id(); };
  // Neither generated file is an input: old or broken copies of them do not change the identity.
  fs.writeFileSync(path.join(dir, 'edition.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(dir, 'drylay.html'), 'stale');
  assert.equal(rebuilt(), start);
  // Files outside the release: tests, plans, maintenance scripts, temporary and private files.
  for (const file of ['test/extra.js', 'docs/draft/note.md', 'scripts/extra.js', 'cases/timestamp-in-prompt/.DS_Store', 'cases/timestamp-in-prompt/case.json~', 'private/trace.jsonl', 'node_modules/x/index.js']) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), 'x');
  }
  assert.equal(rebuilt(), start);
  // Inputs that do not reach the page still change the identity of the release: later CLI, evidence, experiments and skills.
  const changes = [
    ['an experiment module', 'experiments/extra.js'],
    ['case evidence', 'cases/timestamp-in-prompt/observed-extra.json'],
    ['a new CLI module', 'cli/extra.js'],
    ['a shipped skill', '.claude/skills/drylay/extra.md'],
    ['a schema reference', 'docs/SCHEMA.md'],
    ['the build step', 'build.js'],
    ['the shell', 'ui/shell.html'],
    ['the package manifest', 'package.json'],
    ['the Russian CLI messages', 'cli.ru.json'],
    ['the LLM node module', 'nodes/llm.js'],
    ['an LLM handler module', 'nodes/llm/serve.js'],
  ];
  let last = start;
  for (const [what, file] of changes) {
    const at = path.join(dir, file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    if (file.endsWith('.json') && fs.existsSync(at)) fs.writeFileSync(at, read(dir, file).replace(/\n$/, ' \n'));
    else fs.appendFileSync(at, '\n');
    const next = rebuilt();
    assert.notEqual(next, last, `${what} (${file}) is an input`);
    last = next;
  }
  assert.ok(releaseInputs(dir).includes('experiments/extra.js'));
  assert.equal(releaseInputs(dir).some((f) => path.isAbsolute(f) || f.includes('\\')), false);
});

test('the identity inputs are every file the archive ships, plus the build step and the skills', (t) => {
  const { releaseInputs } = require('../build.js');
  const dir = checkout(t);
  const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const shipped = files.map((f) => f.path).filter((f) => f !== 'edition.js' && f !== 'drylay.html').sort();
  const inputs = releaseInputs(dir);
  assert.deepEqual(inputs.filter((f) => shipped.includes(f)), shipped, 'every shipped file except the generated pair is an input');
  const extra = inputs.filter((f) => !shipped.includes(f));
  assert.deepEqual(extra.filter((f) => !/^(build\.js|ui\/|\.claude\/skills\/)/.test(f)), [], 'the only other inputs are the build step and the skills');
  assert.ok(extra.includes('build.js') && extra.includes('ui/shell.html'));
  assert.ok(shipped.includes('.claude/skills/drylay/SKILL.md'), 'the archive ships the agent skill, so it is an input as a shipped file');
  for (const file of ['nodes/index.js', 'nodes/llm.js', 'nodes/llm/cache.js', 'nodes/llm/serve.js', 'core/sim.js']) assert.ok(inputs.includes(file), `${file} is an input`);
  assert.equal(inputs.includes('core/legacy.js'), false, 'the removed legacy dispatch is not an input');
  assert.deepEqual([...inputs].sort(), inputs, 'paths are sorted');
});

test('the identity encodes the length of each path and content, so moved bytes give another identity', () => {
  const { identity } = require('../build.js');
  const config = { editionId: 'acme', offlineShareBase: '' };
  const a = identity([{ path: 'a', bytes: Buffer.from('bc') }], config);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(identity([{ path: 'ab', bytes: Buffer.from('c') }], config), a);
  assert.notEqual(identity([{ path: 'a', bytes: Buffer.from('b') }, { path: 'c', bytes: Buffer.from('') }], config), a);
  assert.notEqual(identity([{ path: 'a', bytes: Buffer.from('bc') }], { editionId: 'acmf', offlineShareBase: '' }), a);
  assert.equal(identity([{ path: 'a', bytes: Buffer.from('bc') }], { ...config }), a);
});

test('build.js --check finds a stale pair after a CLI-only change and accepts the rebuilt one', (t) => {
  const { bundle } = require('../build.js');
  const dir = checkout(t);
  assert.equal(run(dir, ['build.js', '--check']).status, 1, 'the generated files are missing');
  build(dir);
  assert.equal(run(dir, ['build.js', '--check']).status, 0);
  assert.equal(bundle('ui/ui.js', dir).includes('"replicas.js"'), false, 'replicas.js is not in the page');
  const file = path.join(dir, 'replicas.js'), source = read(dir, 'replicas.js');
  assert.match(source, /const LIMITS = \[0\.15, 0\.3\];/);
  fs.writeFileSync(file, source.replace('const LIMITS = [0.15, 0.3];', 'const LIMITS = [0.15, 0.31];'));
  const before = { module: read(dir, 'edition.js'), page: read(dir, 'drylay.html') };
  const stale = run(dir, ['build.js', '--check']);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /edition\.js/);
  assert.match(stale.stderr, /drylay\.html/);
  assert.deepEqual({ module: read(dir, 'edition.js'), page: read(dir, 'drylay.html') }, before, '--check writes nothing');
  const schema = run(dir, ['cli.js', 'schema', '--json']);
  assert.equal(schema.status, 0, schema.stderr);
  build(dir);
  assert.notEqual(editionOf(read(dir, 'edition.js')).buildId, editionOf(before.module).buildId);
  assert.equal(JSON.parse(schema.stdout).buildId, editionOf(read(dir, 'edition.js')).buildId, 'the source CLI identifies the edited inputs');
  assert.equal(run(dir, ['build.js', '--check']).status, 0);
  // An edition is checked against its own configuration.
  build(dir, ['--edition', 'acme']);
  assert.equal(run(dir, ['build.js', '--check']).status, 1, 'the default check expects the official edition');
  assert.equal(run(dir, ['build.js', '--check', '--edition', 'acme']).status, 0);
});

test('a renamed fork keeps a matching pair, follows the new name and invents no public address', (t) => {
  const dir = checkout(t);
  const r = run(dir, ['scripts/rename.js', 'fork-sim']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'drylay.html')), false);
  assert.ok(fs.existsSync(path.join(dir, '.claude/skills/fork-sim/SKILL.md')), 'the skill folder follows the name');
  const page = read(dir, 'fork-sim.html'), text = read(dir, 'edition.js'), edition = editionOf(text);
  build(dir);
  assert.equal(read(dir, 'fork-sim.html'), page, 'a second build does not change the page');
  assert.equal(read(dir, 'edition.js'), text, 'a second build does not change edition.js');
  assert.ok(embeds(page, text), 'the page and the module carry the same build');
  // The renamed page still parses: names inside code (window.__drylay, drylayCase) stay identifiers, never fork-sim.
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length, 'the page has inline scripts');
  for (const code of scripts) assert.doesNotThrow(() => new vm.Script(code), 'an inline script of fork-sim.html compiles');
  assert.equal(edition.editionId, 'fork-sim');
  assert.equal(edition.offlineShareBase, '');
  const pkg = JSON.parse(read(dir, 'package.json'));
  assert.equal(pkg.name, NPM_NAME.replace(/drylay$/, 'fork-sim'), 'the project name changes, its npm owner scope stays');
  assert.ok(page.includes(`data-npm="${pkg.name}"`), 'the CLI in the page follows the renamed package');
  assert.deepEqual(pkg.bin, { 'fork-sim': 'cli.js' });
  assert.equal(pkg.homepage, OFFICIAL_BASE, 'renaming a fork does not invent a new website');
  for (const generated of [page, text]) assert.equal(generated.includes('fork-sim.tech'), false);
  assert.ok(page.includes('href="https://github.com/sernote/drylay"'), 'a fork links to the upstream source'); // rename: keep
  assert.ok(!page.includes('https://github.com/sernote/fork-sim'), 'renaming does not invent a repository');
  // A person who opens the fork reads its own name, capitalized as a name, and never the upstream product name.
  const title = /<title data-ru="([^"]*)">([^<]*)<\/title>/.exec(page);
  assert.deepEqual([title[2], title[1]], ['Fork-sim — runnable platform model', 'Fork-sim — модель платформы']);
  assert.match(page, /<span class="brand">Fork-sim<\/span>/);
  assert.match(page, /<h2 id="about-heading" data-ru="О проекте Fork-sim">About Fork-sim<\/h2>/);
  assert.doesNotMatch(page, /\bDrylay\b/, 'the fork page does not show the upstream product name');
  assert.equal(read(dir, 'README.md').split('\n')[0], '# Fork-sim');
  const storage = require(path.join(dir, 'ui/storage.js')), share = require(path.join(dir, 'ui/share.js'));
  for (const href of ['https://tools.example/one/', 'file:///opt/fork-sim/fork-sim.html']) {
    assert.match(storage.draftKey(edition.editionId, href), /^fork-sim\.v1:/, href);
  }
  assert.equal(share.linkBase('file:///opt/fork-sim/fork-sim.html', edition.offlineShareBase), null, 'a link from the file is replaced by the JSON export');
  // The renamed sources still run: the CLI of the fork reads its scenarios.
  const cli = run(dir, ['cli.js', 'run', 'scenarios/gateway.json', '--seed', '1', '--seeds', '1', '--duration', '30', '--warmup', '0', '--json'], { DRYLAY_LANG: 'en' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(run(dir, ['build.js', '--check']).status, 0);
});

// A fork published under its own npm scope, whose name may contain the project name: the rename changes the project
// name, its command, page and skill, and keeps the publisher's scope in the package name and in every scoped path.
test('a rename keeps an npm scope that contains the project name', (t) => {
  const dir = checkout(t), SCOPE = '@drylay-labs';
  const swap = (file) => fs.writeFileSync(path.join(dir, file), read(dir, file).split(`${NPM_NAME}`).join(`${SCOPE}/drylay`));
  for (const file of ['package.json', 'README.md', 'README.ru.md', '.claude/skills/drylay/SKILL.md']) swap(file);
  assert.equal(JSON.parse(read(dir, 'package.json')).name, `${SCOPE}/drylay`);
  build(dir);
  const r = run(dir, ['scripts/rename.js', 'fork-sim']);
  assert.equal(r.status, 0, r.stderr);
  const pkg = JSON.parse(read(dir, 'package.json'));
  assert.equal(pkg.name, `${SCOPE}/fork-sim`, 'the scope stays, the project name changes');
  assert.deepEqual(pkg.bin, { 'fork-sim': 'cli.js' });
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.html')), ['fork-sim.html']);
  assert.equal(editionOf(read(dir, 'edition.js')).editionId, 'fork-sim');
  const readme = read(dir, 'README.md'), skill = read(dir, '.claude/skills/fork-sim/SKILL.md');
  assert.ok(readme.includes(`https://www.npmjs.com/package/${SCOPE}/fork-sim`), 'README links the renamed scoped npm package');
  assert.ok(readme.includes(`npx ${SCOPE}/fork-sim case run timestamp-in-prompt`), 'README runs the renamed scoped package');
  assert.ok(readme.includes(`npx ${SCOPE}/fork-sim skill install`), 'the installer selects the renamed skill');
  assert.match(skill, new RegExp(`node_modules/${SCOPE}/fork-sim/\\.claude/skills/fork-sim/SKILL\\.md`));
  for (const [file, text] of [['package.json', JSON.stringify(pkg)], ['README.md', readme], ['README.ru.md', read(dir, 'README.ru.md')], ['SKILL.md', skill]]) {
    assert.equal(text.includes('@fork-sim-labs'), false, `${file} keeps the publisher's scope`);
  }
  assert.equal(run(dir, ['build.js', '--check']).status, 0);
});

// Two archives packed from their own copies, each installed into a directory without access to any source tree.
test('the official and a private archive install apart from the sources, each with its matching page, module and CLI', (t) => {
  const where = temp(t);
  const acme = privateEdition({ args: ACME });
  t.after(acme.remove);
  const official = checkout(t);
  const graph = {
    dir: 'h', cfg: { thr: 75 },
    nodes: [
      { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, trace: [{ t: 0, prompt: 100, out: 10 }] },
      { id: 'l', type: 'promptlimit', name: 'Limit', x: 280, y: 40, p: { maxPrompt: 99 } },
      { id: 'b', type: 'service', name: 'Backend', x: 520, y: 40 },
    ],
    edges: [{ from: 'c', to: 'l' }, { from: 'l', to: 'b' }],
  };
  const scenario = path.join(where, 'limit.json');
  fs.writeFileSync(scenario, JSON.stringify(graph));
  const installed = {};
  for (const [name, src] of [['official', official], ['acme', acme.dir]]) {
    const out = path.join(where, name);
    fs.mkdirSync(out);
    const [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', out], { cwd: src, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    fs.writeFileSync(path.join(out, 'package.json'), '{"private":true}\n');
    execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', path.join(out, path.basename(filename))], { cwd: out, stdio: 'ignore' });
    const pkg = path.join(out, 'node_modules', ...NPM_NAME.split('/'));
    assert.equal(fs.lstatSync(pkg).isSymbolicLink(), false, 'the archive is installed as a copy under its scoped name');
    const pair = pagePair(pkg);
    assert.equal(pair.problem, null);
    assert.equal(pair.module.buildId, editionOf(read(src, 'edition.js')).buildId, 'the archive carries the build of its sources');
    installed[name] = { pkg, out, pair };
  }
  assert.equal(installed.official.pair.module.offlineShareBase, OFFICIAL_BASE);
  assert.deepEqual([installed.acme.pair.module.editionId, installed.acme.pair.module.offlineShareBase], ['acme', 'https://tools.example/drylay/']);
  const cli = (name, ...args) => spawnSync(path.join(installed[name].out, 'node_modules', '.bin', 'drylay'), args, { cwd: where, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } });
  const ran = cli('acme', 'run', scenario, '--seed', '1', '--seeds', '1', '--duration', '30', '--warmup', '0', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(JSON.parse(ran.stdout).mean.arr, 1);
  const refused = cli('official', 'run', scenario, '--seed', '1', '--seeds', '1', '--duration', '30', '--warmup', '0', '--json');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /promptlimit/);
  // A module swapped in the installed archive alone no longer matches its page.
  const swapped = path.join(installed.acme.pkg, 'edition.js');
  fs.writeFileSync(swapped, read(installed.acme.pkg, 'edition.js').replace(/"buildId":"[0-9a-f]{64}"/, `"buildId":"${'0'.repeat(64)}"`));
  assert.match(pagePair(installed.acme.pkg).problem, /edition\.js/);
});

// A private client as a contributor may write it, one object spread of the stock source under another id. The page
// links that import as Node does, so the page run from disk and the CLI of its edition both read it as a client of the
// source family, and the agent catalog of that build names the type.
test('a private client that spreads the stock source replays a trace and blocks a missing one in its offline page and CLI, and its catalog names it', (t) => {
  const edition = privateEdition({ files: { 'feed-client': SPREAD_CLIENT } });
  t.after(edition.remove);
  const { dir } = edition, env = { DRYLAY_LANG: 'en' };
  const rows = [0, 1, 3].map((s) => ({ t: s, prompt: 40, out: 15 }));
  const graph = (trace) => ({ dir: 'h', cfg: { thr: 75 },
    nodes: [{ id: 'feed', type: 'feed-client', name: 'Feed', x: 0, y: 0, p: { rps: 0 }, trace }, { id: 'sink', type: 'service', name: 'Service', x: 200, y: 0, p: { ms: 0, conc: 2 } }],
    edges: [{ from: 'feed', to: 'sink' }] });
  // The page: embedded rows arrive three times, a trace file is what keeps the run from starting.
  const load = pageModules(read(dir, 'drylay.html'));
  const { Sim, STEP } = load('sim.js'), page = load('types.js'), { unresolvedTraceSources } = load('scenario/trace.js');
  const sim = new Sim(page.sanitize(graph(rows)), 1);
  while (sim.t < 4) sim.step(STEP);
  assert.deepEqual([sim.tot.arr, sim.tot.ok], [3, 3], 'the page replays the embedded rows');
  // Values from the sandbox come from its own realm; JSON gives comparable copies.
  assert.deepEqual(JSON.parse(JSON.stringify(unresolvedTraceSources(page.sanitize(graph('traces/feed.jsonl'))))), [{ nodeId: 'feed', path: 'traces/feed.jsonl' }]);
  // The CLI: the same rows arrive three times, a missing trace file stops the run with code 2.
  const [embedded, absent] = [[graph(rows), 'rows.json'], [graph('missing-feed.jsonl'), 'missing.json']].map(([g, name]) => {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(g));
    return path.join(dir, name);
  });
  const ONE = ['--seed', '1', '--seeds', '1', '--json'];
  const replay = run(dir, ['cli.js', 'run', embedded, '--duration', '20', '--warmup', '0', ...ONE], env);
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).runs[0].arr, 3, 'the CLI replays the embedded rows');
  const missing = run(dir, ['cli.js', 'run', absent, ...ONE], env);
  assert.deepEqual([missing.status, missing.stderr], [2, `Error: Could not read traffic trace ${path.join(dir, 'missing-feed.jsonl')}\n`]);
  // The agent catalog of this build lists the type and describes it by the stock client's fields.
  const schema = (...args) => { const r = run(dir, ['cli.js', 'schema', '--json', ...args], env); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  assert.ok(schema().topics.node.includes('feed-client'), 'the brief catalog names the private type');
  const fields = (topic) => JSON.stringify(schema('--topic', topic).fields);
  assert.equal(fields('node.feed-client'), fields('node.source'));
});

// A private edition as a company ships it: its own edition ID and address, an ordinary private service and a private
// tool. The catalog of that build drives the CLI diagnostics, actions and calibration, the page carries the same
// modules, and the pair names a build of its own.
test('a private edition with its own types ships their catalog rules in its CLI and page under a build of its own', (t) => {
  const plain = privateEdition({ args: ACME });
  t.after(plain.remove);
  const edition = privateEdition({ files: { promptlimit: DEFINITION, kbindex: INDEX }, args: ACME });
  t.after(edition.remove);
  const { dir } = edition, env = { DRYLAY_LANG: 'en' };
  const pair = pagePair(dir);
  assert.equal(pair.problem, null);
  assert.deepEqual([pair.module.editionId, pair.module.offlineShareBase], ['acme', 'https://tools.example/drylay/']);
  const ids = new Set([pair.module.buildId, editionOf(read(plain.dir, 'edition.js')).buildId, require('../build.js').sourceEdition(repo, {}).buildId]);
  assert.equal(ids.size, 3, 'each set of types is a build of its own');
  assert.equal(run(dir, ['build.js', '--check', ...ACME]).status, 0);
  const page = read(dir, 'drylay.html');
  for (const module of ['nodes/promptlimit.js', 'nodes/kbindex.js', 'nodes/llm.js', 'nodes/llm/serve.js']) assert.ok(page.includes(`"${module}": [`), `the page carries ${module}`);
  assert.equal(page.includes('"core/legacy.js"'), false);
  assert.doesNotMatch(page, /fonts\.googleapis|notevskii\.tech/i, 'a private page names no outside host');

  const P = require(path.join(dir, 'types.js'));
  assert.deepEqual(Object.keys(P.TYPES).slice(-2), ['promptlimit', 'kbindex']);
  const file = path.join(dir, 'index.json');
  fs.writeFileSync(file, JSON.stringify({ basis: 'calibrated', basisNote: 'fitted on 2026-11-30',
    nodes: [
      { id: 'c', type: 'source', name: 'Client', x: 0, y: 0, p: { rps: 2 } },
      { id: 'a', type: 'agent', name: 'Agent', x: 200, y: 0 },
      { id: 'k', type: 'kbindex', name: 'Index', x: 400, y: 0 },
      { id: 's', type: 'service', name: 'Backend', x: 600, y: 0 },
      { id: 'l', type: 'promptlimit', name: 'Limit', x: 0, y: 200 },
    ],
    edges: [{ from: 'c', to: 'a' }, { from: 'a', to: 'k' }, { from: 'k', to: 's' }, { from: 'c', to: 'l' }],
    events: [{ t: 5, do: 'flush', node: 'Index' }, { t: 6, do: 'slow', node: 'Index' }, { t: 7, do: 'flush', node: 'Limit' }] }));
  const check = run(dir, ['cli.js', 'check', file], env);
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(check.stdout.split('\n').filter((line) => line.startsWith('- ')), [
    '- Event slow at 6 s has no effect on "Index" (kbindex).',
    '- Event flush at 7 s has no effect on "Limit" (promptlimit).',
    '- Dropped 1 edges due to missing nodes, cycles or disallowed connections',
    '- Traffic cannot reach these nodes: "Backend".',
    '- Agent "Agent" calls only tools and has no model to call. Requests will fail with no upstream.',
  ]);
  const basis = (set) => {
    const r = run(dir, ['cli.js', 'run', file, '--seeds', '1', '--duration', '20', '--warmup', '0', '--set', set, '--json'], env);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).basis;
  };
  assert.deepEqual(['Index.ms=10', 'Index.ms=40', 'Index.queueMax=10', 'Limit.maxPrompt=10'].map(basis), ['assumed', 'calibrated', 'calibrated', 'calibrated']);
  // The official CLI of the same sources does not include these types and refuses to run the scenario.
  const refused = run(repo, ['cli.js', 'run', file, '--seeds', '1', '--duration', '20', '--warmup', '0', '--json'], env);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /kbindex/);
});

test('the official edition keeps drylay.v1 at every address, a private one keys its drafts by ID and installation', () => {
  const { draftKey } = require('../ui/storage.js');
  for (const href of [OFFICIAL_BASE, 'https://notevskii.tech/drylay/', 'http://127.0.0.1:8080/one/', 'http://127.0.0.1:8080/two/index.html?lang=ru#s=1j.e30', 'file:///Users/a/drylay.html']) {
    assert.equal(draftKey('drylay', href), 'drylay.v1', href);
  }
  const key = (href) => draftKey('acme', href);
  assert.equal(key('http://127.0.0.1:8080/one/'), 'acme.v1:/one/');
  assert.equal(key('http://127.0.0.1:8080/one/index.html?lang=ru#s=1g.x'), 'acme.v1:/one/', 'the page and its folder are one installation');
  assert.equal(key('http://127.0.0.1:8080/one/./x/../'), 'acme.v1:/one/');
  assert.equal(key('http://127.0.0.1:8080/two/'), 'acme.v1:/two/');
  assert.equal(key('https://tools.example/'), 'acme.v1:/');
  // A reverse proxy may mount the page at /one with no trailing slash: that is the folder /one/, not the root.
  assert.equal(key('http://127.0.0.1:8080/one'), 'acme.v1:/one/');
  assert.equal(key('http://127.0.0.1:8080/one?lang=ru#s=1j.e30'), 'acme.v1:/one/');
  assert.equal(key('http://127.0.0.1:8080/two'), 'acme.v1:/two/');
  assert.equal(key('http://127.0.0.1:8080/team/v1.2'), 'acme.v1:/team/v1.2/', 'only an HTML page name is a file');
  // An explicit page file belongs to its folder.
  assert.equal(key('http://127.0.0.1:8080/one/acme.html'), 'acme.v1:/one/');
  assert.equal(key('http://127.0.0.1:8080/one/acme.HTM'), 'acme.v1:/one/');
  assert.equal(draftKey('drylay', 'http://127.0.0.1:8080/one'), 'drylay.v1');
  assert.equal(key('file:///Users/a/acme'), 'acme.v1:file:///Users/a/acme', 'a file keeps its own identity');
  assert.equal(key('file:///Users/a/acme.html'), 'acme.v1:file:///Users/a/acme.html');
  assert.equal(key('file:///Users/a/acme.html?lang=ru#s=1j.e30'), 'acme.v1:file:///Users/a/acme.html');
  assert.notEqual(key('file:///Users/a/acme.html'), key('file:///Users/b/acme.html'));
  assert.notEqual(draftKey('acme-two', 'http://127.0.0.1:8080/one/'), key('http://127.0.0.1:8080/one/'));
});

// Storage can be missing, refuse access or refuse a write. The draft store reports none of that as a crash: reading
// finds no draft, and a failed write throws so the editor can say the draft was not saved.
test('the draft store survives every way storage access can fail', () => {
  const { draftStore } = require('../ui/storage.js');
  const memory = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };
  const ok = memory(), store = draftStore('acme', 'http://h/one/', () => ok);
  assert.equal(store.read(), null);
  store.write('{"graph":1}');
  assert.deepEqual([...ok.m], [['acme.v1:/one/', '{"graph":1}']]);
  assert.equal(store.read(), '{"graph":1}');
  assert.equal(draftStore('acme', 'http://h/two/', () => ok).read(), null, 'another installation does not see the draft');
  const denied = () => { throw Object.assign(new Error('The operation is insecure.'), { name: 'SecurityError' }); };
  for (const [name, storage] of [
    ['storage that cannot be reached', denied],
    ['no storage at all', () => null],
    ['storage that refuses reads and writes', () => ({ getItem: denied, setItem: denied })],
  ]) {
    const s = draftStore('acme', 'http://h/one/', storage);
    assert.equal(s.read(), null, name);
    assert.throws(() => s.write('{}'), Error, name);
  }
  const full = memory();
  full.setItem('acme.v1:/one/', 'kept');
  full.setItem = () => { throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' }); };
  const quota = draftStore('acme', 'http://h/one/', () => full);
  assert.throws(() => quota.write('{}'), /quota/);
  assert.equal(quota.read(), 'kept', 'a refused write leaves the stored draft');
});

test('a link opens where the page runs; from a file only an edition with an address makes one', () => {
  const { linkBase } = require('../ui/share.js');
  assert.equal(linkBase('https://tools.example/one/index.html?lang=ru#s=1j.e30', ''), 'https://tools.example/one/index.html');
  assert.equal(linkBase('http://127.0.0.1:8080/two/?x=1', OFFICIAL_BASE), 'http://127.0.0.1:8080/two/', 'a served page keeps its origin and installation path');
  assert.equal(linkBase('file:///Users/a/drylay.html#s=1j.e30', OFFICIAL_BASE), OFFICIAL_BASE);
  assert.equal(linkBase('file:///Users/a/acme.html', 'https://tools.example/drylay/'), 'https://tools.example/drylay/');
  assert.equal(linkBase('file:///Users/a/acme.html', ''), null);
});
