#!/usr/bin/env node
'use strict';
// The evidence bundle CI keeps for every checked revision: the npm archive of the package, a replayable agent-v1 recipe
// with exactly the inputs it allows, and a scale measurement with its inputs, report and environment.
//
//   node scripts/ci-evidence.js make [--base <commit-ish>] [--only <axis-or-id>,...] [--browser] --out <new-directory>
//   node scripts/ci-evidence.js verify <directory>
//
// The base defaults to the first commit on the first-parent history of HEAD. The scale gate also checks fixed output hashes.
//
// make, from this checkout:
//   package/<file>.tgz     npm pack of the package under its published name;
//   recipe/answer.json     the agent-v1 answer of that archive installed in a new folder, for scenarios/gateway.json;
//   recipe/inputs/...      the input files the recipe names, byte for byte, by their recipe paths;
//   scale/                 node test/scale.js --base <base> --candidate HEAD [--only ...] [--browser] --out scale;
//   evidence.json          the revision, the archive and its SHA-256, the recipe inputs and the scale command;
//   SHA256SUMS             written last, every other file in the format of sha256sum -c.
// Without --only the scale run measures every axis; with it the bundle is a representative run and says which one.
//
// verify: every file matches SHA256SUMS and every file is listed; the archive has the recorded SHA-256; installed with
// npm offline in a new folder it names the build of the answer; another new folder holding only the recipe inputs
// replays the recipe argv with it and gets the same recipe and result; the scale folder matches its own SHA256SUMS and
// measured the revision of the bundle.
// Exit 0: made or verified; 1: a check failed; 2: usage error.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const SCENARIO = { from: 'scenarios/gateway.json', ref: 'gateway.json' };
const RUN = ['--seed', '1', '--seeds', '1', '--duration', '120', '--warmup', '0', '--format', 'agent-v1'];
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

class Refusal extends Error {}
const usage = (message) => {
  console.error(`ci-evidence: ${message}\nUsage: node scripts/ci-evidence.js make [--base <commit-ish>] [--only <axis-or-id>,...] [--browser] --out <new-directory>\n       node scripts/ci-evidence.js verify <directory>`);
  process.exit(2);
};

const temps = [];
const temp = (name) => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `drylay-evidence-${name}-`))); temps.push(dir); return dir; };
const walk = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
  const r = rel ? `${rel}/${e.name}` : e.name;
  return e.isDirectory() ? walk(dir, r) : [r];
}).sort();
const checksums = (dir) => walk(dir).filter((rel) => rel !== 'SHA256SUMS').map((rel) => `${sha256(fs.readFileSync(path.join(dir, rel)))}  ${rel}\n`).join('');
// A path the recipe names, kept inside the folder it is restored into.
const inside = (dir, ref) => {
  const file = path.resolve(dir, ...String(ref).split('/'));
  if (!file.startsWith(dir + path.sep)) throw new Refusal(`the recipe input ${ref} lies outside its folder`);
  return file;
};

// The archive installed by npm, offline, in a new folder: {dir, cli}, cli being the file bin drylay points to.
function install(archive, name, version, who) {
  const dir = temp(who);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: who, private: true }) + '\n');
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', archive], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const pkg = require.resolve(`${name}/package.json`, { paths: [dir] }), meta = JSON.parse(fs.readFileSync(pkg, 'utf8'));
  if (meta.name !== name || meta.version !== version) throw new Refusal(`the installed package is ${meta.name}@${meta.version}, not ${name}@${version}`);
  const cli = fs.realpathSync(path.join(dir, 'node_modules', '.bin', 'drylay'));
  if (!cli.startsWith(fs.realpathSync(path.dirname(pkg)) + path.sep)) throw new Refusal('bin drylay does not belong to the installed package');
  return { dir, cli, edition: require(path.join(path.dirname(pkg), 'edition.js')) };
}
// drylay of the installed package, run in cwd: a folder apart from the install, so no input can replace its files.
const drylay = (who, cwd, argv) => {
  const r = spawnSync(process.execPath, [who.cli, ...argv], { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Refusal(`drylay ${argv.join(' ')} exited with ${r.status}: ${String(r.stderr).slice(-2000)}`);
  return JSON.parse(r.stdout);
};

function make(opt) {
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
  try { fs.mkdirSync(opt.out); }
  catch (e) { if (e.code === 'EEXIST') usage(`${opt.out} already exists: --out must name a new directory`); throw e; }
  const out = fs.realpathSync(opt.out);
  let done = false;
  try {
    // The package, packed from this checkout.
    const packDir = path.join(out, 'package');
    fs.mkdirSync(packDir);
    const [meta] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', packDir], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    const archive = path.join(packDir, meta.filename);
    const pkg = { file: `package/${meta.filename}`, name: meta.name, version: meta.version, sha256: sha256(fs.readFileSync(archive)) };

    // The recipe, answered by the installed archive in a new folder that holds only its input.
    const engineer = install(archive, pkg.name, pkg.version, 'make'), work = temp('recipe');
    fs.copyFileSync(path.join(repo, SCENARIO.from), path.join(work, SCENARIO.ref));
    const answer = drylay(engineer, work, ['run', SCENARIO.ref, ...RUN]);
    if (answer.status !== 'ok') throw new Refusal(`the recipe answered ${answer.status}`);
    fs.mkdirSync(path.join(out, 'recipe', 'inputs'), { recursive: true });
    fs.writeFileSync(path.join(out, 'recipe', 'answer.json'), JSON.stringify(answer, null, 1) + '\n');
    for (const i of answer.recipe.inputs) {
      const file = inside(path.join(out, 'recipe', 'inputs'), i.ref);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(inside(work, i.ref), file);
      if (sha256(fs.readFileSync(file)) !== i.sha256) throw new Refusal(`${i.ref} is not the input the recipe names`);
    }

    // The scale measurement of this revision against the base.
    const scaleArgs = ['--base', opt.base, '--candidate', head, ...(opt.only ? ['--only', opt.only] : []), ...(opt.browser ? ['--browser'] : []), '--out', path.join(out, 'scale')];
    const scale = spawnSync(process.execPath, [path.join(repo, 'test', 'scale.js'), ...scaleArgs], { cwd: repo, stdio: ['ignore', 2, 'inherit'] });
    if (scale.status !== 0) throw new Refusal(`test/scale.js exited with ${scale.status}`);
    const report = JSON.parse(fs.readFileSync(path.join(out, 'scale', 'scale-report.json'), 'utf8'));

    const manifest = {
      v: 1, revision: head, package: pkg,
      recipe: { answer: 'recipe/answer.json', inputs: answer.recipe.inputs.map((i) => ({ ref: i.ref, sha256: i.sha256 })), argv: answer.recipe.argv },
      scale: { dir: 'scale', only: opt.only || null, browser: !!opt.browser, command: report.recipe.command },
      verify: 'node scripts/ci-evidence.js verify <directory>',
    };
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(manifest, null, 1) + '\n');
    fs.writeFileSync(path.join(out, 'SHA256SUMS'), checksums(out));
    done = true;
    console.log(`evidence of ${head}: ${pkg.file} (${pkg.sha256}), recipe ${manifest.recipe.argv.join(' ')}, scale ${manifest.scale.only ? `--only ${manifest.scale.only}` : 'every axis'}`);
  } finally {
    if (!done) fs.rmSync(out, { recursive: true, force: true });
  }
}

// Every file of dir is listed in its SHA256SUMS with its digest, and nothing else is there.
function checkSums(dir, label) {
  const list = path.join(dir, 'SHA256SUMS');
  if (!fs.existsSync(list)) throw new Refusal(`${label}SHA256SUMS is missing: the bundle is incomplete`);
  const listed = new Map(fs.readFileSync(list, 'utf8').split('\n').filter(Boolean).map((line) => {
    const m = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(line);
    if (!m) throw new Refusal(`${label}SHA256SUMS has a malformed line: ${line}`);
    return [m[2], m[1]];
  }));
  for (const rel of walk(dir).filter((rel) => rel !== 'SHA256SUMS')) {
    if (!listed.has(rel)) throw new Refusal(`a file is not listed in ${label}SHA256SUMS: ${label}${rel}`);
    if (sha256(fs.readFileSync(path.join(dir, rel))) !== listed.get(rel)) throw new Refusal(`checksum mismatch: ${label}${rel}`);
    listed.delete(rel);
  }
  if (listed.size) throw new Refusal(`listed in ${label}SHA256SUMS but missing: ${[...listed.keys()].map((rel) => label + rel).join(', ')}`);
}

function verify(dir) {
  dir = fs.realpathSync(dir);
  checkSums(dir, '');
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'evidence.json'), 'utf8'));
  if (manifest.v !== 1) throw new Refusal(`unsupported evidence.json version ${manifest.v}`);

  // The archive is the recorded one and installs as the recorded package.
  const archive = inside(dir, manifest.package.file);
  if (sha256(fs.readFileSync(archive)) !== manifest.package.sha256) throw new Refusal(`the package ${manifest.package.file} is not the recorded archive`);
  const engineer = install(archive, manifest.package.name, manifest.package.version, 'verify');
  const answer = JSON.parse(fs.readFileSync(inside(dir, manifest.recipe.answer), 'utf8'));
  const build = { editionId: engineer.edition.editionId, buildId: engineer.edition.buildId, version: manifest.package.version };
  try { assert.deepEqual(answer.recipe.build, build); } catch { throw new Refusal(`the answer names build ${JSON.stringify(answer.recipe.build)}, the package is ${JSON.stringify(build)}`); }
  try { assert.deepEqual(manifest.recipe.inputs, answer.recipe.inputs.map((i) => ({ ref: i.ref, sha256: i.sha256 }))); } catch { throw new Refusal('evidence.json and the answer name different recipe inputs'); }

  // Only the recipe inputs, restored by their recipe paths in another new folder, then the recipe argv.
  const allowed = answer.recipe.inputs.map((i) => `recipe/inputs/${i.ref}`).sort(), kept = walk(dir).filter((rel) => rel.startsWith('recipe/inputs/'));
  try { assert.deepEqual(kept, allowed); } catch { throw new Refusal(`recipe/inputs holds ${kept.join(', ')}, the recipe allows ${allowed.join(', ')}`); }
  const replay = temp('replay');
  for (const i of answer.recipe.inputs) {
    const file = inside(replay, i.ref);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(inside(path.join(dir, 'recipe', 'inputs'), i.ref), file);
    if (sha256(fs.readFileSync(file)) !== i.sha256) throw new Refusal(`the restored ${i.ref} is not the input of the recipe`);
  }
  const again = drylay(engineer, replay, answer.recipe.argv);
  try {
    assert.deepEqual(again.recipe, answer.recipe);
    assert.deepEqual(again.result, answer.result);
    assert.equal(again.status, answer.status);
  } catch (e) { throw new Refusal(`the replay differs from the recorded answer: ${String(e.message).split('\n').slice(0, 12).join('\n')}`); }

  // The scale folder is complete and measured this revision.
  const scaleDir = inside(dir, manifest.scale.dir);
  checkSums(scaleDir, `${manifest.scale.dir}/`);
  const report = JSON.parse(fs.readFileSync(path.join(scaleDir, 'scale-report.json'), 'utf8'));
  if (report.revisions.candidate.sha !== manifest.revision) throw new Refusal(`the scale report measured ${report.revisions.candidate.sha}, the bundle is of ${manifest.revision}`);
  if (report.recipe.command !== manifest.scale.command) throw new Refusal('evidence.json and the scale report name different commands');
  for (const [rel, f] of Object.entries(report.inputs.files)) {
    if (sha256(fs.readFileSync(inside(path.join(scaleDir, report.inputs.dir), rel))) !== f.sha256) throw new Refusal(`the scale input ${rel} is not the measured one`);
  }
  console.log(`replayed ${manifest.package.name}@${manifest.package.version} (build ${build.buildId}) of ${manifest.revision}: ${answer.recipe.argv.join(' ')} gives the recorded result; scale ${manifest.scale.only ? `--only ${manifest.scale.only}` : 'every axis'} measured this revision`);
}

function options(argv) {
  const [command, ...rest] = argv;
  if (command === 'verify') {
    if (rest.length !== 1) usage('verify takes one directory');
    if (!fs.existsSync(rest[0]) || !fs.statSync(rest[0]).isDirectory()) usage(`${rest[0]} is not a directory`);
    return { command, dir: rest[0] };
  }
  if (command !== 'make') usage(command ? `unknown command ${command}` : 'name a command');
  const opt = { command };
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (k === '--browser') { opt.browser = true; continue; }
    if (!['--base', '--only', '--out'].includes(k)) usage(`unexpected argument ${k}`);
    const v = rest[++i];
    if (v === undefined || v.startsWith('--')) usage(`${k} needs a value`);
    opt[k.slice(2)] = v;
  }
  if (!opt.out) usage('--out is required');
  if (!opt.base) {
    opt.base = execFileSync('git', ['-C', repo, 'rev-list', '--first-parent', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).trim();
  }
  return opt;
}

if (require.main === module) {
  const opt = options(process.argv.slice(2));
  try {
    if (opt.command === 'make') make(opt);
    else verify(opt.dir);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    console.error(`ci-evidence: ${e.message}`);
    process.exitCode = 1;
  } finally {
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  }
}
