'use strict';
// A release: the package metadata npm shows, the notes of the version, the archive a user installs and the assets a
// tagged GitHub release gets. Nothing here talks to npm or GitHub.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const SITE = 'https://drylay.tech/'; // rename: keep
// Versions already on npm. A published version is immutable, so the next release needs a new number.
const PUBLISHED = ['0.0.0-stage', '0.1.0'];
const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');
const pkg = JSON.parse(read('package.json'));
const [, owner, name] = /github\.com\/([^/]+)\/([^/.]+)\.git$/.exec(pkg.repository.url);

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
  const en = read(`docs/releases/v${pkg.version}.md`), ru = read(`docs/releases/v${pkg.version}.ru.md`);
  assert.equal(en.split('\n')[0], `# drylay ${pkg.version}`);
  assert.equal(ru.split('\n')[0], `# drylay ${pkg.version}`);
  const pinned = (file) => `(https://github.com/${owner}/${name}/blob/v${pkg.version}/docs/releases/${file})`;
  assert.ok(en.includes(pinned(`v${pkg.version}.ru.md`)) && ru.includes(pinned(`v${pkg.version}.md`)), 'each language links the other at the tag');
  for (const notes of [en, ru]) {
    // The notes become the body of the GitHub release, where a relative link does not resolve.
    for (const [, url] of notes.matchAll(/\]\(([^)]+)\)/g)) assert.match(url, /^https:\/\//, `${url} is absolute`);
    assert.ok(notes.includes(`npx ${pkg.name}@${pkg.version}`), 'the notes show how to run this version');
    assert.doesNotMatch(notes, /TODO|TBD|notevskii\.tech/i);
  }
});

// The archive a user installs: every tracked file of the packaged paths, the generated page and edition, and nothing
// else. Installed offline outside the checkout, its CLI prints the schema references the archive ships.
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
  for (const prefix of ['test/', 'private/', 'ui/', 'scripts/', '.github/', 'docs/social-preview', 'docs/showreel', 'docs/screenshot']) {
    assert.equal(shipped.some((f) => f.startsWith(prefix)), false, `the archive leaves out ${prefix}`);
  }
  fs.mkdirSync(project); fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(project, 'package.json'), '{"private":true}\n');
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', tgz], { cwd: project, stdio: 'ignore' });
  const installed = path.join(project, 'node_modules', ...pkg.name.split('/'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8')).version, pkg.version);
  for (const [lang, file] of [['en', 'docs/SCHEMA.md'], ['ru', 'docs/SCHEMA.ru.md']]) {
    const r = spawnSync(path.join(project, 'node_modules', '.bin', 'drylay'), ['schema'], { cwd: elsewhere, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, fs.readFileSync(path.join(installed, file), 'utf8'), `${file} in the archive matches the installed CLI`);
    assert.equal(r.stdout, read(file), `${file} in the archive matches the checkout`);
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
