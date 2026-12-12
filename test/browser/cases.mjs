// Suite "cases": the bundled cases open from the Scenario menu and from ?case=<slug> links, in both languages, from
// disk with the network off and over HTTP. A case is a link: it never replaces the saved draft. Its edits belong to its
// history entry, like an edited share link, and "Return to my diagram" brings the draft back. A share link wins over a
// case, an unknown case says so and opens the draft.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const repo = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const i18n = require('../../i18n.js');
const { readCases } = require('../../ui/case-pack.js');
const { createCaseCatalog } = require('../../ui/cases.js');
const { inspectDocument, exportScenario } = require('../../scenario/document.js');
const { registry } = require('../../nodes/index.js');

const catalog = createCaseCatalog(readCases(repo));
// What the editor exports right after it opens a document: the document read by the scenario rules and written back.
const opened = (doc) => exportScenario(inspectDocument(doc, registry).graph);
const inLang = (lang, f) => { i18n.set(lang); try { return f(); } finally { i18n.set('en'); } };

const ready = (page) => page.waitForFunction(() => window.__drylay && !document.body.inert);
async function exported(page) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  const text = await page.locator('#json').inputValue();
  await page.locator('#dlg-json [data-close]').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
  return JSON.parse(text);
}
const draft = (page) => page.evaluate(() => localStorage.getItem('drylay.v1'));
async function rename(page, name) {
  await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes[0].id }));
  await page.locator('#insp [data-name]').fill(name);
  await page.evaluate(() => window.__drylay.select(null));
}
// A link with the scenario in its fragment, written without compression as an old editor wrote it.
const shareHash = (graph) => '#s=1j.' + Buffer.from(JSON.stringify(graph)).toString('base64url');
const menuCases = (page) => page.evaluate(() => [...document.querySelectorAll('#case-menu a')].map((a) => ({ slug: a.dataset.case, text: a.textContent, href: a.getAttribute('href') })));
async function navigate(page, action) {
  await Promise.all([page.waitForEvent('load'), action()]);
  await ready(page);
}
const caseParam = (page) => page.evaluate(() => new URL(location.href).searchParams.get('case'));
// What the page says about the open case: the card's heading, the variant it marks as current and whether it says the
// case was changed, the case the Scenario menu marks as current, and the case the history entry keeps for a reload.
const caseState = (page) => page.evaluate(() => {
  const el = document.querySelector('#insp .case-card');
  return {
    card: el ? el.querySelector('h3').textContent : null,
    current: el?.querySelector('.variants [aria-current]')?.textContent ?? null,
    changed: !!el && /You changed this case/.test(el.textContent),
    menu: document.querySelector('#case-menu [aria-current]')?.dataset.case ?? null,
    entry: history.state?.drylayCase ?? null,
  };
});
const noCase = { card: null, current: null, changed: false, menu: null, entry: null };
async function chooseTemplate(page, name) {
  await page.locator('#menu summary').click();
  await page.locator(`#menu [data-tpl="${name}"]`).click();
}
async function importJSON(page, doc) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  await page.locator('#json').fill(JSON.stringify(doc));
  await page.locator('#json-load').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
}
const addNode = async (page) => { await page.locator('#pal [data-type="service"]').click(); await page.locator('#cv').click({ position: { x: 5, y: 5 } }); };

export const checks = [
  {
    name: 'the Scenario menu lists every bundled case in English and Russian as a link to ?case=<slug>',
    async run({ open }) {
      const { page } = await open();
      for (const lang of ['en', 'ru']) {
        if (lang === 'ru') await page.locator('#language').click();
        await page.locator('#menu summary').click();
        const want = inLang(lang, () => catalog.list());
        assert.equal(want.length, 12);
        assert.deepEqual(await menuCases(page), want.map((c) => ({ slug: c.slug, text: c.title, href: `?case=${c.slug}` })));
        assert.equal(await page.locator('#case-menu a').first().isVisible(), true);
        await page.locator('#menu summary').click();
      }
    },
  },
  {
    name: 'a case from the menu opens its scenario as a link: the draft stays, edits stay in the tab, Return to my diagram brings the draft back',
    async run({ open }) {
      const { page } = await open();
      await rename(page, 'Mine Ω');
      await page.waitForFunction(() => /Mine Ω/.test(localStorage.getItem('drylay.v1') || ''));
      const mine = await draft(page);
      await page.locator('#menu summary').click();
      await navigate(page, () => page.locator('#case-menu a[data-case="timestamp-in-prompt"]').click());
      assert.equal(await caseParam(page), 'timestamp-in-prompt');
      assert.deepEqual(await exported(page), opened(catalog.document('timestamp-in-prompt')));
      assert.equal(await page.locator('#my-diagram').getAttribute('hidden'), null, 'the way back is offered');
      await rename(page, 'Case edit Ω');
      await page.waitForTimeout(500);
      assert.equal(await draft(page), mine, 'an edited case does not replace the draft');
      await navigate(page, () => page.reload());
      assert.equal((await exported(page)).nodes[0].name, 'Case edit Ω', 'the edit belongs to this tab entry');
      await page.locator('#menu summary').click();
      await navigate(page, () => page.locator('#my-diagram').click());
      assert.equal(await caseParam(page), null);
      assert.equal((await exported(page)).nodes[0].name, 'Mine Ω');
      assert.equal(await draft(page), mine);
    },
  },
  {
    // Chromium drops a history.replaceState made while the page unloads for a reload, so a committed change must reach
    // the history entry when it is made, not at pagehide.
    name: 'an undo in an edited case is kept by a reload made right after it, and the saved draft stays as it was',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt&lang=en' });
      const original = opened(catalog.document('timestamp-in-prompt'));
      assert.equal(original.nodes.length, 6);
      const mine = await draft(page);
      await page.locator('#pal [data-type="service"]').click();
      await page.waitForFunction(() => history.state?.drylayCase?.edited === true && history.state.drylaySharedDraft.nodes.length === 7);
      await page.locator('#cv').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press('Control+z');
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), 6, 'the undo restored the case in the page');
      await navigate(page, () => page.reload());
      assert.deepEqual(await exported(page), original, 'the reload shows the undone case, not the edit before it');
      await page.keyboard.press('Control+Shift+z');
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), 6, 'the reload starts a new undo history');
      await page.locator('#pal [data-type="service"]').click();
      await navigate(page, () => page.reload());
      assert.equal((await exported(page)).nodes.length, 7, 'a node added right before a reload is kept');
      assert.equal(await draft(page), mine, 'the saved draft never holds the case');
    },
  },
  {
    name: 'a case undone to its original shows its variant as current again, in the page, after a reload and in Russian',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt&lang=en' });
      const copy = catalog.copy('timestamp-in-prompt'), ru = inLang('ru', () => catalog.copy('timestamp-in-prompt'));
      // The variant the card marks as current, and whether it says the case was changed.
      const card = () => page.evaluate(() => {
        const el = document.querySelector('#insp .case-card');
        return { current: el.querySelector('.variants [aria-current]')?.textContent ?? null, changed: /You changed this case|Вы изменили кейс/.test(el.textContent) };
      });
      const original = { current: `A: ${copy.variants.a}`, changed: false }, changed = { current: null, changed: true };
      assert.deepEqual(await card(), original);
      await page.locator('#pal [data-type="service"]').click();
      await page.locator('#cv').click({ position: { x: 5, y: 5 } });
      assert.deepEqual(await card(), changed, 'an added node changes the case');
      await page.keyboard.press('Control+z');
      assert.deepEqual(await card(), original, 'the exact undo is variant A again');
      assert.equal(await page.evaluate(() => history.state.drylayCase.edited), false);
      await page.waitForTimeout(430);
      await navigate(page, () => page.reload());
      assert.deepEqual(await card(), original, 'and after a reload');
      await page.locator('#language').click();
      assert.deepEqual(await card(), { current: `A: ${ru.variants.a}`, changed: false }, 'and in Russian');
      await page.locator('#language').click();
      // A field typed back to its value leaves the case as it was; any other value changes it.
      const name = await page.evaluate(() => window.__drylay.G.nodes[0].name);
      await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes[0].id }));
      await page.locator('#insp [data-name]').fill(name + ' Ω');
      await page.waitForFunction(() => history.state.drylayCase.edited === true);
      await page.locator('#insp [data-name]').fill(name);
      await page.waitForFunction(() => history.state.drylayCase.edited === false);
      await page.evaluate(() => window.__drylay.select(null));
      assert.deepEqual(await card(), original, 'a name typed back is the original');
      await page.locator('#pal [data-type="service"]').click();
      await page.locator('#cv').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press('Control+z');
      await page.keyboard.press('Control+Shift+z');
      assert.deepEqual(await card(), changed, 'the redo is the edit again');
      await navigate(page, () => page.reload());
      assert.deepEqual(await card(), changed, 'and stays one after a reload');
      assert.equal((await exported(page)).nodes.length, 7);
    },
  },
  {
    name: 'a case replaced by a template is no longer current, and the toast, Ctrl+Z and Redo move its case in and out with the diagram, across a reload',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt&variant=b' });
      const mine = await draft(page), copy = catalog.copy('timestamp-in-prompt');
      const caseB = { card: `Case: ${copy.title}`, current: `B: ${copy.variants.b}`, changed: false, menu: 'timestamp-in-prompt', entry: { slug: 'timestamp-in-prompt', variant: 'b', edited: false } };
      assert.deepEqual(await caseState(page), caseB);
      await chooseTemplate(page, 'gateway');
      assert.deepEqual(await caseState(page), noCase, 'the template is not the case');
      // An edit after the replacement: the toast takes it back with the replacement.
      await addNode(page);
      await page.locator('#toast button').click();
      assert.deepEqual(await exported(page), opened(catalog.document('timestamp-in-prompt', 'b')));
      assert.deepEqual(await caseState(page), caseB, 'the toast brings the case back');
      await navigate(page, () => page.reload());
      assert.deepEqual(await caseState(page), caseB, 'and a reload keeps it');
      await chooseTemplate(page, 'rag');
      await page.keyboard.press('Control+z');
      assert.deepEqual(await caseState(page), caseB, 'Ctrl+Z brings the case back');
      await page.keyboard.press('Control+Shift+z');
      assert.deepEqual(await caseState(page), noCase, 'the redo is the template again');
      await navigate(page, () => page.reload());
      assert.deepEqual(await caseState(page), noCase, 'and a reload keeps the template');
      assert.equal(await draft(page), mine, 'the saved draft never holds the case or the template');
    },
  },
  {
    name: 'an edited case replaced by a template and then by its own JSON comes back step by step as the edited case, then as its variant',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt' });
      const copy = catalog.copy('timestamp-in-prompt'), slug = 'timestamp-in-prompt';
      const caseA = { card: `Case: ${copy.title}`, current: `A: ${copy.variants.a}`, changed: false, menu: slug, entry: { slug, variant: 'a', edited: false } };
      const edited = { ...caseA, current: null, changed: true, entry: { slug, variant: 'a', edited: true } };
      await addNode(page);
      assert.deepEqual(await caseState(page), edited);
      await chooseTemplate(page, 'rag');
      // A JSON that reads exactly like the case's variant is still an import: the editor does not guess where it came from.
      await importJSON(page, catalog.document(slug));
      assert.deepEqual(await exported(page), opened(catalog.document(slug)));
      assert.deepEqual(await caseState(page), noCase, 'an import is not the case');
      await page.keyboard.press('Control+z');
      assert.deepEqual(await caseState(page), noCase, 'one undo is the template');
      await page.keyboard.press('Control+z');
      assert.deepEqual(await caseState(page), edited, 'two undos are the edited case');
      await page.keyboard.press('Control+z');
      assert.deepEqual(await caseState(page), caseA, 'three undos are its variant');
      await page.keyboard.press('Control+Shift+z');
      assert.deepEqual(await caseState(page), edited, 'redo is the edited case');
      await page.keyboard.press('Control+Shift+z');
      assert.deepEqual(await caseState(page), noCase, 'and then the template');
      await page.keyboard.press('Control+Shift+z');
      assert.deepEqual(await caseState(page), noCase, 'and then the import');
    },
  },
  {
    name: 'after a language switch the case links ask for the new language, and the menu, a variant, a reload and Return to my diagram keep the language chosen',
    async run({ open }) {
      const lang = (page) => page.evaluate(() => document.documentElement.lang);
      for (const [start, next] of [['ru', 'en'], ['en', 'ru']]) {
        const { page } = await open({ hash: `?lang=${start}&case=timestamp-in-prompt` });
        assert.equal(await lang(page), start);
        await page.locator('#language').click();
        assert.equal(await lang(page), next);
        const want = inLang(next, () => catalog.list()).map((c) => ({ slug: c.slug, text: c.title, href: `?lang=${next}&case=${c.slug}` }));
        assert.deepEqual(await menuCases(page), want, `${start} → ${next}: the menu links ask for ${next}`);
        const variant = page.locator('#insp .case-card .variants a');
        assert.equal(await variant.getAttribute('href'), `?lang=${next}&case=timestamp-in-prompt&variant=b`);
        await page.evaluate(() => { window.__noReload = true; });
        await variant.click();
        assert.equal(await page.evaluate(() => window.__noReload), true, 'variant B switches in-place without reloading the page');
        assert.deepEqual([await lang(page), await page.evaluate(() => location.search)], [next, `?lang=${next}&case=timestamp-in-prompt&variant=b`], 'variant B opens in the new language');
        await page.locator('#menu summary').click();
        await navigate(page, () => page.locator('#case-menu a[data-case="percentiles-keep-outcomes"]').click());
        assert.equal(await lang(page), next, 'a case from the menu opens in it');
        await navigate(page, () => page.reload());
        assert.equal(await lang(page), next, 'and a reload keeps it');
        // Switched back: from disk the address keeps naming the language it was opened in.
        await page.locator('#language').click();
        await page.locator('#menu summary').click();
        await navigate(page, () => page.locator('#my-diagram').click());
        assert.deepEqual([await lang(page), await caseParam(page)], [start, null], 'Return to my diagram keeps the language chosen last');
      }
    },
  },
  {
    name: 'a case link from an address without ?lang= stays without it, and the language chosen on the page still holds after it',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt' });
      await page.locator('#language').click();
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'ru');
      assert.equal(await page.locator('#insp .case-card .variants a').getAttribute('href'), '?case=timestamp-in-prompt&variant=b');
      await page.locator('#menu summary').click();
      const link = page.locator('#case-menu a[data-case="percentiles-keep-outcomes"]');
      assert.equal(await link.getAttribute('href'), '?case=percentiles-keep-outcomes');
      await navigate(page, () => link.click());
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'ru');
    },
  },
  {
    name: 'a held Ctrl+Z writes the history entry once at its first press and once after its last repeat',
    async run({ open }) {
      const init = `{ const replace = history.replaceState; window.__writes = 0; history.replaceState = function (...a) { window.__writes++; return replace.apply(this, a); }; }`;
      const { page } = await open({ hash: '?case=timestamp-in-prompt&lang=en', init });
      for (let i = 0; i < 6; i++) await page.locator('#pal [data-type="service"]').click();
      await page.locator('#cv').click({ position: { x: 5, y: 5 } });
      const before = await page.evaluate(() => window.__writes);
      await page.keyboard.down('Control');
      for (let i = 0; i < 6; i++) await page.keyboard.down('z');
      await page.keyboard.up('z');
      await page.keyboard.up('Control');
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), 6, 'the held key undid every added node');
      assert.equal(await page.evaluate(() => window.__writes) - before, 1, 'the repeats wait for a pause');
      await page.waitForFunction(() => history.state.drylaySharedDraft.nodes.length === 6);
      assert.equal(await page.evaluate(() => window.__writes) - before, 2, 'the last repeat is saved after the pause');
    },
  },
  {
    name: 'a deep link opens either variant; the run summary names the case, its question, both variants and the CLI check',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt&variant=b' });
      assert.deepEqual(await exported(page), opened(catalog.document('timestamp-in-prompt', 'b')));
      assert.deepEqual((await exported(page)).events, [{ t: 0, do: 'bust', node: 'n1' }], 'variant B prepends the timestamp at 0 s');
      const card = page.locator('#insp .case-card');
      const copy = catalog.copy('timestamp-in-prompt');
      assert.equal(await card.locator('h3').textContent(), `Case: ${copy.title}`);
      assert.equal(await card.locator('.q').textContent(), copy.question);
      const variants = await card.locator('.variants a, .variants [aria-current]').evaluateAll((els) => els.map((el) => ({ text: el.textContent, href: el.getAttribute('href'), current: el.getAttribute('aria-current') })));
      assert.deepEqual(variants, [
        { text: `A: ${copy.variants.a}`, href: '?case=timestamp-in-prompt', current: null },
        { text: `B: ${copy.variants.b}`, href: null, current: 'true' },
      ]);
      assert.match(await card.textContent(), /drylay case run timestamp-in-prompt/);
      assert.match(await card.textContent(), /600 s after a 60 s warmup, 5 seeds/);
      await page.locator('#language').click();
      const ru = inLang('ru', () => catalog.copy('timestamp-in-prompt'));
      assert.equal(await card.locator('h3').textContent(), `Кейс: ${ru.title}`);
      assert.equal(await card.locator('.q').textContent(), ru.question);
    },
  },
  {
    // On a narrow screen the run summary is a drawer over the canvas, shown only for a selection. A case link opens it,
    // so the question and the variants are seen before anything else; the close button gives the canvas back.
    name: 'at 390×844 a case link opens the run summary with the question and visibly separate variants, and its close button shows the canvas',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 }, hash: '?lang=ru&case=timestamp-in-prompt' });
      const ru = inLang('ru', () => catalog.copy('timestamp-in-prompt'));
      const card = page.locator('#insp .case-card');
      assert.equal(await card.locator('.q').isVisible(), true, 'the question is visible on load');
      assert.equal(await card.locator('.q').textContent(), ru.question);
      assert.equal(await card.locator('.variants').isVisible(), true, 'the variants are visible on load');
      // Visible means on screen: each variant lies inside the part of the drawer the window shows, not below its fold.
      const shown = await card.locator('.variants > *').evaluateAll((els) => {
        const d = document.querySelector('#insp').getBoundingClientRect();
        const top = Math.max(d.top, 0), bottom = Math.min(d.bottom, innerHeight), left = Math.max(d.left, 0), right = Math.min(d.right, innerWidth);
        return els.map((el) => { const r = el.getBoundingClientRect(); return { text: el.textContent, inside: r.width > 0 && r.height > 0 && r.top >= top - 0.5 && r.bottom <= bottom + 0.5 && r.left >= left - 0.5 && r.right <= right + 0.5, r: [r.left, r.top, r.right, r.bottom], drawer: [left, top, right, bottom] }; });
      });
      assert.equal(shown.length, 2);
      for (const v of shown) assert.ok(v.inside, `“${v.text}” is inside the visible drawer: ${JSON.stringify(v)}`);
      assert.equal(await page.locator('#insp .x').isVisible(), true, 'the drawer can be closed');
      const items = await card.locator('.variants > *').evaluateAll((els) => els.map((el) => {
        const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return { text: el.textContent, current: el.getAttribute('aria-current'), left: r.left, right: r.right, top: r.top, bottom: r.bottom, weight: Number(s.fontWeight) };
      }));
      assert.deepEqual(items.map((i) => i.text), [`A: ${ru.variants.a}`, `B: ${ru.variants.b}`]);
      const [a, b] = items;
      const gap = Math.max(b.left - a.right, b.top - a.bottom);
      assert.ok(gap >= 4, `A and B are visibly apart, side by side or one under the other: ${JSON.stringify(items)}`);
      assert.equal(a.current, 'true');
      assert.ok(a.weight > b.weight, `the current variant stands out from the link: ${a.weight} vs ${b.weight}`);
      // Every node of the case diagram (including LLM-3) stays visible above the drawer without overlapping #insp.
      const nodesBox = await page.evaluate(() => {
        const insp = document.querySelector('#insp').getBoundingClientRect();
        const cv = document.querySelector('#cv').getBoundingClientRect();
        return [...document.querySelectorAll('#nodes .node')].map((g) => {
          const r = g.querySelector('.body').getBoundingClientRect();
          const nm = g.querySelector('.nm');
          return { id: g.dataset.id, shown: nm.textContent, label: nm.getAttribute('aria-label') || '', top: r.top, bottom: r.bottom, left: r.left, right: r.right, inspTop: insp.top, cvTop: cv.top, cvLeft: cv.left, cvRight: cv.right };
        });
      });
      assert.equal(nodesBox.length, 6);
      const wantRu = ['Продуктовые команды', 'LLM-шлюз', 'Роутер', 'LLM-1', 'LLM-2', 'LLM-3'];
      for (let i = 0; i < wantRu.length; i++) {
        assert.ok(nodesBox[i].label === wantRu[i] || nodesBox[i].label.endsWith(' ' + wantRu[i]), `RU case shows Russian display name on canvas: ${nodesBox[i].label} vs ${wantRu[i]}`);
      }
      for (const n of nodesBox) {
        assert.ok(n.top >= n.cvTop - 0.5, `node ${n.shown} is below top edge of canvas: ${JSON.stringify(n)}`);
        assert.ok(n.bottom <= n.inspTop + 0.5, `node ${n.shown} does not overlap #insp: ${JSON.stringify(n)}`);
        assert.ok(n.left >= n.cvLeft - 0.5 && n.right <= n.cvRight + 0.5, `node ${n.shown} fits horizontally: ${JSON.stringify(n)}`);
      }
      // Underlying scenario JSON keeps original English names so --set/--event and isOriginalCase() stay unbroken.
      assert.deepEqual(await page.evaluate(() => window.__drylay.G.nodes.map((n) => n.name)), ['Product teams', 'LLM gateway', 'Router', 'LLM-1', 'LLM-2', 'LLM-3']);
      await page.locator('#insp .x').click();
      assert.equal(await page.locator('#insp').isVisible(), false, 'the close button hides the drawer');
      assert.equal(await page.locator('#cv').isVisible(), true, 'the canvas stays');
      assert.equal(await page.locator('#nodes .node').first().isVisible(), true, 'the diagram is visible');
      assert.equal(await page.locator('.chartbox').isVisible(), true, 'the chart strip comes back');
    },
  },
  {
    name: 'at 390×844 an unknown case or a share link with a case does not open the run summary on load',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 }, hash: '?lang=ru&case=nope' });
      assert.equal(await page.locator('#insp').isVisible(), false, 'an unknown case opens the draft without the drawer');
      const linked = { dir: 'v', cfg: { thr: 75 }, nodes: [{ id: 'c', type: 'source', name: 'Linked Ω', x: 40, y: 40 }], edges: [] };
      const { page: shared } = await open({ viewport: { width: 390, height: 844 }, hash: '?lang=ru&case=timestamp-in-prompt' + shareHash(linked) });
      assert.equal((await exported(shared)).nodes[0].name, 'Linked Ω');
      assert.equal(await shared.locator('#insp').isVisible(), false, 'the share link wins and opens without the drawer');
    },
  },
  {
    name: 'a case with a trace file replays its requests in the browser',
    async run({ open }) {
      const { page } = await open({ hash: '?case=replica-prefix-cache' });
      assert.equal(await page.locator('#toast').isVisible(), false, 'no notice about local trace files');
      const arrived = await page.evaluate(() => { const { sim } = window.__drylay; while (sim.t < 18 - 1e-9) sim.step(0.01); return sim.summary(75, true).arr; });
      assert.equal(arrived, 3, 'all three requests of trace.jsonl arrive');
    },
  },
  {
    name: 'an unknown case says so and opens the saved draft; a share link wins over a case',
    async run({ open }) {
      const saved = { dir: 'h', cfg: { thr: 75 }, nodes: [{ id: 'c', type: 'source', name: 'Saved Ω', x: 40, y: 40 }], edges: [] };
      const { page } = await open({ hash: '?case=no-such-case', init: `localStorage.setItem('drylay.v1', ${JSON.stringify(JSON.stringify({ graph: saved }))})` });
      assert.equal((await exported(page)).nodes[0].name, 'Saved Ω', 'the saved draft opens');
      assert.match(await page.locator('#toast span').textContent(), /^There is no bundled case “no-such-case”\. The Scenario menu lists the cases\.$/);
      assert.equal(await page.locator('#my-diagram').getAttribute('hidden'), '', 'a draft has no way back');
      const linked = { dir: 'h', cfg: { thr: 75 }, nodes: [{ id: 'c', type: 'source', name: 'Linked Ω', x: 40, y: 40 }], edges: [] };
      const { page: shared } = await open({ hash: '?case=timestamp-in-prompt' + shareHash(linked) });
      assert.equal((await exported(shared)).nodes[0].name, 'Linked Ω');
      assert.equal(await shared.locator('#insp .case-card').count(), 0, 'no case card for a shared diagram');
      const { page: variant } = await open({ hash: '?case=timestamp-in-prompt&variant=z' });
      assert.match(await variant.locator('#toast span').textContent(), /^The case “timestamp-in-prompt” has no variant “z”\./);
    },
  },
  {
    name: 'saving a baseline on variant A preserves it across the A→B switch, replays variant B events and clears on another case',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt' });
      await page.locator('#insp [data-fast="600"]').first().click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await page.locator('#insp [data-ab="save"]').click();
      const baseCol = () => page.locator('#st-ab tbody tr').evaluateAll((trs) => trs.map((tr) => tr.children[1].textContent));
      const savedBase = await baseCol();
      // Switch via the real variant B link (in-place, no page reload).
      await page.evaluate(() => { window.__noReload = true; });
      await page.locator('#insp .case-card .variants a').click();
      assert.equal(await page.evaluate(() => window.__noReload), true, 'A→B switch happens without reloading');
      assert.equal(await page.evaluate(() => new URL(location.href).searchParams.get('variant')), 'b');
      assert.deepEqual(await baseCol(), savedBase, 'baseline column survives A→B navigation');
      const staleCells = await page.locator('#st-ab tbody tr').evaluateAll((trs) => trs.map((tr) => [tr.children[2].textContent, tr.children[3].textContent]));
      for (const pair of staleCells) assert.deepEqual(pair, ['—', '—'], 'variant B starts stale until replayed');
      // Replaying for the same duration runs variant B's own bust event and shows the cache drop.
      await page.locator('#insp [data-ab="rerun"]').click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      assert.equal(await page.evaluate(() => window.__drylay.sim.R('n1').bust), true, 'variant B ran its own bust event');
      const hitDelta = await page.locator('#st-ab tbody tr').last().locator('td').nth(2).textContent();
      assert.match(hitDelta, /^−\d+%/, `cache hit share dropped vs variant A: ${hitDelta}`);
      // Switching to a different case clears the stored baseline.
      await page.locator('#menu summary').click();
      await navigate(page, () => page.locator('#case-menu a[data-case="percentiles-keep-outcomes"]').click());
      assert.equal(await page.locator('#st-ab table.ab').count(), 0, 'another case does not inherit timestamp-in-prompt baseline');
    },
  },
  {
    name: 'the top-level Cases menu lists all bundled cases in EN and RU, stays mutually exclusive with Scenario and closes on Escape',
    async run({ open }) {
      const { page } = await open();
      assert.equal(await page.locator('#cases-menu summary').isVisible(), true);
      assert.equal(await page.locator('#cases-menu summary').textContent(), 'Cases');
      await page.locator('#cases-menu summary').click();
      assert.equal(await page.locator('#cases-pop a').count(), 12);
      assert.equal(await page.locator('#cases-pop a').first().isVisible(), true);
      await page.locator('#menu summary').click();
      assert.deepEqual(await page.evaluate(() => [document.querySelector('#cases-menu').open, document.querySelector('#menu').open]), [false, true], 'opening Scenario closes Cases');
      await page.locator('#cases-menu summary').click();
      assert.deepEqual(await page.evaluate(() => [document.querySelector('#cases-menu').open, document.querySelector('#menu').open]), [true, false], 'opening Cases closes Scenario');
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.querySelector('#cases-menu').open), false, 'Escape closes Cases menu');
      await page.locator('#language').click();
      assert.equal(await page.locator('#cases-menu summary').textContent(), 'Кейсы');
    },
  },

  {
    name: 'a validated case shows what its measurements cover in the language of the page',
    async run({ open }) {
      const slug = 'inferencex-glm5-decode', dir = new URL(`../../cases/${slug}/`, import.meta.url);
      const note = JSON.parse(readFileSync(new URL('scenario.json', dir), 'utf8')).basisNote;
      const ru = JSON.parse(readFileSync(new URL('case.json', dir), 'utf8')).translations.ru[note];
      const { page } = await open({ hash: `?case=${slug}&lang=ru` });
      await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      assert.equal(await page.locator('#insp .basis-scope').textContent(), ru);
      const columns = page.locator('.case-ab').getByRole('columnheader');
      assert.deepEqual(await columns.allTextContents(), ['Метрика', 'A']);
      assert.match(await page.locator('#k-basis').evaluate((b) => b.parentNode.title), new RegExp(ru.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      await page.locator('#language').click();
      await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      assert.equal(await page.locator('#insp .basis-scope').textContent(), note);
      assert.deepEqual(await columns.allTextContents(), ['Metric', 'A']);
    },
  },
  {
    name: 'in the compact desktop inspector both reference and saved results keep the change column in view',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 980, height: 800 }, hash: '?case=retry-storm&lang=en' });
      const fits = (selector) => page.locator(selector).evaluate((t) => {
        const r = t.getBoundingClientRect();
        return r.width > 0 && r.right <= t.parentElement.getBoundingClientRect().right + 1;
      });
      assert.ok(await fits('.case-ab'), 'case reference');
      await page.locator('.case-run [data-fast]').click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await page.locator('#insp [data-ab="save"]').click();
      assert.ok(await fits('#st-ab table'), 'saved run');
      await page.locator('#language').click();
      assert.ok(await fits('#st-ab table'), 'saved run in Russian');
    },
  },
  {
    name: 'a case link shows the precomputed 5-seed A/B table immediately at t=0:00 in EN and RU',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt' });
      const table = page.locator('#insp .case-card table.case-ab');
      assert.equal(await table.isVisible(), true, '5-seed A/B table is visible at t=0:00');
      const columns = table.getByRole('columnheader');
      assert.deepEqual(await columns.allTextContents(), ['Metric', 'A', 'B', 'Δ']);
      assert.equal(await columns.last().getAttribute('aria-label'), 'Change, %');
      assert.ok((await table.locator('tbody tr').count()) >= 4);
      assert.equal(await page.locator('#clock').textContent(), '0:00');
      assert.equal(await page.locator('#insp .case-card .case-ans').isVisible(), true);
      await page.locator('#language').click();
      assert.equal(await page.locator('#insp .case-card table.case-ab').isVisible(), true);
      assert.match(await page.locator('#insp .case-card table.case-ab').textContent(), /кэша|TTFT/);
      assert.deepEqual(await columns.allTextContents(), ['Метрика', 'A', 'B', 'Δ']);
      assert.equal(await columns.last().getAttribute('aria-label'), 'Изменение, %');
    },
  },
  {
    name: 'a #s= share link with ab shows the instant A/B table and switches the diagram between A and B',
    async run({ open }) {
      const { execFileSync } = await import('node:child_process');
      const url = execFileSync(process.execPath, [new URL('../../cli.js', import.meta.url).pathname, 'share', new URL('../../scenarios/gateway.json', import.meta.url).pathname, '--set-b', '@router.strategy=rr'], { encoding: 'utf8' }).trim();
      const hash = new URL(url).hash;
      const { page } = await open({ hash });
      assert.equal(await page.locator('#insp .case-card table.case-ab').isVisible(), true, 'shared A/B table renders at t=0:00');
      assert.equal(await page.evaluate(() => window.__drylay.sim.g.nodes.find((n) => n.type === 'router').p.strategy), 'affinity');
      await page.locator('#insp .case-card [data-shared-ab="b"]').click();
      assert.equal(await page.evaluate(() => window.__drylay.sim.g.nodes.find((n) => n.type === 'router').p.strategy), 'rr');
      await page.locator('#insp .case-card [data-shared-ab="a"]').click();
      assert.equal(await page.evaluate(() => window.__drylay.sim.g.nodes.find((n) => n.type === 'router').p.strategy), 'affinity');
    },
  },
  {
    name: 'a #s= link with invalid setA resets sharedAB without leaving a card, and ab.baseDoc from a link is ignored',
    async run({ open }) {
      const { encode } = (await import('../../ui/share.js')).default;
      const gw = JSON.parse(readFileSync(new URL('../../scenarios/gateway.json', import.meta.url), 'utf8'));
      // 1. Broken setA + valid setB: must fall back to draft with no stale .case-card.
      const brokenHash = await encode({ ...gw, ab: { setA: ['@llm.nope=1'], setB: ['@router.strategy=rr'] } });
      const { page } = await open({ hash: brokenHash });
      assert.equal(await page.locator('#insp .case-card').count(), 0, 'failed #s= link leaves no stale sharedAB card');
      // 2. Malicious ab.baseDoc in link must be ignored; switching B uses the validated graph, not ab.baseDoc.
      const spoofed = JSON.parse(JSON.stringify(gw));
      spoofed.nodes[0].name = 'SPOOFED-NODE';
      const spoofHash = await encode({ ...gw, ab: { baseDoc: spoofed, setB: ['@router.strategy=rr'] } });
      const { page: p2 } = await open({ hash: spoofHash });
      await p2.locator('#insp .case-card [data-shared-ab="b"]').click();
      assert.notEqual(await p2.evaluate(() => window.__drylay.sim.g.nodes[0].name), 'SPOOFED-NODE', 'ab.baseDoc from link is ignored');
    },
  },
  {
    name: 'leaving a static /cases/<slug>/ page via My diagram routes back to the root editor and opens the saved draft',
    targets: ['http'],
    async run({ open }) {
      const { createServer } = await import('node:http');
      const { mkdtempSync, rmSync } = await import('node:fs');
      const os = await import('node:os');
      const { stageSite } = require('../../scripts/stage-site.js');
      const dir = mkdtempSync(path.join(os.tmpdir(), 'drylay-staged-cases-'));
      let srv;
      try {
        stageSite(repo, dir);
        const indexHtml = readFileSync(path.join(dir, 'index.html'));
        const caseHtml = readFileSync(path.join(dir, 'cases', 'timestamp-in-prompt', 'index.html'));
        srv = createServer((req, res) => {
          const { pathname } = new URL(req.url, 'http://x');
          if (pathname === '/' || pathname === '/index.html') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(indexHtml);
          if (pathname === '/cases/timestamp-in-prompt/' || pathname === '/cases/timestamp-in-prompt/index.html') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(caseHtml);
          res.writeHead(404).end('not found');
        });
        await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${srv.address().port}/`;
        const { page } = await open({ href: base });
        await rename(page, 'Mine Ω');
        await page.waitForFunction(() => /Mine Ω/.test(localStorage.getItem('drylay.v1') || ''));
        await navigate(page, () => page.goto(`${base}cases/timestamp-in-prompt/?lang=ru`));
        assert.equal(await page.locator('#insp .case-card').isVisible(), true);
        assert.equal(await page.evaluate(() => document.documentElement.lang), 'ru');
        await page.locator('#menu summary').click();
        await navigate(page, () => page.locator('#my-diagram').click());
        const after = new URL(page.url());
        assert.equal(after.pathname, '/', 'routed back to root editor');
        assert.equal(after.search, '?lang=ru', 'kept language query');
        assert.equal((await exported(page)).nodes[0].name, 'Mine Ω', 'saved workspace draft opened');
        assert.equal(await page.locator('#insp .case-card').count(), 0, 'case card cleared');
      } finally {
        if (srv) srv.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'reloading a shared embedded-trace link preserves traceRate for A-only and A/B variants',
    async run({ open }) {
      const { encode } = (await import('../../ui/share.js')).default;
      const doc = opened(catalog.document('replica-prefix-cache'));
      // 1. A-only link (--set traffic=2): edit clears #s= and saves drylaySharedDraft; reload must keep traceRate=2.
      const aOnlyHash = await encode({ ...doc, ab: { setA: ['traffic=2'] } });
      const { page } = await open({ hash: aOnlyHash });
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes[0].traceRate), 2);
      await page.locator('#pal [data-type="service"]').click();
      await page.waitForFunction(() => !location.hash && history.state?.drylayTraceRates);
      await navigate(page, () => page.reload());
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes[0].traceRate), 2, 'A-only traceRate survives reload');
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), doc.nodes.length + 1);
      // 2. A/B link (--set-b traffic=3): switch to B, reload keeps traceRate=3 + summary; switch back to A clears it.
      const abHash = await encode({
        ...doc,
        ab: { setB: ['traffic=3'], summary: { a: { ttft95: 0.5 }, b: { ttft95: 1.5 }, duration: 60, warmup: 0, seeds: 1 } },
      });
      const { page: p2 } = await open({ hash: abHash });
      assert.equal(await p2.evaluate(() => window.__drylay.G.nodes[0].traceRate ?? null), null);
      await p2.locator('#insp .case-card [data-shared-ab="b"]').click();
      assert.equal(await p2.evaluate(() => window.__drylay.G.nodes[0].traceRate), 3);
      await navigate(p2, () => p2.reload());
      assert.equal(await p2.evaluate(() => window.__drylay.G.nodes[0].traceRate), 3, 'B variant traceRate survives reload');
      assert.equal(await p2.locator('#insp .case-card table.case-ab').isVisible(), true);
      await p2.locator('#insp .case-card [data-shared-ab="a"]').click();
      assert.equal(await p2.evaluate(() => window.__drylay.G.nodes[0].traceRate ?? null), null);
      await navigate(p2, () => p2.reload());
      assert.equal(await p2.evaluate(() => window.__drylay.G.nodes[0].traceRate ?? null), null, 'switching back to A clears traceRate');
    },
  },
  {
    name: 'Share dialog builds an A/B link from a saved baseline and an embed iframe snippet for cases and custom diagrams',
    async run({ open }) {
      // 1. Unmodified bundled case shares canonical /cases/<slug>/ URL and embed snippet uses short ?case=...&embed=1.
      const { page: pCase } = await open({ hash: '?case=timestamp-in-prompt' });
      await pCase.locator('#menu summary').click();
      await pCase.locator('#share').click();
      await pCase.locator('#dlg-share').waitFor({ state: 'visible' });
      await pCase.waitForFunction(() => /\/cases\/timestamp-in-prompt\/|\?case=timestamp-in-prompt/.test(document.querySelector('#share-url').value));
      await pCase.locator('#share-embed summary').click();
      const initialCode = await pCase.locator('#share-embed-code').inputValue();
      assert.match(initialCode, /<iframe src="[^"]*\?case=timestamp-in-prompt&amp;embed=1&amp;theme=(light|dark)"/);
      await pCase.locator('#share-embed-theme').selectOption('dark');
      await pCase.locator('#share-embed-auto').check();
      const updatedCode = await pCase.locator('#share-embed-code').inputValue();
      assert.match(updatedCode, /theme=dark&amp;autorun=1/);

      // 2. Browser A/B share from saved baseline: save baseline, edit diagram, Share A/B, open link, switch A <-> B, reload.
      const { page } = await open();
      await page.evaluate(() => {
        const { sim } = window.__drylay;
        for (let i = 0; i < 300; i++) sim.step(0.01);
        window.__drylay.select({ kind: 'stand' });
      });
      await page.locator('#insp [data-ab="save"]').click();
      const origName = await page.evaluate(() => window.__drylay.G.nodes[0].name);
      await rename(page, 'Variant B Ω');
      await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      await page.locator('#insp [data-ab="share"]').click();
      await page.locator('#dlg-share').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#share-ab-row').isVisible(), true, 'A/B toggle is visible when baseline differs');
      assert.equal(await page.locator('#share-ab-toggle').isChecked(), true, 'A/B toggle is checked');
      await page.waitForFunction(() => document.querySelector('#share-url').value.includes('#s='));
      const shareHref = await page.locator('#share-url').inputValue();
      const abHash = new URL(shareHref).hash;
      const { page: peer } = await open({ hash: abHash });
      assert.equal(await peer.locator('#insp .case-card').isVisible(), true, 'recipient sees A/B card');
      assert.equal(await peer.evaluate(() => window.__drylay.G.nodes[0].name), origName, 'starts on baseline A');
      await peer.locator('#insp .case-card [data-shared-ab="b"]').click();
      assert.equal(await peer.evaluate(() => window.__drylay.G.nodes[0].name), 'Variant B Ω', 'switches to variant B');
      await navigate(peer, () => peer.reload());
      assert.equal(await peer.evaluate(() => window.__drylay.G.nodes[0].name), 'Variant B Ω', 'reload keeps variant B');
      await peer.locator('#insp .case-card [data-shared-ab="a"]').click();
      assert.equal(await peer.evaluate(() => window.__drylay.G.nodes[0].name), origName, 'switches back to baseline A');

      // 3. Cross-variant case baseline (save baseline in variant A -> navigate to variant B) keeps baseline.graph for Share A/B.
      const { page: pCross } = await open({ hash: '?case=timestamp-in-prompt' });
      await pCross.evaluate(() => { for (let i = 0; i < 300; i++) window.__drylay.sim.step(0.01); window.__drylay.select({ kind: 'stand' }); });
      await pCross.locator('#insp [data-ab="save"]').click();
      await pCross.locator('#insp .case-card .variants a').click();
      await pCross.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      assert.equal(await pCross.locator('#insp [data-ab="share"]').isVisible(), true, 'Share A/B is available after A->B case switch');
      await pCross.locator('#insp [data-ab="share"]').click();
      await pCross.locator('#dlg-share').waitFor({ state: 'visible' });
      assert.equal(await pCross.locator('#share-ab-toggle').isChecked(), true);

      // 4. Oversized diagram (> 256 nodes): share.encode fails and embed stays hidden/disabled even on option change.
      const { page: pBig } = await open();
      await pBig.evaluate(() => {
        const g = window.__drylay.G;
        for (let i = g.nodes.length; i < 260; i++) g.nodes.push({ id: 'extra' + i, type: 'service', name: 'S' + i, x: 0, y: 0, p: {} });
      });
      await pBig.locator('#menu summary').click();
      await pBig.locator('#share').click();
      await pBig.locator('#dlg-share').waitFor({ state: 'visible' });
      await pBig.waitForFunction(() => document.querySelector('#share-msg').textContent.length > 0);
      assert.equal(await pBig.locator('#share-embed').isHidden(), true, 'embed is hidden when share.encode fails');
      assert.equal(await pBig.locator('#share-embed-code').inputValue(), '', 'embed code is cleared on failure');
      assert.equal(await pBig.locator('#share-embed-copy').isDisabled(), true, 'embed copy button is disabled on failure');
    },
  },
  {
    name: 'switching case A/B variants happens in-place without reload, keeps live run and speed, and supports Back/Forward and reload',
    async run({ open }) {
      const { page } = await open({ hash: '?case=timestamp-in-prompt&lang=en' });
      await page.evaluate(() => { window.__noReload = true; });
      await page.locator('[data-sp="16"]').click();
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 2, null, { timeout: 15000 });
      // Click Variant B while running at 16×: stays on same document, keeps running at 16×, runs variant B bust event.
      await page.locator('#insp .case-card .variants a').click();
      assert.equal(await page.evaluate(() => window.__noReload), true, 'A→B did not reload');
      assert.equal(await page.evaluate(() => new URL(location.href).searchParams.get('variant')), 'b');
      assert.equal(await page.locator('[data-sp="16"]').getAttribute('aria-pressed'), 'true', '16× speed preserved');
      assert.equal(await page.locator('#run').getAttribute('aria-pressed'), 'true', 'live run continues on variant B');
      await page.waitForFunction(() => window.__drylay.sim.t > 1 && window.__drylay.sim.R('n1').bust === true, null, { timeout: 15000 });
      // Browser Back returns to Variant A without reload; Forward returns to Variant B without reload.
      await page.evaluate(() => window.__drylay.setRunning(false));
      await page.goBack();
      await page.waitForFunction(() => !new URL(location.href).searchParams.has('variant'));
      assert.equal(await page.evaluate(() => window.__noReload), true, 'Back switched to A without reload');
      assert.equal(await page.locator('#insp .case-card .variants [aria-current]').textContent().then((t) => t.startsWith('A:')), true);
      await page.goForward();
      await page.waitForFunction(() => new URL(location.href).searchParams.get('variant') === 'b');
      assert.equal(await page.evaluate(() => window.__noReload), true, 'Forward switched to B without reload');
      assert.equal(await page.locator('#insp .case-card .variants [aria-current]').textContent().then((t) => t.startsWith('B:')), true);
      // Reloading after in-place switch loads Variant B directly.
      await navigate(page, () => page.reload());
      assert.equal(await page.evaluate(() => new URL(location.href).searchParams.get('variant')), 'b');
      assert.equal(await page.locator('#insp .case-card .variants [aria-current]').textContent().then((t) => t.startsWith('B:')), true);

      // Ctrl+Z after A→B syncs ?variant= URL back to A.
      await page.locator('#insp .case-card .variants a').click();
      assert.equal(await page.evaluate(() => new URL(location.href).searchParams.has('variant')), false);
      await page.keyboard.press('Control+z');
      assert.equal(await page.evaluate(() => new URL(location.href).searchParams.get('variant')), 'b', 'Ctrl+Z restores ?variant=b in URL');

      // gpu-burst-to-api fast-forward shows full-run TTFT p95 & External API spend, and A→B carries fast-forward over.
      const { page: pBurst } = await open({ hash: '?case=gpu-burst-to-api&lang=en' });
      await pBurst.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      await pBurst.locator('#insp [data-fast="120"]').click();
      await pBurst.waitForFunction(() => /External API spend/.test(document.querySelector('#insp')?.textContent || '') && /TTFT p50 \/ p95/.test(document.querySelector('#st-money')?.textContent || ''), null, { timeout: 15000 });
      await pBurst.locator('#insp .case-card .variants a').click();
      await pBurst.waitForFunction(() => Math.round(window.__drylay.sim.t) >= 120, null, { timeout: 15000 });
      assert.equal(await pBurst.evaluate(() => Math.round(window.__drylay.sim.t)), 120, 'A→B carries completed 120s fast-forward over to variant B');

      // Back + Ctrl+Z after editing variant B does NOT apply B's strategy onto A.
      await pBurst.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      await pBurst.locator('#cfg-thr').fill('65');
      await pBurst.goBack();
      await pBurst.waitForFunction(() => !new URL(location.href).searchParams.has('variant'));
      await pBurst.keyboard.press('Control+z');
      assert.equal(await pBurst.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'router').p.strategy), 'standby', 'Back + Ctrl+Z keeps variant A strategy');

      // Theme toggle in menu does NOT leak ?theme= into URL on A→B.
      await pBurst.locator('#menu summary').click();
      await pBurst.locator('#menu-theme').click();
      await pBurst.locator('#insp .case-card .variants a').click();
      assert.equal(await pBurst.evaluate(() => new URL(location.href).searchParams.has('theme')), false, 'manual theme does not leak into URL');

      // Space on .kpi.errs does NOT start simulation.
      await pBurst.evaluate(() => window.__drylay.setRunning(false));
      await pBurst.locator('.kpi.errs').focus();
      await pBurst.keyboard.press('Space');
      assert.equal(await pBurst.locator('#run').getAttribute('aria-pressed'), 'false', 'Space on .kpi.errs does not start simulation');
    },
  },
];
