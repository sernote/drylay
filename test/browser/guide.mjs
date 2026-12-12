// Suite "guide": what the editor tells a new visitor. A first visit shows how to start at Run until the run starts, and
// the keyboard shortcuts are listed in a dialog opened with ? or from the Scenario menu, in both languages.
import assert from 'node:assert/strict';
import { reloadTab } from './native-reload.mjs';

const blur = (page) => page.evaluate(() => document.activeElement && document.activeElement.blur());
// The page writes the keys of its platform: ⌘ on a Mac, Ctrl elsewhere.
const isMac = (page) => page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
const hint = (page) => page.evaluate(() => { const h = document.querySelector('#run-hint'); return h && !h.hidden && h.getClientRects().length > 0 ? h.querySelector('span').textContent : null; });
const nudged = (page) => page.evaluate(() => document.querySelector('#run').classList.contains('nudge'));

export const checks = [
  {
    name: 'on a phone the overview keeps names legible, with the full status on zoom',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 }, hash: '?lang=ru' });
      const node = page.locator('.node').filter({ hasText: 'LLM-1' }).first();
      const name = node.locator('.nm');
      const size = () => name.evaluate((el) => parseFloat(getComputedStyle(el).fontSize) * el.getScreenCTM().a);
      assert.ok((await size()) >= 10, 'overview title reaches ten screen pixels');
      assert.equal(await node.locator('.brief').isVisible(), true);
      assert.match(await node.locator('.brief').textContent(), /32/);
      assert.equal(await node.locator('.stx').isVisible(), false);
      await page.mouse.move(180, 420);
      await page.mouse.wheel(0, -420);
      await node.locator('.stx').waitFor({ state: 'visible' });
      assert.match(await node.locator('.stx').textContent(), /400k/);
      assert.equal(await node.locator('.brief').isVisible(), false);
    },
  },
  {
    name: 'toolbar names match their labels and a live card keeps a stable name with a separate reading',
    async run({ open }) {
      const { page } = await open();
      for (const lang of ['en', 'ru']) {
        if (lang === 'ru') await page.locator('#language').click();
        for (const id of ['language', 'review']) {
          const button = page.locator('#' + id);
          const label = (await button.textContent()).replace(/\s+/g, ' ').trim();
          assert.ok((await button.getAttribute('aria-label')).includes(label), label);
        }
        const node = page.locator('#nodes .node[data-kind="llm"]').first();
        const name = lang === 'en' ? 'LLM node LLM-1' : 'LLM-нода LLM-1';
        const byName = page.getByRole('button', { name, exact: true });
        assert.equal(await byName.count(), 1, name);
        assert.match(await node.getAttribute('aria-description') || '', /400k/);
        await page.locator('#run').click();
        await page.waitForFunction(() => window.__drylay.sim.t > 0.3);
        await page.locator('#run').click();
        assert.equal(await byName.count(), 1, 'a new reading does not rename the node');
        assert.match(await node.getAttribute('aria-description'), /rps/);
        await page.locator('#reset').click();
      }
    },
  },
  {
    name: 'the laptop overview keeps a readable name and a short status inside each node',
    async run({ open }) {
      for (const language of ['ru', 'en']) {
        const { page } = await open({ viewport: { width: 1280, height: 800 }, hash: '?lang=' + language });
        const cards = await page.locator('.node').evaluateAll((nodes) => nodes.map((n) => {
          const name = n.querySelector('.nm'), reading = n.querySelector('.brief');
          const box = n.querySelector('.body').getBoundingClientRect();
          const size = (el) => parseFloat(getComputedStyle(el).fontSize) * el.getScreenCTM().a;
          return {
            name: name.textContent, title: size(name), value: size(reading),
            inside: [name, reading].every((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.left > box.left && r.right < box.right && r.bottom < box.bottom;
            }),
          };
        }));
        assert.ok(cards.length > 1);
        assert.equal(await page.locator('.node .slots:visible').count(), 0, 'slot grids need a closer zoom');
        for (const c of cards) assert.ok(c.title >= 12 && c.value >= 11 && c.inside, JSON.stringify(c));
        await page.locator('[data-z="in"]').click();
        assert.equal(await page.locator('.stx').first().isVisible(), true);
        assert.equal(await page.locator('.node .slots:visible').count(), 2);
        await page.locator('[data-z="fit"]').click();
        assert.equal(await page.locator('.brief').first().isVisible(), true);
        assert.equal(await page.locator('.node .slots:visible').count(), 0);
      }
    },
  },
  {
    name: 'the overview names a routing policy and keeps manual faults visible even when paused',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 }, hash: '?lang=ru' });
      const node = (kind) => page.locator('.node[data-kind="' + kind + '"]').first();
      const fault = async (kind, action, text, toggle = true) => {
        const card = node(kind);
        await card.click();
        const control = page.locator('[data-chaos="' + action + '"]');
        await control.click();
        assert.match(await card.locator('.brief').textContent(), text);
        if (toggle) await control.click();
        await page.keyboard.press('Escape');
      };
      await fault('llm', 'slow', /замедлен/i);
      await fault('source', 'bust', /кэш|кеш/i);
      await fault('source', 'bloat', /20/);
      await fault('source', 'spike', /×3|3×/, false);
      assert.match(await node('router').locator('.brief').textContent(), /[а-яё]/i);
    },
  },
  {
    name: 'a live signal opens the affected node, highlights its calls and clears when it recovers',
    async run({ open }) {
      for (const width of [1280, 390]) {
        const { page } = await open({ viewport: { width, height: 800 } });
        const card = page.locator('.node').filter({ hasText: 'LLM-1' }).first();
        const signal = page.locator('#st-attention');
        await page.locator('#run').click();
        await page.waitForFunction(() => window.__drylay.sim.t > 0.25);
        await page.locator('#run').click();
        assert.equal(await signal.isVisible(), false);
        await card.click();
        await page.locator('[data-chaos="down"]').click();
        await page.keyboard.press('Escape');
        assert.equal(await signal.isVisible(), true);
        assert.match(await signal.textContent(), /LLM-1.*down/i);
        // A failed node is still actionable. Fading its name with the icon made it illegible.
        assert.equal(await card.locator('.nm').evaluate((el) => getComputedStyle(el).opacity), '1');
        await signal.focus();
        await page.keyboard.press('Enter');
        assert.equal(await card.evaluate((g) => document.activeElement === g && g.classList.contains('sel')), true);
        assert.ok(await page.locator('.edge[data-neighbor]').count() > 0);
        assert.equal(await signal.isVisible(), false, 'the node inspector is now visible');
        await page.locator('[data-chaos="down"]').click();
        await page.keyboard.press('Escape');
        assert.equal(await signal.isVisible(), false);
        assert.equal(await page.locator('.edge[data-neighbor]').count(), 0);
        if (width > 820) {
          const totals = await page.evaluate(() => window.__drylay.sim.tot);
          assert.deepEqual(await page.locator('#st-traffic dd').allTextContents(), [String(totals.arr), String(totals.ok), String(totals.fail)]);
        }
      }
    },
  },
  {
    name: 'the keyboard shortcuts are listed in a dialog opened with ? or from the Scenario menu, in both languages',
    async run({ open }) {
      const { page } = await open();
      await page.keyboard.press('?');
      const dialog = page.locator('#dlg-keys');
      assert.equal(await dialog.isVisible(), true);
      const rows = () => dialog.locator('tr').evaluateAll((trs) => trs.map((tr) => [...tr.children].map((c) => c.textContent)));
      const mac = await isMac(page);
      assert.deepEqual(await rows(), [
        ['Space', 'Run or pause'],
        [mac ? '⌘Z' : 'Ctrl+Z', 'Undo a change to the diagram'],
        [(mac ? '⇧⌘Z' : 'Ctrl+Shift+Z') + ' or Ctrl+Y', 'Redo'],
        ['Delete or Backspace', 'Delete the selected node or call'],
        [mac ? '⌘D' : 'Ctrl+D', 'Duplicate the selected node'],
        ['Escape', 'Cancel connecting, then clear the selection'],
        ['?', 'Show this list'],
      ]);
      await page.keyboard.press('Escape');
      await page.locator('#language').click();
      await page.locator('#menu summary').click();
      await page.locator('[data-dlg="keys"]').click();
      assert.deepEqual((await rows())[0], ['Пробел', 'Пуск или пауза']);
      assert.equal(await dialog.locator('h2').textContent(), 'Горячие клавиши');
    },
  },
  {
    name: 'a first visit shows how to start at Run until the run starts; a saved draft shows no hint',
    async run({ open }) {
      const { page } = await open();
      assert.deepEqual(await page.evaluate(() => ({ nodes: window.__drylay.G.nodes.length, t: window.__drylay.sim.t, pressed: document.querySelector('#run').getAttribute('aria-pressed') })),
        { nodes: 9, t: 0, pressed: 'false' }, 'opens paused at 0:00 with the 9-node starter platform diagram');
      assert.equal(await nudged(page), true, 'Run is highlighted while paused at 0:00');
      assert.equal(await hint(page), 'Press Run to see live traffic. Select a node to change its settings or take it down.');
      await page.locator('#language').click();
      assert.equal(await hint(page), 'Нажмите «Пуск» и проследите за запросами. Выберите узел, чтобы настроить или отключить его.');
      await page.locator('#language').click();
      await blur(page);
      await page.keyboard.press(' ');
      assert.equal(await hint(page), null, 'gone once the run starts');
      assert.equal(await nudged(page), false, 'Run stops pulsing once the run starts');
      await page.keyboard.press(' ');
      assert.equal(await hint(page), null, 'and stays gone');
      const { page: blank } = await open();
      await blank.locator('#menu summary').click();
      await blank.locator('[data-tpl=""]').click();
      assert.equal(await hint(blank), null, 'a blank canvas has nothing to run');
      assert.equal(await nudged(blank), false, 'a blank canvas does not highlight Run');
      await blank.keyboard.press('Control+z');
      assert.match(await hint(blank) || '', /^Press Run/, 'the template is back, and with it the hint');
      assert.equal(await nudged(blank), true, 'and Run is highlighted again');
      const { page: closed } = await open();
      await closed.locator('#run-hint button').click();
      assert.equal(await hint(closed), null, 'its close button hides it');
      assert.equal(await nudged(closed), true, 'Run stays highlighted while paused at 0:00');
      const saved = { dir: 'h', cfg: { thr: 75 }, nodes: [{ id: 'c', type: 'source', name: 'Saved', x: 40, y: 40 }], edges: [] };
      const { page: returning } = await open({ init: `localStorage.setItem('drylay.v1', ${JSON.stringify(JSON.stringify({ graph: saved }))})` });
      assert.equal(await hint(returning), null, 'a returning visitor with a draft sees no hint');
      assert.equal(await nudged(returning), true, 'a paused runnable draft still highlights Run at 0:00');
    },
  },
  {
    name: 'a visit through a case link or a shared link shows no first-visit hint',
    async run({ open }) {
      const { page: linkedCase } = await open({ hash: '?case=timestamp-in-prompt' });
      assert.equal(await hint(linkedCase), null, 'a ?case= link opens a prepared case, not a first visit');
      assert.equal(await nudged(linkedCase), true, 'a ?case= link highlights Run while paused at 0:00');
      await linkedCase.locator('#run').click();
      assert.equal(await nudged(linkedCase), false, 'starting the case run clears the Run highlight');
      const missingCase = await open({ hash: '?case=no-such-case' });
      assert.equal(await hint(missingCase.page), null, 'an unknown ?case= is still a link visit');
      const graph = { dir: 'h', cfg: { thr: 75 }, nodes: [{ id: 'c', type: 'source', name: 'Shared', x: 40, y: 40 }, { id: 'd', type: 'source', name: 'Extra', x: 40, y: 240 }], edges: [] };
      const { page: shared } = await open({ hash: '#s=1j.' + Buffer.from(JSON.stringify(graph)).toString('base64url') });
      assert.equal(await shared.locator('.node').count(), 2, 'the shared diagram opens');
      assert.equal(await hint(shared), null, 'a #s= link opens a shared diagram, not a first visit');
      // An edit keeps the shared copy in this tab's history entry and drops the fragment; a reload opens that copy.
      await shared.locator('.node[data-id="d"]').click();
      await shared.keyboard.press('Delete');
      await shared.waitForFunction(() => !location.hash && history.state && history.state.drylaySharedDraft);
      await reloadTab(shared);
      assert.equal(await shared.locator('.node').count(), 1, 'the edited shared copy reopens');
      assert.equal(await hint(shared), null, 'and the reloaded shared tab stays without the hint');
    },
  },
];
