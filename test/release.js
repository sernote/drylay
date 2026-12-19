'use strict';
// A release: the package metadata npm shows, the notes and publication steps of the version, the issue forms, the
// archive a user installs and the assets a tagged GitHub release gets. Nothing here talks to npm or GitHub.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const SITE = 'https://drylay.tech/'; // rename: keep
// Versions already on npm. A published version is immutable, so the next release needs a new number.
const PUBLISHED = ['0.0.0-stage', '0.1.0', '0.2.0', '0.2.1', '0.2.2', '0.2.3', '0.3.0'];
const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');
const pkg = JSON.parse(read('package.json'));
const [, owner, name] = /github\.com\/([^/]+)\/([^/.]+)\.git$/.exec(pkg.repository.url);
const handoff = () => read('docs/RELEASING.md');
// The product name a person reads: the first heading of both READMEs. The command, package and files stay lowercase.
const PRODUCT = /^# (.+)\n/.exec(read('README.md'))[1];
// The value after a bold label in docs/RELEASING.md, e.g. **Description:** text.
const field = (label) => { const m = new RegExp(`\\*\\*${label}:\\*\\* (.+)`).exec(handoff()); assert.ok(m, `docs/RELEASING.md gives the ${label}`); return m[1].trim(); };

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// The source inputs of the checkout in a clean directory, as a fresh checkout has them.
function checkout(t) {
  const dir = path.join(temp(t), 'src'), skip = new Set(['.git', 'node_modules', 'private']);
  fs.cpSync(repo, dir, { recursive: true, filter: (src) => !skip.has(path.basename(src)) && !['drylay.html', 'edition.js'].includes(path.relative(repo, src)) });
  return dir;
}
const tarList = (tgz) => execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' }).trim().split('\n').map((f) => f.replace(/^package\//, '')).filter((f) => !f.endsWith('/')).sort();
const tarRead = (tgz, file) => execFileSync('tar', ['-xzOf', tgz, 'package/' + file]);
// The READMEs in the archive of a version must not ask the reader to wait for that same version, as the 0.1.1 drafts did
// in English and Russian.
const READMES = ['README.md', 'README.ru.md', 'cases/README.md', 'cases/README.ru.md'];
const waitFor = (version) => [`until ${version} is published`, `пока не вышла версия ${version}`];

test('the package names its author, issue tracker and site from the repository', () => {
  const holder = /^Copyright \(c\) \d{4} (.+)$/m.exec(read('LICENSE'))[1];
  assert.deepEqual(pkg.author, { name: holder, url: `https://github.com/${owner}` });
  assert.deepEqual(pkg.bugs, { url: `https://github.com/${owner}/${name}/issues` });
  assert.equal(pkg.homepage, SITE);
  assert.equal(pkg.license, 'MIT');
});

test('the version is new on npm and has release notes in English and Russian', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(PUBLISHED.includes(pkg.version), false, `${pkg.version} is already on npm and cannot be published again`);
  assert.deepEqual(field('Version').match(/\d+\.\d+\.\d+(?:-stage)?/g).slice(2), PUBLISHED.filter((v) => !v.endsWith('-stage')),
    'release instructions list the same published stable versions as the guard');
  const en = read(`docs/releases/v${pkg.version}.md`), ru = read(`docs/releases/v${pkg.version}.ru.md`);
  assert.equal(en.split('\n')[0], `# ${PRODUCT} ${pkg.version}`);
  assert.equal(ru.split('\n')[0], `# ${PRODUCT} ${pkg.version}`);
  const pinned = (file) => `(https://github.com/${owner}/${name}/blob/v${pkg.version}/docs/releases/${file})`;
  assert.ok(en.includes(pinned(`v${pkg.version}.ru.md`)) && ru.includes(pinned(`v${pkg.version}.md`)), 'each language links the other at the tag');
  for (const notes of [en, ru]) {
    // The notes become the body of the GitHub release, where a relative link does not resolve.
    for (const [, url] of notes.matchAll(/\]\(([^)]+)\)/g)) assert.match(url, /^https:\/\//, `${url} is absolute`);
    assert.ok(notes.includes(`npx ${pkg.name}@${pkg.version}`), 'the notes show how to run this version');
    assert.doesNotMatch(notes, /TODO|TBD|notevskii\.tech/i);
  }
});

test('the keywords cover the repository topics', () => {
  const topics = field('Topics').split(',').map((t) => t.trim().replace(/^`|`$/g, ''));
  assert.ok(topics.length >= 5);
  assert.equal(new Set(pkg.keywords).size, pkg.keywords.length, 'no keyword repeats');
  for (const k of pkg.keywords) assert.match(k, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  for (const topic of topics) assert.ok(pkg.keywords.includes(topic), `keyword ${topic}`);
});

test('the publication steps use the package description, the preview image and the notes of this version', () => {
  assert.equal(field('Description'), pkg.description);
  assert.ok(handoff().includes(`gh repo edit ${owner}/${name} --description "$(node -p "require('./package.json').description")"`), 'the About command reads the package description');
  assert.doesNotMatch(handoff(), /gh repo edit[^\n]*--description "[^$]/, 'no second copy of the description to drift');
  assert.equal(field('Website'), SITE);
  const preview = /`([^`]+\.png)`/.exec(field('Social preview'))[1];
  assert.ok(fs.existsSync(path.join(repo, preview)), `${preview} exists`);
  assert.ok(handoff().includes(`docs/releases/v${pkg.version}.md`), 'the release body comes from the notes of this version');
  assert.ok(handoff().includes(`node scripts/release-assets.js v${pkg.version}`), 'the asset check uses the tag of this version');
});

test('the READMEs, the release steps, the tag and the GitHub release title use one product name', () => {
  assert.equal(PRODUCT, 'Drylay');
  assert.equal(read('README.ru.md').split('\n')[0], `# ${PRODUCT}`);
  assert.equal(handoff().split('\n')[0], `# Releasing ${PRODUCT}`);
  assert.ok(handoff().includes(`git tag -a v${pkg.version} -m "${PRODUCT} ${pkg.version}"`), 'the tag message names the product');
  assert.ok(handoff().includes(`gh release create v${pkg.version} --verify-tag --title "${PRODUCT} ${pkg.version}"`), 'the release title names the product');
});

// Any badge the READMEs show points at an existing workflow, the npm package or this repository, and a static license
// badge names the license of package.json.
test('README badges point at an existing workflow, the npm package and this repository', () => {
  const badges = (text) => [...text.matchAll(/!\[[^\]]*\]\((https:\/\/[^)\s]+)\)/g)].map((m) => m[1]).filter((u) => /badge|shields\.io/.test(u));
  for (const url of [...badges(read('README.md')), ...badges(read('README.ru.md'))]) {
    const workflow = /github\.com\/([^/]+)\/([^/]+)\/actions\/workflows\/([^/]+)\/badge\.svg/.exec(url);
    if (workflow) {
      assert.deepEqual(workflow.slice(1, 3), [owner, name], url);
      assert.ok(fs.existsSync(path.join(repo, '.github/workflows', workflow[3])), url);
      continue;
    }
    const npm = /img\.shields\.io\/npm\/[a-z]+\/(.+?)(?:\?|$)/.exec(url);
    if (npm) { assert.equal(decodeURIComponent(npm[1]), pkg.name, url); continue; }
    const fixed = /img\.shields\.io\/badge\/([^-]+)-([^-]+)-[\w]+(?:\.svg)?$/.exec(url);
    if (fixed) {
      if (fixed[1].toLowerCase() === 'license') assert.equal(decodeURIComponent(fixed[2]), pkg.license, url);
      continue;
    }
    const gh = /img\.shields\.io\/github\/[a-z-]+\/([^/]+)\/([^/?]+)/.exec(url);
    assert.ok(gh, `${url} is a workflow, npm, static or GitHub badge`);
    assert.deepEqual(gh.slice(1, 3), [owner, name], url);
  }
});

test('issue forms ask for what a report needs and the chooser links the docs', () => {
  const dir = path.join(repo, '.github/ISSUE_TEMPLATE');
  const forms = fs.readdirSync(dir).filter((f) => f.endsWith('.yml') && f !== 'config.yml').sort();
  assert.deepEqual(forms, ['bug.yml', 'case.yml', 'feature.yml']);
  for (const form of forms) {
    const text = fs.readFileSync(path.join(dir, form), 'utf8');
    assert.match(text, /^name: \S/m, form);
    assert.match(text, /^description: \S/m, form);
    assert.match(text, /^body:\n/m, form);
    assert.match(text, /required: true/, `${form} has a required field`);
    assert.doesNotMatch(text, /\t/, `${form} indents with spaces`);
    const ids = [...text.matchAll(/^ {4}id: ([\w-]+)$/gm)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, `${form} field IDs are unique`);
  }
  const bug = fs.readFileSync(path.join(dir, 'bug.yml'), 'utf8');
  for (const id of ['version', 'surface', 'steps', 'expected', 'actual']) assert.match(bug, new RegExp(`id: ${id}\\n`), `the bug form asks for ${id}`);
  const config = fs.readFileSync(path.join(dir, 'config.yml'), 'utf8');
  assert.match(config, /^blank_issues_enabled: (true|false)$/m);
  for (const url of [...config.matchAll(/url: (\S+)/g)].map((m) => m[1])) {
    const local = new RegExp(`^https://github\\.com/${owner}/${name}/blob/main/(.+)$`).exec(url);
    if (local) assert.ok(fs.existsSync(path.join(repo, local[1])), `${url} exists in the repository`);
    else assert.equal(url, SITE);
  }
});

// The archive a user installs: every tracked file of the packaged paths, the generated page and edition, and nothing
// else. Its READMEs do not wait for its own version. Installed offline outside the checkout, its CLI prints the schema
// references the archive ships.
test('the archive installed offline elsewhere ships the tracked distribution and matching schema references', (t) => {
  const src = checkout(t), out = temp(t), project = path.join(out, 'project'), elsewhere = path.join(out, 'elsewhere');
  const [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', out], { cwd: src, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  assert.equal(path.basename(filename), `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`);
  const tgz = path.join(out, path.basename(filename)), shipped = tarList(tgz);
  const tracked = execFileSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' }).trim().split('\n');
  const packaged = (f) => pkg.files.some((entry) => (entry.endsWith('/') ? f.startsWith(entry)
    : new RegExp('^' + entry.split('*').map((s) => s.replace(/[.+^$()|\\]/g, '\\$&')).join('[^/]*') + '$').test(f)));
  const want = [...new Set([...tracked.filter(packaged), 'README.md', 'LICENSE', 'package.json', 'drylay.html', 'edition.js'])].sort();
  assert.deepEqual(shipped, want);
  // The READMEs in the archive link the glossary, so the archive carries it in both languages.
  for (const file of ['docs/REVIEW.md', 'docs/REVIEW.ru.md', 'review/portable.js', 'review/report.js', 'experiments/review.js']) {
    assert.ok(shipped.includes(file), file + ' must ship with the review command');
  }
  assert.ok(shipped.includes('docs/GLOSSARY.md'), 'the archive ships docs/GLOSSARY.md');
  assert.ok(shipped.includes('docs/GLOSSARY.ru.md'), 'the archive ships docs/GLOSSARY.ru.md');
  for (const prefix of ['test/', 'private/', 'ui/', 'scripts/', '.github/', 'docs/social-preview', 'docs/showreel', 'docs/screenshot']) {
    assert.equal(shipped.some((f) => f.startsWith(prefix)), false, `the archive leaves out ${prefix}`);
  }
  for (const file of READMES) {
    const text = tarRead(tgz, file).toString('utf8').toLowerCase();
    for (const phrase of waitFor(pkg.version)) assert.equal(text.includes(phrase), false, `${file} in the archive says “${phrase}”`);
  }
  fs.mkdirSync(project); fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(project, 'package.json'), '{"private":true}\n');
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', tgz], { cwd: project, stdio: 'ignore' });
  const installed = path.join(project, 'node_modules', ...pkg.name.split('/'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8')).version, pkg.version);
  // The shipped reference names the CLI as from the root of a checkout, node cli.js; the installed CLI names itself by
  // the command its package installs, everywhere the reference writes node cli.js (cli/program.js).
  const [command] = Object.keys(pkg.bin);
  for (const [lang, file] of [['en', 'docs/SCHEMA.md'], ['ru', 'docs/SCHEMA.ru.md']]) {
    const r = spawnSync(path.join(project, 'node_modules', '.bin', command), ['schema'], { cwd: elsewhere, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
    assert.equal(r.status, 0, r.stderr);
    const shipped = fs.readFileSync(path.join(installed, file), 'utf8');
    assert.equal(shipped, read(file), `${file} in the archive matches the checkout`);
    assert.ok(shipped.includes('node cli.js '), `${file} shows a command line`);
    assert.equal(r.stdout, shipped.split('node cli.js').join(command), `${file} in the archive matches the installed CLI under its installed command`);
  }
});

// A published GitHub release gets the page and the npm archive only when its tag names the version in package.json.
test('release assets are made only for the tag of the package version', (t) => {
  const src = checkout(t), script = path.join(src, 'scripts', 'release-assets.js');
  const assets = (tag, dir) => spawnSync(process.execPath, [script, tag, dir], { cwd: src, encoding: 'utf8' });
  const wrong = path.join(temp(t), 'downloads');
  for (const tag of ['v0.1.0', pkg.version, `v${pkg.version}-rc.1`, '']) {
    const r = assets(tag, wrong);
    assert.equal(r.status, tag === '' ? 2 : 1, `${tag}: ${r.stderr}`);
    if (tag) assert.match(r.stderr, new RegExp(`v${pkg.version.replace(/\./g, '\\.')}`), 'the error names the expected tag');
    assert.equal(fs.existsSync(wrong), false, 'nothing is written for a wrong tag');
  }
  const dir = path.join(temp(t), 'downloads');
  const r = assets(`v${pkg.version}`, dir);
  assert.equal(r.status, 0, r.stderr);
  const tgz = `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`;
  assert.deepEqual(fs.readdirSync(dir).sort(), ['drylay.html', tgz]);
  assert.ok(tarRead(path.join(dir, tgz), 'drylay.html').equals(fs.readFileSync(path.join(dir, 'drylay.html'))), 'the download and the archive carry the same page');
  assert.equal(JSON.parse(tarRead(path.join(dir, tgz), 'package.json')).version, pkg.version);
  assert.equal(spawnSync(process.execPath, ['build.js', '--check'], { cwd: src }).status, 0, 'the page is the current official build');
  assert.match(r.stdout, new RegExp(`drylay\\.html[\\s\\S]*${tgz.replace(/[.]/g, '\\.')}`));
});

test('the release workflow attaches assets only through the tag check', () => {
  const ci = read('.github/workflows/ci.yml');
  const step = /- name: Pack release downloads\n(?: {8}.*\n)+/.exec(ci);
  assert.ok(step, 'the workflow packs release downloads');
  assert.match(step[0], /TAG: \$\{\{ github\.event\.release\.tag_name \}\}/);
  assert.match(step[0], /node scripts\/release-assets\.js "\$TAG" downloads/);
  assert.doesNotMatch(step[0], /npm pack|cp drylay\.html/, 'assets come only from the checked script');
});
