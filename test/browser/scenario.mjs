// Suite "scenario": what the editor does with an input it cannot open in full, and with a source whose requests live in
// a file the browser cannot read. The input stays available for copying; the diagram and the draft the user had stay.
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const T = require('../../types.js');

const ready = (page) => page.waitForFunction(() => window.__drylay && !document.body.inert);
const gateway = () => T.exportScenario(T.template('gateway', 'h'));
// The stock six-node gateway and a seventh node of a type the stock build does not have.
const PRIVATE = { id: 'private-7', type: 'company.private', name: 'Private', x: 760, y: 30, p: {} };
const privateGateway = () => { const g = gateway(); g.nodes.push(PRIVATE); return g; };
// Written by hand: the editor must hand back these exact characters, not its own serialization.
const PRIVATE_TEXT = JSON.stringify(privateGateway(), null, 3) + '\n  ';
const link = (encoding, text) => `#s=1${encoding}.` + (encoding === 'g' ? gzipSync(Buffer.from(text)) : Buffer.from(text)).toString('base64url');
const NAMES_TYPE = /Node "private-7" has type "company\.private", which this build does not include\./;

async function exported(page) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  const text = await page.locator('#json').inputValue();
  await page.locator('#dlg-json [data-close]').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
  return JSON.parse(text);
}
async function loadJSON(page, text) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  await page.locator('#json').fill(text);
  await page.locator('#json-load').click();
}
// The user's own diagram, renamed so it differs from the template, and saved as the local draft.
async function ownDraft(page) {
  await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes[0].id }));
  await page.locator('#insp [data-name]').fill('Mine Ω');
  await page.waitForFunction(() => /Mine Ω/.test(localStorage.getItem('drylay.v1') || ''));
  await page.evaluate(() => window.__drylay.select(null));
  return page.evaluate(() => localStorage.getItem('drylay.v1'));
}
const draft = (page) => page.evaluate(() => localStorage.getItem('drylay.v1'));
// Longer than the 300 ms autosave delay.
const settle = (page) => page.waitForTimeout(700);
async function shownJSON(page) {
  await page.locator('#toast button').click();
  await page.locator('#dlg-json').waitFor({ state: 'visible' });
  return { text: await page.locator('#json').inputValue(), note: await page.locator('#json-msg').textContent() };
}

// Scenario → Export or import JSON, as a user opens it at any time: the dialog text and whether it offers the refused input.
async function menuJSON(page) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  return { text: await page.locator('#json').inputValue(), offered: await page.locator('#json-rejected').isVisible() };
}
async function recovered(page) {
  await page.locator('#json-rejected').click();
  return { text: await page.locator('#json').inputValue(), note: await page.locator('#json-msg').textContent() };
}

// A gateway whose client replays a file next to the scenario, and the same gateway with the requests embedded.
const ROWS = Array.from({ length: 40 }, (_, i) => ({ t: i * 0.05, prompt: 500, out: 20 }));
const withTrace = (trace) => { const g = gateway(); g.nodes[0].trace = trace; return g; };
const time = (page) => page.evaluate(() => ({ t: window.__drylay.sim.t, arrived: window.__drylay.sim.tot.arr ?? null, running: document.querySelector('#run').getAttribute('aria-pressed') }));
const frames = (page) => page.evaluate(() => new Promise((resolve) => { let n = 0; const tick = () => (++n === 20 ? resolve() : requestAnimationFrame(tick)); requestAnimationFrame(tick); }));

export const checks = [
  {
    name: 'importing JSON with a node type this build lacks names it and keeps the diagram, the draft and the text',
    async run({ open }) {
      const { page } = await open();
      const saved = await ownDraft(page), shown = await exported(page);
      await loadJSON(page, PRIVATE_TEXT);
      assert.equal(await page.locator('#dlg-json').evaluate((d) => d.open), true, 'the dialog stays open');
      assert.equal(await page.locator('#json-rejected').isVisible(), false, 'nothing was refused at start, so nothing else is offered');
      assert.equal(await page.locator('#json').inputValue(), PRIVATE_TEXT, 'the text is not touched');
      const note = await page.locator('#json-msg').textContent();
      assert.match(note, NAMES_TYPE);
      assert.match(note, /^Could not load the diagram\. .* Open this JSON in a build that includes the type\.$/);
      await page.locator('#dlg-json [data-close]').click();
      await settle(page);
      assert.deepEqual(await exported(page), shown, 'the diagram on the canvas is unchanged');
      assert.equal(await draft(page), saved, 'the draft is unchanged');
      await loadJSON(page, JSON.stringify(gateway()));
      await page.locator('#dlg-json').waitFor({ state: 'hidden' });
      assert.deepEqual(await exported(page), gateway(), 'a valid JSON still replaces the diagram');
    },
  },
  ...['j', 'g'].map((encoding) => ({
    name: `a #s=1${encoding} link with a node type this build lacks opens the own draft and hands back the exact JSON`,
    async run({ open }) {
      const { page } = await open();
      const saved = await ownDraft(page), hash = link(encoding, PRIVATE_TEXT);
      await Promise.all([page.waitForEvent('load'), page.evaluate((h) => { location.hash = h; }, hash)]);
      await ready(page);
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes[0].name), 'Mine Ω', 'the own diagram is open');
      assert.equal(await page.locator('#my-diagram').evaluate((b) => b.hidden), true);
      const toast = await page.locator('#toast span').textContent();
      assert.match(toast, NAMES_TYPE);
      assert.match(toast, /^Could not open the shared scenario\. /);
      await settle(page);
      assert.equal(await draft(page), saved, 'the draft is unchanged');
      assert.equal(await page.evaluate(() => location.hash), hash, 'the link stays in the address bar');
      const json = await shownJSON(page);
      assert.equal(json.text, PRIVATE_TEXT, 'the decoded link, character for character');
      assert.match(json.note, NAMES_TYPE);
    },
  })),
  {
    name: 'a saved draft with a node type this build lacks is kept, named and offered for copying after every reload',
    async run({ open }) {
      const stored = JSON.stringify({ graph: privateGateway() });
      const { page } = await open({ init: `if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('drylay.v1', ${JSON.stringify(stored)}); }` });
      for (let pass = 0; pass < 2; pass++) {
        assert.deepEqual(await page.evaluate(() => window.__drylay.G.nodes.map((n) => n.name)), T.template('platform', 'h').nodes.map((n) => n.name), 'the template is open');
        const toast = await page.locator('#toast span').textContent();
        assert.match(toast, /^Could not open the saved draft\. /);
        assert.match(toast, NAMES_TYPE);
        await settle(page);
        assert.equal(await draft(page), stored, `pass ${pass}: the stored draft is unchanged`);
        if (pass === 0) {
          await page.locator('#language').click();
          await page.locator('#language').click();
          await settle(page);
          assert.equal(await draft(page), stored, 'switching the language of the template does not replace the draft');
          await page.reload(); await ready(page);
        }
      }
      const json = await shownJSON(page);
      assert.equal(json.text, JSON.stringify(privateGateway()), 'the stored graph, as stored');
      assert.match(json.note, NAMES_TYPE);
    },
  },
  {
    name: 'a tab copy of a shared scenario with a node type this build lacks stays in the tab while the own draft opens',
    async run({ open }) {
      const { page } = await open();
      const saved = await ownDraft(page), graph = privateGateway();
      await page.evaluate((g) => history.replaceState({ drylaySharedDraft: g }, ''), graph);
      await page.reload(); await ready(page);
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes[0].name), 'Mine Ω');
      assert.match(await page.locator('#toast span').textContent(), NAMES_TYPE);
      await settle(page);
      assert.deepEqual(await page.evaluate(() => history.state.drylaySharedDraft), graph, 'the tab copy is kept');
      assert.equal(await draft(page), saved);
      assert.equal((await shownJSON(page)).text, JSON.stringify(graph));
    },
  },
  {
    name: 'a refused link stays recoverable from the JSON dialog after another message replaces its notice',
    async run({ open }) {
      const { page } = await open();
      await ownDraft(page);
      const hash = link('g', PRIVATE_TEXT);
      await Promise.all([page.waitForEvent('load'), page.evaluate((h) => { location.hash = h; }, hash)]);
      await ready(page);
      // An ordinary action replaces the notice: flushing a cache while the stand is paused.
      const llm = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'llm').id);
      await page.locator(`#nodes .node[data-id="${llm}"]`).click();
      await page.locator('#insp [data-chaos="flush"]').click();
      assert.equal(await page.locator('#toast span').textContent(), 'Run the simulation to see the effect.');
      assert.equal(await page.locator('#toast button').count(), 0);
      const dialog = await menuJSON(page);
      assert.equal(JSON.parse(dialog.text).nodes[0].name, 'Mine Ω', 'the dialog still exports the open diagram');
      assert.equal(dialog.offered, true);
      const json = await recovered(page);
      assert.equal(json.text, PRIVATE_TEXT, 'the decoded link, character for character');
      assert.match(json.note, NAMES_TYPE);
    },
  },
  {
    name: 'a refused draft stays recoverable from the JSON dialog after its notice expires and the diagram is edited',
    async run({ open }) {
      const stored = JSON.stringify({ graph: privateGateway() });
      const { page } = await open({ init: `if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('drylay.v1', ${JSON.stringify(stored)}); }` });
      await page.waitForFunction(() => !document.querySelector('#toast').classList.contains('show'), null, { timeout: 15000 });
      await ownDraft(page);
      const dialog = await menuJSON(page);
      assert.equal(JSON.parse(dialog.text).nodes[0].name, 'Mine Ω', 'the dialog exports the edited diagram');
      assert.equal(dialog.offered, true);
      const json = await recovered(page);
      assert.equal(json.text, JSON.stringify(privateGateway()), 'the refused draft, as it was stored');
      assert.match(json.note, NAMES_TYPE);
      await page.locator('#dlg-json [data-close]').click();
      await page.locator('#language').click();
      assert.equal(await page.locator('#json-rejected').textContent(), 'Показать отклонённый JSON', 'the action follows the language');
    },
  },
  {
    name: 'a corrupted link keeps the link in the address bar and the draft as it was',
    async run({ open }) {
      const { page } = await open();
      const saved = await ownDraft(page), hash = '#s=1g.H4sIAAAAAAAAA0tMSgEAQe6mSQQAAAA';
      await Promise.all([page.waitForEvent('load'), page.evaluate((h) => { location.hash = h; }, hash)]);
      await ready(page);
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes[0].name), 'Mine Ω');
      assert.match(await page.locator('#toast').textContent(), /^Could not open the shared scenario\. /);
      await settle(page);
      assert.equal(await page.evaluate(() => location.hash), hash);
      assert.equal(await draft(page), saved);
    },
  },
  {
    name: 'a client replaying a trace file opens and exports, but no start path advances the clock; embedded rows run',
    async run({ open }) {
      const { page } = await open();
      const file = withTrace('traces/private.jsonl');
      await loadJSON(page, JSON.stringify(file));
      await page.locator('#dlg-json').waitFor({ state: 'hidden' });
      assert.deepEqual(await exported(page), file, 'the path is kept and exported');
      const blocked = async (label) => {
        await frames(page);
        assert.deepEqual(await time(page), { t: 0, arrived: 0, running: 'false' }, label);
        const toast = await page.locator('#toast span').textContent();
        assert.match(toast, /^The run did not start\. "Product teams" replays traces\/private\.jsonl, a trace file the browser cannot read\. Run this scenario with the CLI, or embed the requests in the JSON as a trace array\.$/, label);
        await page.evaluate(() => { document.querySelector('#toast').classList.remove('show'); document.querySelector('#toast').innerHTML = ''; });
      };
      const sim = () => page.evaluate(() => { window.__sim ??= window.__drylay.sim; return window.__drylay.sim === window.__sim; });
      await sim();
      await page.locator('#run').click();
      await blocked('the Run button');
      await page.locator('body').press(' ');
      await blocked('the space key');
      await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      await page.locator('#insp [data-fast]').first().click();
      await blocked('a fast run');
      assert.equal(await page.locator('#st-prog').textContent(), '', 'no progress is shown');
      assert.equal(await sim(), true, 'the same session stays');

      // The repeat of an A/B baseline: saved on the embedded rows, then the client is pointed at a file. The editor offers
      // no field for the path, so the test changes the live graph directly.
      await loadJSON(page, JSON.stringify(withTrace(ROWS)));
      await page.locator('#dlg-json').waitFor({ state: 'hidden' });
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 0.5 && window.__drylay.sim.tot.arr > 0);
      await page.locator('#run').click();
      await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      await page.locator('#insp [data-ab="save"]').click();
      const before = await page.evaluate(() => { window.__sim = window.__drylay.sim; window.__drylay.G.nodes[0].trace = 'traces/private.jsonl'; return window.__drylay.sim.t; });
      await page.locator('#insp [data-ab="rerun"]').click();
      await frames(page);
      assert.deepEqual(await page.evaluate(() => ({ same: window.__drylay.sim === window.__sim, t: window.__drylay.sim.t })), { same: true, t: before }, 'the repeat does not start');
      assert.match(await page.locator('#toast span').textContent(), /^The run did not start\. "Product teams" replays traces\/private\.jsonl/);
    },
  },
  {
    name: 'the same client with embedded requests runs from the Run button and from a fast run',
    async run({ open }) {
      const { page } = await open();
      await loadJSON(page, JSON.stringify(withTrace(ROWS)));
      await page.locator('#dlg-json').waitFor({ state: 'hidden' });
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.tot.arr > 0);
      await page.locator('#run').click();
      await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      await page.locator('#insp [data-fast]').first().click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      assert.equal(await page.evaluate(() => window.__drylay.sim.tot.arr), ROWS.length);
    },
  },
];
