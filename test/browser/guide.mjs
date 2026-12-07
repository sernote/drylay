// Suite "guide": what the editor tells a new visitor. A first visit shows how to start at Run until the run starts, and
// the keyboard shortcuts are listed in a dialog opened with ? or from the Scenario menu, in both languages.
import assert from 'node:assert/strict';

const blur = (page) => page.evaluate(() => document.activeElement && document.activeElement.blur());
// The page writes the keys of its platform: ⌘ on a Mac, Ctrl elsewhere.
const isMac = (page) => page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
const hint = (page) => page.evaluate(() => { const h = document.querySelector('#run-hint'); return h && !h.hidden && h.getClientRects().length > 0 ? h.querySelector('span').textContent : null; });
const nudged = (page) => page.evaluate(() => document.querySelector('#run').classList.contains('nudge'));

export const checks = [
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
      assert.equal(await hint(page), 'Press Run (Space) for live traffic, or 10 minutes in Run summary for steady numbers. Select a node to try Take node down.');
      await page.locator('#language').click();
      assert.equal(await hint(page), 'Нажмите «Пуск» (пробел) для живого прогона или «10 минут» в стенде для устойчивых чисел. Выберите узел, чтобы нажать «Уронить узел».');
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
      await shared.reload();
      await shared.waitForFunction(() => window.__drylay && !document.body.inert);
      assert.equal(await shared.locator('.node').count(), 1, 'the edited shared copy reopens');
      assert.equal(await hint(shared), null, 'and the reloaded shared tab stays without the hint');
    },
  },
];
