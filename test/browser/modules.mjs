// Suite "modules": the page composed from local modules starts, localizes and runs like the CLI, from disk and over HTTP.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { checks as baseline } from './baseline.mjs';

const ready = (page) => page.waitForFunction(() => window.__drylay && !document.body.inert);
const reload = async (page) => { await page.reload(); await ready(page); };
// Palette order and labels and the template's first name as the CLI's own type table has them in a language.
const local = (repo, lang) => JSON.parse(execFileSync(process.execPath, ['-e', `const T = require('./types.js');
console.log(JSON.stringify({ palette: Object.entries(T.TYPES).map(([type, t]) => [type, t.group, t.label]), name: T.template('gateway', 'h').nodes[0].name }))`],
{ cwd: repo, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } }));
const shown = (page) => page.evaluate(() => {
  const rows = [];
  let group;
  for (const el of document.querySelectorAll('#pal > *')) {
    if (el.tagName === 'P') group = el.textContent;
    else rows.push([el.dataset.type, group, el.textContent]);
  }
  return rows;
});
const reuse = (name) => baseline.find((c) => c.name.startsWith(name)) ?? assert.fail(`baseline check "${name}" is missing`);
const named = async (page, name) => {
  await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes[0].id }));
  await page.locator('#insp [data-name]').fill(name);
};

export const checks = [
  {
    name: 'About and GitHub are reachable in both languages without crowding the mobile controls',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 430, height: 844 } });
      const source = 'https://github.com/sernote/drylay'; // rename: keep
      const titles = { en: 'Drylay — AI platform simulator', ru: 'Drylay — стенд для AI-платформы' };
      for (const [lang, heading] of [['en', 'About Drylay'], ['ru', 'О проекте Drylay']]) {
        if (lang === 'ru') await page.locator('#language').click();
        assert.equal(await page.locator('html').getAttribute('lang'), lang);
        assert.equal(await page.title(), titles[lang], 'the tab names the product');
        assert.equal(await page.locator('#about').getAttribute('aria-label'), heading);
        assert.equal(await page.locator('#github').getAttribute('href'), source);
        await page.locator('#about').click();
        const dialog = page.getByRole('dialog', { name: heading });
        assert.equal(await dialog.getByRole('link').getAttribute('href'), source);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#about').evaluate((el) => el === document.activeElement), true);

        const speedsFit = await page.locator('#top .seg').evaluate(el => el.clientWidth >= el.scrollWidth);
        assert.ok(speedsFit, 'all speed controls fit without scrolling');
        await page.locator('[data-sp="16"]').click();
        assert.equal(await page.locator('[data-sp="16"]').getAttribute('aria-pressed'), 'true');
        await page.locator('#menu summary').click();
        const menu = await page.locator('#menu .pop').boundingBox();
        assert.ok(menu && menu.x >= 0 && menu.x + menu.width <= 430, 'the Scenario menu fits the screen');
        await page.locator('#menu summary').click();
      }
    },
  },
  {
    // The language is chosen before the node table is localized: the first render already uses the stored language.
    name: 'a stored language localizes the palette, the document and the template on the first render',
    async run({ open, repo }) {
      const { page } = await open();
      const en = local(repo, 'en'), ru = local(repo, 'ru');
      assert.deepEqual(await shown(page), en.palette);
      await page.evaluate(() => localStorage.setItem('drylay.lang', 'ru'));
      await reload(page);
      assert.equal(ru.palette.length, 14);
      assert.deepEqual(await shown(page), ru.palette);
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'ru');
      assert.notEqual(ru.name, en.name);
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes[0].name), ru.name, 'the template is named in Russian');
    },
  },
  reuse('gateway imported through the JSON dialog'),
  reuse('a #s=1j link'),
  reuse('a #s=1g link'),
  {
    name: 'a #s=1g link unlocks the page only with the shared copy, and its edits survive a reload of that tab',
    async run({ open }) {
      const { page } = await open();
      const graph = await page.evaluate(() => {
        const g = JSON.parse(JSON.stringify(window.__drylay.G));
        g.nodes[0].name = 'Shared Ω';
        return g;
      });
      // The fragment is built by the page itself with gzip, so decoding it takes several turns of the event loop.
      const hash = await page.evaluate(async (g) => {
        const bytes = await new Response(new Blob([JSON.stringify(g)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
        return '#s=1g.' + btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      }, graph);
      const watched = await open({
        hash,
        init: () => {
          window.__unlocked = [];
          new MutationObserver(() => {
            if (document.body && !document.body.inert && !window.__unlocked.length) window.__unlocked.push(window.__drylay ? window.__drylay.G.nodes[0].name : null);
          }).observe(document, { subtree: true, attributes: true, attributeFilter: ['inert'] });
        },
      });
      assert.deepEqual(await watched.page.evaluate(() => window.__unlocked), ['Shared Ω']);
      await named(watched.page, 'Edited Ω');
      await reload(watched.page);
      assert.equal(await watched.page.evaluate(() => window.__drylay.G.nodes[0].name), 'Edited Ω');
      assert.equal(await watched.page.evaluate(() => localStorage.getItem('drylay.v1')), null, 'the recipient workspace is untouched');
    },
  },
  {
    name: 'a corrupted link keeps the own draft and says why',
    async run({ open }) {
      const { page } = await open();
      await named(page, 'Mine Ω');
      await page.waitForFunction(() => /Mine Ω/.test(localStorage.getItem('drylay.v1') || ''));
      await Promise.all([page.waitForEvent('load'), page.evaluate(() => { location.hash = '#s=1j.??'; })]);
      await ready(page);
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes[0].name), 'Mine Ω');
      assert.equal(await page.locator('#toast').textContent(), 'Could not open the shared scenario. This scenario link is incomplete or invalid.');
      assert.equal(await page.locator('#my-diagram').evaluate((b) => b.hidden), true);
    },
  },
  {
    name: 'switching the language of a running stand keeps the typed name, the run and one frame loop',
    async run({ open }) {
      const { page } = await open({
        init: () => {
          const raf = window.requestAnimationFrame.bind(window);
          window.__frames = { calls: 0, raf };
          window.requestAnimationFrame = (f) => { window.__frames.calls++; return raf(f); };
        },
      });
      // Page calls to requestAnimationFrame during 30 frames of the browser: one loop asks once per frame.
      const perFrame = () => page.evaluate(() => new Promise((resolve) => {
        const { raf } = window.__frames, start = window.__frames.calls;
        let n = 0;
        const tick = () => (++n === 30 ? resolve((window.__frames.calls - start) / 30) : raf(tick));
        raf(tick);
      }));
      await named(page, 'Команда Ω 🧪');
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 0.2);
      const before = await page.evaluate(() => { window.__sim = window.__drylay.sim; return window.__sim.t; });
      await page.locator('#language').click();
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'ru');
      await page.waitForFunction((t) => window.__drylay.sim.t > t + 0.2, before);
      assert.equal(await page.evaluate(() => window.__drylay.sim === window.__sim), true, 'the same run continues');
      assert.equal(await page.locator('#run').getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#nodes .nm').first().textContent(), 'Команда Ω 🧪');
      const calls = await perFrame();
      assert.ok(calls > 0.8 && calls < 1.2, `one frame loop asks for about one frame per frame, got ${calls}`);
    },
  },
];
