// Suite "history": undo and redo of diagram edits from the keyboard, the header and, on a narrow screen, the Scenario menu. Ctrl+Z / Cmd+Z undo, Ctrl+Shift+Z / Cmd+Shift+Z / Ctrl+Y redo. A text field keeps its own
// undo: the editor takes these keys only outside fields and dialogs. An input edit undone keeps the run, as the edit did.
import assert from 'node:assert/strict';

const ready = (page) => page.waitForFunction(() => window.__drylay && !document.body.inert);
const node = (page, id) => page.locator(`#nodes .node[data-id="${id}"]`);
const graph = (page) => page.evaluate(() => JSON.stringify({ nodes: window.__drylay.G.nodes.map((n) => [n.id, n.name, n.x, n.y, n.p]), edges: window.__drylay.G.edges.map((e) => [e.from, e.to]) }));
const count = (page) => page.evaluate(() => [window.__drylay.G.nodes.length, window.__drylay.G.edges.length]);
const keep = (page) => page.evaluate(() => { window.__kept = window.__drylay.sim; });
const same = (page) => page.evaluate(() => window.__drylay.sim === window.__kept);
const llmId = (page) => page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'llm').id);
const blur = (page) => page.evaluate(() => document.activeElement && document.activeElement.blur());
const buttons = (page) => page.evaluate(() => ['#undo', '#redo'].map((s) => { const b = document.querySelector(s); return { disabled: b.disabled, title: b.title, label: b.getAttribute('aria-label') }; }));
// The page writes the keys of its platform: ⌘ on a Mac, Ctrl elsewhere.
const isMac = (page) => page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
const names = (page) => page.evaluate(() => window.__drylay.G.nodes.map((n) => n.name));
// The node names of built-in templates in each language.
const NAMES = {
  platform: {
    en: ['Product apps', 'Assistant', 'LLM gateway', 'Agent', 'Tools', 'Router', 'LLM-1', 'LLM-2', 'External API'],
    ru: ['Продуктовые сервисы', 'Ассистент', 'LLM-шлюз', 'Агент', 'Инструменты', 'Роутер', 'LLM-1', 'LLM-2', 'Внешний API'],
  },
  gateway: {
    en: ['Product teams', 'LLM gateway', 'Router', 'LLM-1', 'LLM-2', 'LLM-3'],
    ru: ['Продуктовые команды', 'LLM-шлюз', 'Роутер', 'LLM-1', 'LLM-2', 'LLM-3'],
  },
  rag: {
    en: ['Knowledge base search', 'LLM gateway', 'RAG service', 'Embedder', 'Vector database', 'Reranker', 'Router', 'LLM-1', 'LLM-2'],
    ru: ['Поиск по базе знаний', 'LLM-шлюз', 'RAG-сервис', 'Эмбеддер', 'Векторная БД', 'Реранкер', 'Роутер', 'LLM-1', 'LLM-2'],
  },
};

export const checks = [
  {
    name: 'Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y undo and redo a new node, a call, a drag and a deletion while the run goes on',
    async run({ open }) {
      const { page } = await open();
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 0.2);
      await keep(page);
      const start = await graph(page), [nodes, edges] = await count(page);
      await page.locator('#pal [data-type="service"]').click();
      assert.deepEqual(await count(page), [nodes + 1, edges]);
      const added = await graph(page);
      await page.keyboard.press('Control+z');
      assert.equal(await graph(page), start, 'the new node is gone');
      await page.keyboard.press('Control+Shift+z');
      assert.equal(await graph(page), added, 'and back');
      await page.keyboard.press('Control+z');
      await page.keyboard.press('Control+y');
      assert.equal(await graph(page), added, 'Ctrl+Y redoes too');
      // A call from the client to the new service, through the inspector.
      const ids = await page.evaluate(() => [window.__drylay.G.nodes[0].id, window.__drylay.G.nodes.at(-1).id]);
      await node(page, ids[0]).click();
      await page.locator('#insp [data-act="link"]').click();
      await node(page, ids[1]).click();
      assert.deepEqual(await count(page), [nodes + 1, edges + 1]);
      await page.keyboard.press('Control+z');
      assert.equal(await graph(page), added, 'the call is gone');
      // A drag is one step.
      const box = await node(page, ids[1]).locator('.body').boundingBox();
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(box.x + 120, box.y + 140, { steps: 6 });
      await page.mouse.up();
      assert.notEqual(await graph(page), added);
      await page.keyboard.press('Control+z');
      assert.equal(await graph(page), added, 'the card is back where it was');
      // Delete takes the node and its calls; the toast offers the way back.
      const llm = await llmId(page);
      await node(page, llm).click();
      await page.keyboard.press('Delete');
      assert.equal(await page.locator('#toast span').textContent(), 'Node deleted with its calls');
      await page.locator('#toast button').click();
      assert.equal(await graph(page), added, 'the toast undoes the deletion');
      assert.equal(await same(page), true, 'every input edit and its undo kept the run');
      assert.ok(await page.evaluate(() => window.__drylay.sim.t > 0.2));
    },
  },
  {
    name: 'typing in a field is one step; inside a text field Ctrl+Z is the field\'s own undo',
    async run({ open }) {
      const { page } = await open();
      const llm = await llmId(page), price = () => page.evaluate((id) => window.__drylay.G.nodes.find((n) => n.id === id).p.costHour, llm);
      const was = await price(), [nodes] = await count(page);
      await page.locator('#pal [data-type="service"]').click();
      await node(page, llm).click();
      const field = page.locator('#insp [data-k="costHour"]');
      await field.selectText();
      await page.keyboard.type('345');
      assert.equal(await price(), 345);
      // Both modifiers reach the field; the platform's own (Cmd on a Mac) undoes the typing natively.
      await page.keyboard.press('Control+z');
      await page.keyboard.press('Meta+z');
      assert.equal(await count(page).then((c) => c[0]), nodes + 1, 'the diagram undo did not run inside the field');
      if (await isMac(page)) assert.notEqual(await field.inputValue(), '345', 'the field undid its own typing');
      await blur(page);
      const typed = await price();
      await field.fill('345');
      await blur(page);
      await page.keyboard.press('Control+z');
      assert.equal(await price(), typed, 'a committed value is one step');
      assert.equal(await field.inputValue(), String(typed), 'the open form shows the restored value');
      await page.keyboard.press('Control+z');
      assert.equal(await price(), was, 'the keystrokes typed into the field before are one step');
      await page.keyboard.press('Meta+Shift+z');
      assert.equal(await price(), typed, 'Cmd+Shift+Z redoes');
      await page.keyboard.press('Meta+z');
      assert.equal(await price(), was, 'Cmd+Z undoes');
    },
  },
  {
    name: 'each pick in a list or a checkbox that redraws the form is one step; the destinations a pick fills are in its step',
    async run({ open }) {
      const { page } = await open();
      const router = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'router').id);
      const dests = await page.evaluate((id) => window.__drylay.G.edges.filter((e) => e.from === id).map((e) => e.to), router);
      const p = () => page.evaluate((id) => { const { strategy, primary, standby, spill } = window.__drylay.G.nodes.find((n) => n.id === id).p; return { strategy, primary, standby, spill }; }, router);
      const field = (k) => page.locator(`#insp [data-k="${k}"]`);
      const undo = async () => { await blur(page); await page.keyboard.press('Control+z'); };
      const redo = async () => { await blur(page); await page.keyboard.press('Control+Shift+z'); };
      // The template's router has affinity; Least loaded is the start, as a step closed by selecting the router again.
      await node(page, router).click();
      await field('strategy').selectOption('least');
      await node(page, router).click();
      const start = { strategy: 'least', primary: '', standby: '', spill: true };
      assert.deepEqual(await p(), start);
      // There and back in one list: two steps, not one that cancels itself.
      await field('strategy').selectOption('rr');
      await field('strategy').selectOption('least');
      await undo();
      assert.equal((await p()).strategy, 'rr', 'the pick back is undone alone');
      assert.equal(await field('strategy').inputValue(), 'rr', 'the open form shows it');
      await undo();
      assert.deepEqual(await p(), start);
      await redo(); await redo();
      assert.deepEqual(await p(), start, 'redone, both picks');
      await field('strategy').selectOption('rr');
      await field('strategy').selectOption('affinity');
      await undo();
      assert.equal((await p()).strategy, 'rr');
      await undo();
      assert.equal((await p()).strategy, 'least');
      await redo();
      assert.equal((await p()).strategy, 'rr');
      await redo();
      assert.equal((await p()).strategy, 'affinity');
      // The checkbox shows or hides the fields that depend on it.
      await field('spill').uncheck();
      assert.equal(await field('spillGap').count(), 0);
      await field('spill').check();
      assert.equal(await field('spillGap').count(), 1);
      await undo();
      assert.deepEqual(await p(), { ...start, strategy: 'affinity', spill: false }, 'the second click is undone alone');
      await undo();
      assert.deepEqual(await p(), { ...start, strategy: 'affinity' });
      await undo();
      assert.equal((await p()).strategy, 'rr', 'the checkbox clicks took no list pick with them');
      await redo();
      // Primary / standby takes the first two destinations in the same step; each later pick of one is its own step.
      await field('strategy').selectOption('standby');
      const filled = { ...start, strategy: 'standby', primary: dests[0], standby: dests[1] };
      assert.deepEqual(await p(), filled);
      await field('primary').selectOption(dests[1]);
      await field('primary').selectOption(dests[2]);
      await undo();
      assert.deepEqual(await p(), { ...filled, primary: dests[1], standby: dests[0] }, 'the swap is a step of its own');
      await undo();
      assert.deepEqual(await p(), filled);
      await undo();
      assert.deepEqual(await p(), { ...start, strategy: 'affinity' }, 'the filled destinations go with the pick that filled them');
      await redo(); await redo(); await redo();
      assert.deepEqual(await p(), { ...filled, primary: dests[2], standby: dests[0] });
    },
  },
  {
    name: 'the Undo and Redo buttons say what they do with their shortcut and are off when there is nothing to do',
    async run({ open }) {
      const { page } = await open();
      const mac = await isMac(page), undoKeys = mac ? '⌘Z' : 'Ctrl+Z', redoKeys = mac ? '⇧⌘Z' : 'Ctrl+Shift+Z';
      assert.deepEqual(await buttons(page), [
        { disabled: true, title: `Undo (${undoKeys})`, label: 'Undo' },
        { disabled: true, title: `Redo (${redoKeys} or Ctrl+Y)`, label: 'Redo' },
      ]);
      const start = await graph(page);
      await page.locator('#pal [data-type="service"]').click();
      assert.deepEqual((await buttons(page)).map((b) => b.disabled), [false, true]);
      await page.locator('#undo').click();
      assert.equal(await graph(page), start);
      assert.deepEqual((await buttons(page)).map((b) => b.disabled), [true, false]);
      await page.locator('#redo').click();
      assert.deepEqual((await buttons(page)).map((b) => b.disabled), [false, true]);
      await page.locator('#language').click();
      assert.deepEqual((await buttons(page)).map((b) => [b.title, b.label]), [[`Отменить (${undoKeys})`, 'Отменить'], [`Повторить (${redoKeys} или Ctrl+Y)`, 'Повторить']]);
    },
  },
  {
    name: 'a new diagram from a template is undone by Ctrl+Z and redone by Ctrl+Shift+Z, each time as a new paused run',
    async run({ open }) {
      const { page } = await open();
      const start = await graph(page);
      await page.locator('#menu summary').click();
      await page.locator('[data-tpl="rag"]').click();
      const rag = await graph(page);
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 0.2);
      await keep(page);
      await blur(page);
      await page.keyboard.press('Control+z');
      assert.equal(await graph(page), start);
      assert.deepEqual([await same(page), await page.evaluate(() => window.__drylay.sim.t), await page.locator('#run').textContent()], [false, 0, 'Run']);
      await page.keyboard.press('Control+Shift+z');
      assert.equal(await graph(page), rag);
    },
  },
  {
    name: 'after a language switch, undo and redo bring back built-in templates in the new language, and the next switch renames them again',
    async run({ open }) {
      const { page } = await open();
      const shape = (page) => page.evaluate(() => JSON.stringify({ nodes: window.__drylay.G.nodes.map((n) => [n.id, n.type, n.x, n.y, n.p]), edges: window.__drylay.G.edges }));
      const startShape = await shape(page);
      assert.deepEqual(await names(page), NAMES.platform.en);
      await page.locator('#menu summary').click();
      await page.locator('[data-tpl="rag"]').click();
      const ragShape = await shape(page);
      assert.deepEqual(await names(page), NAMES.rag.en);
      await page.locator('#language').click();
      assert.deepEqual(await names(page), NAMES.rag.ru);
      await blur(page);
      await page.keyboard.press('Control+z');
      assert.deepEqual(await names(page), NAMES.platform.ru, 'undo brings back the earlier template in Russian');
      assert.equal(await shape(page), startShape, 'with its data as it was');
      await page.keyboard.press('Control+Shift+z');
      assert.deepEqual(await names(page), NAMES.rag.ru, 'redo brings back RAG in Russian');
      assert.equal(await shape(page), ragShape);
      await page.locator('#language').click();
      assert.deepEqual(await names(page), NAMES.rag.en, 'the next switch renames the template again');
      await blur(page);
      await page.keyboard.press('Control+z');
      assert.deepEqual(await names(page), NAMES.platform.en);
    },
  },
  {
    name: 'a language switch never renames a name the user typed, even one that reads like a template name',
    async run({ open }) {
      const { page } = await open();
      const router = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'router').id);
      await node(page, router).click();
      await page.locator('#insp [data-name]').fill('LLM gateway');
      await blur(page);
      const custom = NAMES.platform.en.map((n) => (n === 'Router' ? 'LLM gateway' : n));
      assert.deepEqual(await names(page), custom);
      await page.locator('#language').click();
      assert.deepEqual(await names(page), custom, 'the edited diagram keeps every name');
      await page.keyboard.press('Control+z');
      assert.deepEqual(await names(page), NAMES.platform.ru, 'the untouched template before the edit is in Russian');
      await page.keyboard.press('Control+Shift+z');
      assert.deepEqual(await names(page), custom, 'redo brings the typed names back as typed');
      await page.locator('#language').click();
      assert.deepEqual(await names(page), custom);
      await page.keyboard.press('Control+z');
      assert.deepEqual(await names(page), NAMES.platform.en);
    },
  },
  {
    name: 'a narrow touchscreen window offers Undo and Redo in the Scenario menu, off when there is nothing to do, in both languages',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 } });
      const pop = page.locator('#menu .pop');
      const item = (name) => pop.getByRole('button', { name, exact: true });
      const state = async (undo, redo) => [await item(undo).isVisible(), await item(undo).isDisabled(), await item(redo).isVisible(), await item(redo).isDisabled()];
      assert.deepEqual([await page.locator('#undo').isVisible(), await page.locator('#redo').isVisible()], [false, false], 'the header has no room for its buttons');
      await page.locator('#menu summary').click();
      assert.deepEqual(await state('Undo', 'Redo'), [true, true, true, true], 'both are on offer and off before any change');
      await page.locator('#menu summary').click();
      const start = await graph(page);
      await page.locator('#pal [data-type="service"]').click();
      const added = await graph(page);
      await page.locator('#menu summary').click();
      assert.deepEqual(await state('Undo', 'Redo'), [true, false, true, true]);
      await item('Undo').click();
      assert.equal(await graph(page), start, 'Undo takes the new node back');
      assert.equal(await page.locator('#menu').evaluate((d) => d.open), false, 'the menu closes, as after every command');
      await page.locator('#menu summary').click();
      assert.deepEqual(await state('Undo', 'Redo'), [true, true, true, false]);
      await item('Redo').click();
      assert.equal(await graph(page), added, 'Redo brings it back');
      await page.locator('#language').click();
      await page.locator('#menu summary').click();
      assert.deepEqual(await state('Отменить', 'Повторить'), [true, false, true, true], 'the same commands in Russian');
      const { page: wide } = await open();
      await wide.locator('#menu summary').click();
      assert.deepEqual([await wide.locator('#menu .pop').getByRole('button', { name: 'Undo', exact: true }).isVisible(), await wide.locator('#undo').isVisible()], [false, true],
        'a wide window keeps them in the header only');
    },
  },
];
