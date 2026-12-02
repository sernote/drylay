// Suite "baseline": the current UI contract, reached through public actions and the existing window.__drylay.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const T = require('../../types.js');
const GATEWAY = 'scenarios/gateway.json';
const CLI_ARGS = ['run', GATEWAY, '--seed', '1', '--seeds', '1', '--duration', '120', '--warmup', '0', '--json'];
let cliRun;
const cli = (repo) => (cliRun ??= JSON.parse(execFileSync(process.execPath, ['cli.js', ...CLI_ARGS], { cwd: repo, encoding: 'utf8' })));
const link = (encoding, graph) => {
  const json = Buffer.from(JSON.stringify(graph));
  return `#s=1${encoding}.` + (encoding === 'g' ? gzipSync(json) : json).toString('base64url');
};
// What the user can copy from Scenario → Export or import JSON; the dialog is closed again before returning.
async function exported(page) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  const text = await page.locator('#json').inputValue();
  await page.locator('#dlg-json [data-close]').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
  return JSON.parse(text);
}
async function rename(page, name) {
  await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes[0].id }));
  await page.locator('#insp [data-name]').fill(name);
}

export const checks = [
  {
    // Not the Run button (its seed is 7): the same prepared graph, an explicit seed 1 and the CLI's 120 s window.
    name: 'gateway imported through the JSON dialog matches the CLI on seed 1 for 120 s',
    async run({ open, repo }) {
      const { page } = await open();
      const text = readFileSync(path.join(repo, GATEWAY), 'utf8');
      await page.locator('#menu summary').click();
      await page.locator('[data-dlg="json"]').click();
      await page.locator('#json').fill(text);
      await page.locator('#json-load').click();
      await page.locator('#dlg-json').waitFor({ state: 'hidden' });
      assert.deepEqual(await exported(page), T.exportScenario(T.sanitize(JSON.parse(text))), 'the editor holds the prepared gateway');
      const want = cli(repo), keys = Object.keys(want.mean);
      assert.equal(keys.length, 20, 'the CLI reports 20 mean metrics');
      const seen = await page.evaluate((keys) => {
        const { sim, G } = window.__drylay, s = new sim.constructor(G, 1);
        for (let i = 0; i < 12000; i++) s.step(0.01);
        const r = s.summary(G.cfg.thr, true);
        return { arr: r.arr, mean: Object.fromEntries(keys.map((k) => [k, r[k] === undefined ? null : r[k]])) };
      }, keys);
      const diff = keys.filter((k) => !Object.is(seen.mean[k], want.mean[k])).map((k) => `mean/${k}: browser ${seen.mean[k]}, CLI ${want.mean[k]}`);
      if (seen.arr !== 891) diff.unshift(`arr: browser ${seen.arr}, expected 891`);
      if (diff.length) throw new Error(`node cli.js ${CLI_ARGS.join(' ')} (seed 1)\n${diff.join('\n')}`);
    },
  },
  ...['j', 'g'].map((encoding) => ({
    name: `a #s=1${encoding} link opens the shared copy and keeps edits out of the local draft`,
    async run({ open }) {
      const graph = T.exportScenario(T.template('gateway', 'h'));
      graph.nodes[0].name = `Link Ω ${encoding}`;
      const { page } = await open({ hash: link(encoding, graph) });
      assert.deepEqual(await exported(page), graph);
      assert.equal(await page.locator('#my-diagram').evaluate((b) => b.hidden), false, 'the menu offers a way back to the own diagram');
      await rename(page, 'Edited copy');
      assert.equal(await page.evaluate(() => localStorage.getItem('drylay.v1')), null, 'the recipient workspace is untouched');
      assert.equal(await page.evaluate(() => history.state.drylaySharedDraft.nodes[0].name), 'Edited copy');
    },
  })),
  ...[['h', { width: 1280, height: 800 }], ['v', { width: 390, height: 844 }]].map(([dir, viewport]) => ({
    name: `a ${viewport.width}×${viewport.height} window starts with a ${dir === 'h' ? 'left-to-right' : 'top-to-bottom'} diagram`,
    async run({ open }) {
      const { page } = await open({ viewport });
      assert.equal(await page.evaluate(() => window.__drylay.G.dir), dir);
      const counts = await page.evaluate(() => [window.__drylay.G.nodes.length, document.querySelectorAll('#nodes > g').length]);
      assert.ok(counts[0] > 0 && counts[0] === counts[1], `every node is drawn: ${counts}`);
    },
  })),
  {
    name: 'EN → RU → EN switches the interface and keeps the choice after a reload',
    async run({ open }) {
      const { page } = await open();
      const state = () => page.evaluate(() => ({ run: document.querySelector('#run').textContent, lang: document.documentElement.lang, node: window.__drylay.G.nodes[0].name }));
      const en = await state();
      assert.equal(en.run, 'Run');
      await page.locator('#language').click();
      const ru = await state();
      assert.deepEqual([ru.run, ru.lang], ['Пуск', 'ru']);
      assert.notEqual(ru.node, en.node, 'an untouched template follows the language');
      await page.reload(); await page.waitForFunction(() => window.__drylay && !document.body.inert);
      assert.deepEqual(await state(), ru);
      await page.locator('#language').click();
      assert.deepEqual(await state(), en);
    },
  },
  {
    name: 'a name the user typed survives EN → RU → EN and a reload',
    async run({ open }) {
      const { page } = await open();
      await rename(page, 'Команда Ω 🧪');
      await page.locator('#language').click();
      await page.locator('#language').click();
      await page.reload(); await page.waitForFunction(() => window.__drylay && !document.body.inert);
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes[0].name), 'Команда Ω 🧪');
      assert.equal(await page.locator('#nodes .nm').first().textContent(), 'Команда Ω 🧪');
    },
  },
];
