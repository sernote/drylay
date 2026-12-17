'use strict';
// The standalone page is composed from local CommonJS modules by build.js. These checks pin the small module format
// it accepts, how the page loads those modules, the failure path of a broken build and the packed CLI.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { bundle } = require('../build.js');

const repo = path.join(__dirname, '..');
test('the self-contained editor with bundled cases fits the 640 KiB release budget', () => {
  const bytes = Buffer.byteLength(require('../build.js').generate(repo)['drylay.html']);
  assert.ok(bytes <= 640 * 1024, `drylay.html: ${bytes} bytes, budget 655360 bytes`);
});
const temp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-build-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
// Files are relative to <dir>/root. A key starting with ../ lands next to the root, outside it.
function tree(t, files) {
  const root = path.join(temp(t), 'root');
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}
// Values logged inside the sandbox come from its own realm; JSON gives comparable copies.
const run = (code) => { const log = []; vm.runInNewContext(code, { log }); return JSON.parse(JSON.stringify(log)); };

test('two branches that reach one module by different relative paths share one instance initialized once', (t) => {
  const root = tree(t, {
    'main.js': "const left = require('./a/left.js');\nconst right = require('./b/deep/right.js');\nlog.push(['same', left === right]);\n",
    'a/left.js': "module.exports = require('../shared/counter.js');\n",
    'b/deep/right.js': "module.exports = require('../../shared/counter.js');\n",
    'shared/counter.js': "log.push(['init']);\nmodule.exports = { n: 0 };\n",
    'unused.js': "log.push(['unused']);\n",
  });
  const code = bundle('main.js', root);
  assert.deepEqual(run(code), [['init'], ['same', true]]);
  assert.equal(code.includes('unused'), false, 'only modules reachable from the entry are included');
  assert.equal(bundle('main.js', root), code, 'the output is deterministic');
});

test('a cycle sees the partial exports of a module that is still loading, and each module runs once', (t) => {
  const root = tree(t, {
    'a.js': "log.push('a start');\nexports.early = 1;\nconst b = require('./b.js');\nexports.late = 2;\nlog.push('a sees b ' + b.seen);\n",
    'b.js': "log.push('b start');\nconst a = require('./a.js');\nexports.seen = [a.early, a.late].join('/');\n",
  });
  assert.deepEqual(run(bundle('a.js', root)), ['a start', 'b start', 'a sees b 1/']);
});

// As in Node, a module whose initialization throws is forgotten, so a later require runs it again.
test('a module that throws while it initializes runs again on the next require', (t) => {
  const root = tree(t, {
    'main.js': "globalThis.tries = 0;\nlet out;\ntry { out = require('./flaky.js'); } catch { out = require('./flaky.js'); }\nlog.push({ tries: globalThis.tries, out });\n",
    'flaky.js': "globalThis.tries++;\nif (globalThis.tries === 1) throw new Error('not yet');\nmodule.exports = 'ready';\n",
  });
  assert.deepEqual(run(bundle('main.js', root)), [{ tries: 2, out: 'ready' }]);
});

test('the page runtime has no eval, network loading or file system access', (t) => {
  const root = tree(t, { 'main.js': "require('./x.js');\n", 'x.js': "log.push(typeof module + ' ' + typeof exports);\n" });
  const code = bundle('main.js', root);
  assert.deepEqual(run(code), ['object object']);
  assert.doesNotMatch(code, /\beval\b|new Function|import\(|fetch\(|XMLHttpRequest|readFile|process\./);
});

for (const [name, files, problem] of [
  ['an unresolved path', { 'main.js': "require('./ui/missing.js');\n" }, /main\.js.*\.\/ui\/missing\.js/],
  ['a path that leaves the root', { 'main.js': "require('./ui/x.js');\n", 'ui/x.js': "require('../../outside.js');\n", '../outside.js': '' }, /ui\/x\.js.*\.\.\/\.\.\/outside\.js/],
  ['a Node built-in in the page', { 'main.js': "require('./ui/x.js');\n", 'ui/x.js': "const fs = require('fs');\n" }, /ui\/x\.js.*'fs'/],
  ['a node: import in the page', { 'main.js': "require('node:path');\n" }, /main\.js.*node:path/],
  ['a dynamic require', { 'main.js': "const name = './x.js';\nrequire(name);\n", 'x.js': '' }, /main\.js.*require\(name\)/],
  ['a module without the .js extension', { 'main.js': "require('./x');\n", 'x': '' }, /main\.js.*\.\/x\b/],
]) {
  test(`${name} fails the build and names the module`, (t) => {
    assert.throws(() => bundle('main.js', tree(t, files)), (e) => { assert.match(e.message, problem); return true; });
  });
}

// Only a call of require itself is an import. The word in prose, labels, documentation and patterns is ordinary text.
test('the word require in comments, strings, templates and patterns is not an import', (t) => {
  const root = tree(t, {
    'main.js': [
      '// All providers require a declared unit.',
      "/* Example: const x = require('./missing.js'); */",
      "/**\n * @example\n * const share = require('./doc/share.js');\n */",
      "const label = 'I require a unit', other = \"require(name)\";",
      'const note = `needs require(${label.length}) and ${`require(${"x"})`}`;',
      'const pattern = /require\\(\\s*name\\s*\\)/g, ratio = 4 / 2 / 1;',
      'const tool = { require: (spec) => spec };',
      'const dep = require /* the counter */ ( // why',
      "  './x.js' ) ;",
      'const inner = `${require("./y.js").name}`;',
      'log.push(label, other, note, pattern.test(other), ratio, tool.require(label), dep.name, inner);',
      'const enabled = true;',
      "if (enabled) /require\\(/.test(other) && log.push(require('./z.js').name);",
      "for (const word of ['require']) /require/.test(word) && log.push(require('./w.js').name);",
      "while (!enabled) /require(x)/g.exec(label);",
      "log.push(require('./y.js') === require('./y.js'));",
    ].join('\n'),
    'x.js': "exports.name = 'x';\n",
    'y.js': "exports.name = 'y';\n",
    'z.js': "exports.name = 'z';\n",
    'w.js': "exports.name = 'w';\n",
  });
  assert.deepEqual(run(bundle('main.js', root)), ['I require a unit', 'require(name)', 'needs require(16) and require(x)', true, 2, 'I require a unit', 'x', 'y', 'z', 'w', true]);
});

test('bundling strips JS comments while preserving line numbers, ASI, token boundaries, strings, templates and regexes', (t) => {
  const srcLines = [
    '// leading comment UNIQUE_LINE_COMMENT',
    '/* block comment',
    '   UNIQUE_BLOCK_COMMENT */',
    'function asi() { return /*\n  newline triggers ASI\n*/ 42; }',
    'function asiUnicode() { return /*\u2028*/ 42; }',
    'function inlineBlock() { return/*same-line*/42; }',
    'const a = 2, b = 3, numStr = 1/*space before dot*/.toString();',
    'const sum = a+/*not ++*/+b, diff = b-/*not --*/-a;',
    "const s1 = '// keep single', s2 = \"/* keep double */\";",
    'const tpl = `// keep tpl ${/* strip inner */ "/* inner */"} /* tail */`;',
    'const re = /https?:\\/\\/[^/*]+/;',
    'log.push(asi(), asiUnicode(), inlineBlock(), numStr, sum, diff, s1, s2, tpl, re.test("https://example.com"));',
    '// trailing comment without newline UNIQUE_EOF_COMMENT',
  ];
  const root = tree(t, { 'main.js': srcLines.join('\r\n') });
  const code = bundle('main.js', root);
  assert.equal(code.includes('UNIQUE_LINE_COMMENT'), false, 'line comments are stripped');
  assert.equal(code.includes('UNIQUE_BLOCK_COMMENT'), false, 'block comments are stripped');
  assert.equal(code.includes('UNIQUE_EOF_COMMENT'), false, 'EOF line comments are stripped');
  assert.equal(code.includes('strip inner'), false, 'comments inside template expressions are stripped');
  assert.deepEqual(run(code), [null, null, 42, '1', 5, 5, '// keep single', '/* keep double */', '// keep tpl /* inner */ /* tail */', true]);
  // Line count inside the bundled factory matches the source file line count (preserving stack traces).
  const body = /"main\.js": \[\{\}, function \(require, module, exports\) \{\n([\s\S]*?)\n\}\]/.exec(code)[1];
  assert.equal(body.split('\n').length, srcLines.join('\n').split(/\r\n|[\r\n\u2028\u2029]/).length, 'source line count is preserved');
  // Invalid syntax after stripping fails the build at compile time rather than shipping broken JS.
  const broken = tree(t, { 'main.js': 'const x = (;\n' });
  assert.throws(() => bundle('main.js', broken), /main\.js: invalid JavaScript/);
});

// A spread is an operator, not a member access: ...require('./x.js') imports x.js, while a.require and a?.require
// stay properties. The page must see the same values Node does.
test('a spread require is an import and a member require is not, with the values Node gives', (t) => {
  const root = tree(t, {
    'main.js': [
      "const tool = { require: (spec) => 'property ' + spec }, none = null;",
      "const merged = { ...require('./base.js'), id: 'recorded-client' };",
      "const list = [...require('./list.js'), ... /* spaced */ require('./list.js')];",
      "const top = Math.max(...require('./list.js'));",
      "log.push(merged, list, top, tool.require('./missing.js'), tool?.require('./missing.js'), none?.require('./missing.js') ?? 'none', tool.require?.('./missing.js'));",
    ].join('\n'),
    'base.js': "module.exports = { id: 'source', label: ['Source', 'Источник'] };\n",
    'list.js': 'module.exports = [3, 1, 2];\n',
  });
  const node = require('node:child_process').spawnSync(process.execPath, ['-e', 'globalThis.log = []; require(process.argv[1]); console.log(JSON.stringify(log));', path.join(root, 'main.js')], { encoding: 'utf8' });
  assert.equal(node.status, 0, node.stderr);
  const expected = JSON.parse(node.stdout);
  assert.deepEqual(expected[0], { id: 'recorded-client', label: ['Source', 'Источник'] }, 'the fixture means what it says in Node');
  assert.deepEqual(run(bundle('main.js', root)), expected);
});

for (const [name, source, problem] of [
  ['a variable path behind a comment', "require(/* the module */ name);\n", /main\.js:1.*require\(\/\* the module \*\/ name\)/],
  ['a computed path', "require('./x' + '.js');\n", /main\.js:1.*require\('\.\/x' \+/],
  ['a template path', 'require(`./x.js`);\n', /main\.js:1.*require\(`\.\/x\.js`\)/],
  ['a require inside a template expression', 'const a = 1;\nconst s = `${require(a)}`;\n', /main\.js:2.*require\(a\)/],
  ['require passed as a value', "const load = require;\nload('./x.js');\n", /main\.js:1.*require;/],
  ['an unterminated comment', "/* require('./x.js')\n", /main\.js.*unterminated/],
]) {
  test(`${name} fails the build and names the module`, (t) => {
    const root = tree(t, { 'main.js': source, 'x.js': '' });
    assert.throws(() => bundle('main.js', root), (e) => { assert.match(e.message, problem); return true; });
  });
}

// Keys come from the real file inside the real root: a link or alias cannot read another tree or load a module twice.
test('links inside the root resolve to the one module they point to, and the root may itself be reached by a link', (t) => {
  const real = tree(t, {
    'main.js': "const a = require('./link.js');\nconst b = require('./shared/counter.js');\nconst c = require('./alias/counter.js');\nlog.push(a === b && b === c);\n",
    'shared/counter.js': "log.push('init');\nmodule.exports = {};\n",
  });
  fs.symlinkSync('shared/counter.js', path.join(real, 'link.js'));
  fs.symlinkSync('shared', path.join(real, 'alias'));
  const linked = path.join(path.dirname(real), 'linked-root');
  fs.symlinkSync(real, linked);
  const code = bundle('main.js', linked);
  assert.deepEqual(run(code), ['init', true]);
});

for (const [name, files, setup, problem] of [
  ['a file link that leaves the root', { 'main.js': "require('./x.js');\n", '../outside.js': '' },
    (root) => fs.symlinkSync('../outside.js', path.join(root, 'x.js')), /main\.js.*'\.\/x\.js' is outside the build root/],
  ['a directory link that leaves the root', { 'main.js': "require('./lib/x.js');\n", '../far/x.js': '' },
    (root) => fs.symlinkSync('../far', path.join(root, 'lib')), /main\.js.*'\.\/lib\/x\.js' is outside the build root/],
  ['an entry link that leaves the root', { '../outside.js': '' },
    (root) => fs.symlinkSync('../outside.js', path.join(root, 'main.js')), /main\.js.*outside the build root/],
]) {
  test(`${name} fails the build and names the module`, (t) => {
    const root = tree(t, files);
    fs.mkdirSync(root, { recursive: true });
    setup(root);
    assert.throws(() => bundle('main.js', root), (e) => { assert.match(e.message, problem); return true; });
  });
}

// The bundle goes inside an inline <script> of drylay.html. A module that spells out a closing script tag or an HTML
// comment opener would end or garble that script, so it is rejected; the escaped spelling keeps the same text.
test('a label spelled with an escaped closing script tag keeps its text in the page', (t) => {
  const root = tree(t, { 'main.js': "log.push('I require a unit <\\/script> \\x3C!--', /<\\/script>/.test('a<' + '/script>'));\n" });
  assert.deepEqual(run(bundle('main.js', root)), ['I require a unit </script> <!--', true]);
});

for (const [name, source, problem] of [
  ['a closing script tag in a label', "const a = 1;\nconst label = 'I require a unit </script>';\n", /main\.js:2: .*<\/script.*inline <script>.*<\\\/script/],
  ['a closing script tag in capitals', '// see </SCRIPT >\n', /main\.js:1: .*<\/SCRIPT/],
  ['an HTML comment opener in a comment', '/* <!-- */\n', /main\.js:1: .*<!--.*\\x3C!--/],
]) {
  test(`${name} fails the build and names the module`, (t) => {
    assert.throws(() => bundle('main.js', tree(t, { 'main.js': source })), (e) => { assert.match(e.message, problem); return true; });
  });
}

// Copy every source input of the checkout into a clean directory, as a fresh checkout or a git archive would have it.
// Version control data, installed packages and the private folder are not inputs.
function checkout(t) {
  const dir = temp(t), skip = new Set(['.git', 'node_modules', 'private']);
  fs.cpSync(repo, dir, { recursive: true, filter: (src) => !skip.has(path.basename(src)) && !['drylay.html', 'edition.js'].includes(path.relative(repo, src)) });
  return dir;
}
const build = (dir) => require('node:child_process').spawnSync(process.execPath, ['build.js'], { cwd: dir, encoding: 'utf8' });

for (const [name, line, problem] of [
  ['a missing module', "\nrequire('./missing.js');\n", /ui\/ui\.js.*\.\/missing\.js/],
  ['a label with a closing script tag', "\nconst label = 'I require a unit </script>';\n", /ui\/ui\.js:\d+: .*<\/script/],
]) {
  test(`${name} stops the build before drylay.html is written`, (t) => {
    const dir = checkout(t), page = path.join(dir, 'drylay.html');
    fs.writeFileSync(page, 'previous page');
    fs.appendFileSync(path.join(dir, 'ui/ui.js'), line);
    const r = build(dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, problem);
    assert.equal(fs.readFileSync(page, 'utf8'), 'previous page');
  });
}

// The published archive, unpacked outside the checkout and run from an unrelated directory, answers like the checkout.
test('the packed CLI runs from another directory and matches the checkout', (t) => {
  const { execFileSync } = require('node:child_process');
  const dir = temp(t), cwd = path.join(dir, 'elsewhere');
  fs.mkdirSync(cwd);
  const [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', dir], { cwd: checkout(t), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  execFileSync('tar', ['-xzf', path.join(dir, path.basename(filename)), '-C', dir], { stdio: 'ignore' });
  const pkg = path.join(dir, 'package'), env = { ...process.env, DRYLAY_LANG: 'en' };
  const cli = (root, at, ...args) => execFileSync(process.execPath, [path.join(root, 'cli.js'), ...args], { cwd: at, encoding: 'utf8', env });
  assert.ok(fs.existsSync(path.join(pkg, 'drylay.html')), 'the archive carries the standalone page');
  assert.equal(cli(pkg, cwd, 'schema'), cli(repo, repo, 'schema'));
  const run = ['--duration', '120', '--warmup', '0', '--seed', '1', '--seeds', '1', '--json'];
  const packed = JSON.parse(cli(pkg, cwd, 'run', path.join(pkg, 'scenarios/gateway.json'), ...run));
  const local = JSON.parse(cli(repo, repo, 'run', 'scenarios/gateway.json', ...run));
  assert.equal(packed.scenario, path.join(pkg, 'scenarios/gateway.json'));
  assert.equal(packed.mean.arr, 891);
  assert.deepEqual({ ...packed, scenario: local.scenario }, local);
  assert.equal(JSON.parse(cli(pkg, cwd, 'run', path.join(pkg, 'scenarios/replay.json'), ...run)).mean.arr, 313, 'a scenario reads its trace beside itself');
  assert.deepEqual(JSON.parse(cli(pkg, cwd, 'case', 'run', 'timestamp-in-prompt', '--json')), JSON.parse(cli(repo, repo, 'case', 'run', 'timestamp-in-prompt', '--json')));
});
