// Suite "delivery": the paths of a result from the page to another engineer, through ordinary entry points only.
//   1. A downloaded copy of the page, opened from disk with the network off, computes the known gateway result; a node
//      edited in its inspector is exported as JSON; the CLI installed by npm from the packed archive in a new folder
//      gives the page's numbers with an agent-v1 answer of the same build; a second engineer with only that recipe and
//      the exported file, in another new folder with its own install, replays the same answer.
//   2. A company edition, served under a path prefix (or opened from disk for the "file" target), runs an edited
//      scenario with its private node as its own packed and installed CLI does, and both name the same edition and build.
// The installed CLI is found through the pack metadata (package name) and node_modules/.bin/drylay, never by a fixed
// folder name. Every folder is new and temporary; nothing is written into the checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { privateEdition } = require('../private-node.js');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const KEYS = ['arr', 'okShare', 'ttft50', 'ttft95', 'e2e50', 'e2e95', 'tpot50', 'tpot95', 'perHour', 'perReq', 'perYear', 'perMTok', 'util', 'peak', 'need', 'nLlm', 'hit', 'tokPerSec'];
const RUN = ['--seed', '1', '--seeds', '1', '--duration', '120', '--warmup', '0', '--format', 'agent-v1'];

const temps = [];
process.on('exit', () => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });
const temp = (name) => { const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), `drylay-${name}-`))); temps.push(dir); return dir; };

// npm pack of a source folder into a new folder: {file, name, version, sha256}.
function pack(dir) {
  const dest = temp('pack');
  const [meta] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', dest], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const file = path.join(dest, meta.filename);
  return { file, name: meta.name, version: meta.version, sha256: sha256(readFileSync(file)) };
}
// A new folder of one engineer with the archive installed by npm, offline: {dir, cli}. cli is the file the installed
// bin drylay points to, checked to lie in the installed package of that name and version.
function install(archive, who) {
  const dir = temp(who);
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: who, private: true }) + '\n');
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', archive.file], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const pkg = require.resolve(`${archive.name}/package.json`, { paths: [dir] }), meta = JSON.parse(readFileSync(pkg, 'utf8'));
  assert.deepEqual([meta.name, meta.version], [archive.name, archive.version], 'npm installed the packed archive');
  const cli = realpathSync(path.join(dir, 'node_modules', '.bin', 'drylay'));
  assert.ok(cli.startsWith(realpathSync(path.dirname(pkg)) + path.sep), 'bin drylay belongs to the installed package');
  return { dir, cli };
}
const drylay = (who, args) => JSON.parse(execFileSync(process.execPath, [who.cli, ...args], { cwd: who.dir, encoding: 'utf8' }));

let official;
const officialArchive = (repo) => (official ??= pack(repo));

async function importJSON(page, graph) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  await page.locator('#json').fill(JSON.stringify(graph));
  await page.locator('#json-load').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
}
async function exportedText(page) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  const text = await page.locator('#json').inputValue();
  await page.locator('#dlg-json [data-close]').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
  return text;
}
// A field of a node changed in the inspector as a user does.
async function edit(page, id, key, value) {
  await page.evaluate((id) => window.__drylay.select({ kind: 'node', id }), id);
  await page.locator(`#insp [data-k="${key}"]`).fill(String(value));
  await page.evaluate(() => window.__drylay.select(null));
}
// The page's seed-1, 120 s run of the diagram it holds, by the metric keys of the CLI.
const pageRun = (page) => page.evaluate((keys) => {
  const { sim, G } = window.__drylay, s = new sim.constructor(G, 1);
  for (let i = 0; i < 12000; i++) s.step(0.01);
  const r = s.summary(G.cfg.thr, true);
  return Object.fromEntries(keys.map((k) => [k, r[k] === undefined ? null : r[k]]));
}, KEYS);
const embeddedBuild = (html) => {
  const m = /"editionId":"([a-z][a-z0-9-]*)","buildId":"([0-9a-f]{64})"/.exec(html);
  return m && { editionId: m[1], buildId: m[2] };
};
function sameNumbers(page, answer, what) {
  const diff = KEYS.filter((k) => answer.result.metrics[k] && !Object.is(page[k], answer.result.metrics[k].mean)).map((k) => `${k}: page ${page[k]}, CLI ${answer.result.metrics[k].mean}`);
  assert.deepEqual(diff, [], what);
}

export const checks = [
  {
    name: 'a downloaded page edits a node, the installed CLI repeats its numbers, another engineer replays the recipe',
    async run({ open, target, repo }) {
      // The download: the bytes the target serves, saved in a new folder and opened from there with the network off.
      const bytes = target.href.startsWith('file:') ? readFileSync(fileURLToPath(target.href)) : Buffer.from(await (await fetch(target.href)).arrayBuffer());
      const downloads = temp('downloads'), file = path.join(downloads, 'drylay.html');
      writeFileSync(file, bytes);
      const build = embeddedBuild(bytes.toString('utf8'));
      assert.ok(build, 'the page names its edition and build');
      const { page } = await open({ file });

      const gateway = JSON.parse(readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8'));
      await importJSON(page, gateway);
      assert.equal((await pageRun(page)).arr, 891, 'the downloaded page computes the known gateway result: 891 requests on seed 1 in 120 s');
      await edit(page, 'n4', 'maxSeqs', 8);
      await edit(page, 'n1', 'rps', 10);
      const text = await exportedText(page), seen = await pageRun(page);
      const scenario = JSON.parse(text);
      assert.deepEqual([scenario.nodes.find((n) => n.id === 'n4').p.maxSeqs, scenario.nodes.find((n) => n.id === 'n1').p.rps], [8, 10], 'both edits are in the export');

      // Engineer 1: the packed archive installed in a new folder runs the exported file.
      const archive = officialArchive(repo), first = install(archive, 'engineer-one');
      writeFileSync(path.join(first.dir, 'edited.json'), text);
      const answer = drylay(first, ['run', 'edited.json', ...RUN, '--report-file', 'report.json']);
      assert.equal(answer.status, 'ok');
      sameNumbers(seen, answer, 'the installed CLI gives the numbers of the page it was exported from');
      assert.deepEqual(answer.recipe.build, { ...build, version: archive.version }, 'the answer names the edition, build and version of the page');
      assert.deepEqual(answer.recipe.inputs.map((i) => [i.ref, i.sha256]), [['edited.json', sha256(text)]], 'the recipe fingerprints the exported file');

      // Engineer 2: only the recipe and the exported file, in another new folder with its own install.
      const second = install(archive, 'engineer-two'), recipe = JSON.parse(JSON.stringify(answer.recipe));
      for (const input of recipe.inputs) {
        const restored = path.join(second.dir, ...input.ref.split('/'));
        mkdirSync(path.dirname(restored), { recursive: true });
        writeFileSync(restored, text);
        assert.equal(sha256(readFileSync(restored)), input.sha256, `the restored ${input.ref} is the file of the recipe`);
      }
      const again = drylay(second, recipe.argv);
      assert.deepEqual(again.recipe, answer.recipe, 'the replay has the same recipe');
      assert.deepEqual(again.result, answer.result, 'the replay has the same result');
      assert.deepEqual(JSON.parse(readFileSync(path.join(second.dir, 'report.json'), 'utf8')).result, answer.result, 'and writes the same report');
    },
  },
  {
    name: 'a company edition under a path prefix runs an edited private node as its own installed CLI does',
    async run({ open, target }) {
      const acme = privateEdition({ args: ['--edition', 'acme'] });
      temps.push(acme.dir);
      const html = readFileSync(path.join(acme.dir, 'drylay.html')), build = embeddedBuild(html.toString('utf8'));
      assert.equal(build.editionId, 'acme');
      let server, address;
      if (target.name === 'file') {
        const folder = temp('acme-download');
        copyFileSync(path.join(acme.dir, 'drylay.html'), address = path.join(folder, 'acme.html'));
      } else {
        // As an operator mounts the page: /tools/drylay/acme/ and its index.html; everything else is missing.
        server = createServer((req, res) => {
          const ok = /^\/tools\/drylay\/acme\/(index\.html)?$/.test(new URL(req.url, 'http://x').pathname);
          res.writeHead(ok ? 200 : 404, { 'content-type': ok ? 'text/html; charset=utf-8' : 'text/plain' }).end(ok ? html : 'not found');
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        address = `http://127.0.0.1:${server.address().port}/tools/drylay/acme/`;
        const served = Buffer.from(await (await fetch(address)).arrayBuffer());
        assert.equal(sha256(served), sha256(html), 'the prefix serves the bytes of the company build');
      }
      try {
        const { page } = await open(target.name === 'file' ? { file: address } : { href: address });
        await importJSON(page, {
          dir: 'h', cfg: { thr: 75 },
          nodes: [
            { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, p: { rps: 4, prompt: 3000 } },
            { id: 'l', type: 'promptlimit', name: 'Limit', x: 280, y: 40, p: { maxPrompt: 8000 } },
            { id: 'm', type: 'llm', name: 'Model', x: 520, y: 40 },
          ],
          edges: [{ from: 'c', to: 'l' }, { from: 'l', to: 'm' }],
        });
        await edit(page, 'l', 'maxPrompt', 2900);
        const text = await exportedText(page), seen = await pageRun(page);
        assert.equal(JSON.parse(text).nodes.find((n) => n.id === 'l').p.maxPrompt, 2900, 'the edit is in the export');
        assert.ok(seen.okShare < 1, `the edited limit refuses long prompts in the page: success share ${seen.okShare}`);

        const archive = pack(acme.dir), engineer = install(archive, 'acme-engineer');
        writeFileSync(path.join(engineer.dir, 'limited.json'), text);
        const answer = drylay(engineer, ['run', 'limited.json', ...RUN]);
        assert.equal(answer.status, 'ok');
        sameNumbers(seen, answer, 'the company CLI gives the numbers of its page');
        assert.deepEqual(answer.recipe.build, { ...build, version: archive.version }, 'the company CLI names the edition and build of its page');
      } finally { if (server) server.close(); }
    },
  },
];
