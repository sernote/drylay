// Suite "editor": the live editor through its own controls. Input edits keep the run; a new diagram gets a new one.
// The form, the palette, the diagram, the live panels and the keyboard keep their behavior in both orientations.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const T = require('../../types.js');
const { DAY } = require('../../sim.js');

async function importJSON(page, graph) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  await page.locator('#json').fill(JSON.stringify(graph));
  await page.locator('#json-load').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
}
async function exported(page) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  const text = await page.locator('#json').inputValue();
  await page.locator('#dlg-json [data-close]').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
  return JSON.parse(text);
}
const node = (page, id) => page.locator(`#nodes .node[data-id="${id}"]`);
// The inspector's "Current" list as label → value.
const live = (page) => page.evaluate(() => {
  const out = {}, dl = document.querySelector('#live');
  dl.querySelectorAll('dt').forEach((dt) => { out[dt.textContent] = dt.nextElementSibling.textContent; });
  return out;
});
const runState = (page) => page.evaluate(() => ({ text: document.querySelector('#run').textContent, pressed: document.querySelector('#run').getAttribute('aria-pressed') }));
// Remembers the open run in the page; same() tells whether it is still the open one.
const keep = (page) => page.evaluate(() => { window.__kept = window.__drylay.sim; });
const same = (page) => page.evaluate(() => window.__drylay.sim === window.__kept);

// Two requests at 0 s reach one slot of guardrails with a 2 s check. The backend is on the diagram but not connected.
const QUEUE = {
  dir: 'h', cfg: { thr: 75 },
  nodes: [
    { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, trace: [{ t: 0, prompt: 100, out: 10 }, { t: 0, prompt: 100, out: 10 }] },
    { id: 'g', type: 'guardrails', name: 'Check', x: 280, y: 40, p: { conc: 1, ms: 2000, blockPct: 0 } },
    { id: 'b', type: 'service', name: 'Backend', x: 520, y: 40 },
  ],
  edges: [{ id: 'e1', from: 'c', to: 'g' }],
};

// A cascade router with two LLM destinations, laid out for each orientation.
const CASCADE = {
  h: { router: [280, 140], a: [520, 30], b: [520, 250] },
  v: { router: [220, 20], a: [20, 180], b: [420, 180] },
};
const cascade = (dir) => {
  const at = CASCADE[dir];
  return {
    dir, cfg: { thr: 75 },
    nodes: [
      { id: 'r', type: 'router', name: 'Router', x: at.router[0], y: at.router[1], p: { strategy: 'cascade' } },
      { id: 'a', type: 'llm', name: 'Model A', x: at.a[0], y: at.a[1] },
      { id: 'b', type: 'llm', name: 'Model B', x: at.b[0], y: at.b[1] },
    ],
    edges: [{ id: 'ra', from: 'r', to: 'a' }, { id: 'rb', from: 'r', to: 'b' }],
  };
};
// Where a call from a router (54 px high) to an LLM card (104 px high, 180 px wide) is drawn: the wire leaves the
// router's port and stops 7 px before the target, and the cascade role sits by the target on the side the wire
// does not come from.
function wire(dir, from, to) {
  const W = 180, v = dir === 'v';
  const p = v ? { x: from.x + W / 2, y: from.y + 54 } : { x: from.x + W, y: from.y + 27 };
  const q = v ? { x: to.x + W / 2, y: to.y } : { x: to.x, y: to.y + 52 };
  const end = v ? { x: q.x, y: q.y - 7 } : { x: q.x - 7, y: q.y };
  const role = v ? (p.x < q.x - 20 ? { x: q.x + 8, y: q.y - 11, a: 'start' } : { x: q.x - 8, y: q.y - 11, a: 'end' })
    : (p.y > q.y + 20 ? { x: q.x - 6, y: q.y - 8, a: 'end' } : { x: q.x - 6, y: q.y + 16, a: 'end' });
  return { start: `M${p.x},${p.y}`, end: `${end.x},${end.y}`, role: { x: String(role.x), y: String(role.y), anchor: role.a } };
}
// A call by its two node IDs, e.g. 'ra' for r → a: an imported diagram gets new call IDs.
const drawn = (page, ends) => page.evaluate(([from, to]) => {
  const id = window.__drylay.G.edges.find((e) => e.from === from && e.to === to).id;
  const el = document.querySelector(`#edges .edge[data-id="${id}"]`), d = el.querySelector('.wire').getAttribute('d'), role = el.querySelector('.role');
  return { start: d.split(' ')[0], end: d.split(' ').at(-1), role: { x: role.getAttribute('x'), y: role.getAttribute('y'), anchor: role.getAttribute('text-anchor') }, label: role.textContent, ord: el.querySelector('.ord').textContent };
}, [...ends]);
const at = (page, id) => page.evaluate((id) => { const n = window.__drylay.G.nodes.find((x) => x.id === id); return { x: n.x, y: n.y }; }, id);


// Holds the page's zero-delay timeouts while window.__hold is set: the test decides when a fast-forward's next chunk
// runs, and can call a retained one late. Other timeouts (toasts, the draft) run as usual.
const HOLD = () => {
  const real = window.setTimeout;
  window.__held = []; window.__hold = false;
  window.setTimeout = function (f, d, ...rest) {
    if (window.__hold && !d && typeof f === 'function') { window.__held.push(f); return 0; }
    return real.call(this, f, d, ...rest);
  };
};
// A client sends traffic to a cascade router with two LLM destinations; the scenario takes the small model down at
// 30 s and brings it back at 90 s.
const REPLAY = {
  dir: 'h', cfg: { thr: 75 },
  nodes: [
    { id: 's', type: 'source', name: 'Client', x: 40, y: 140, p: { rps: 4 } },
    { id: 'r', type: 'router', name: 'Router', x: 280, y: 140, p: { strategy: 'cascade' } },
    { id: 'a', type: 'llm', name: 'Model A', x: 520, y: 30 },
    { id: 'b', type: 'llm', name: 'Model B', x: 520, y: 250 },
  ],
  edges: [{ id: 'sr', from: 's', to: 'r' }, { id: 'ra', from: 'r', to: 'a' }, { id: 'rb', from: 'r', to: 'b' }],
  events: [{ t: 30, do: 'kill', node: 'a' }, { t: 90, do: 'restore', node: 'a' }],
};
// A day takes many chunks; ten minutes of this small diagram may take one or two.
const DAY_FAST = `#insp [data-fast="${DAY}"]`, TEN_MINUTES = '#insp [data-fast="600"]';
const stand = (page) => page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
// What a late callback could change, as the page shows it: which run is shown and its clock, the job's own clock, the
// KPIs, the diagram, the panel with the progress line and the A/B table, and the chunks waiting.
const view = (page) => page.evaluate(() => {
  const { sim, G } = window.__drylay, q = (s) => document.querySelector(s);
  return {
    shown: sim === window.__live ? 'live' : sim === window.__job ? 'job' : 'other', t: sim.t, jobT: window.__job.t,
    clock: q('#clock').textContent, kpis: [...document.querySelectorAll('.kpi b')].map((b) => b.textContent).join('|'),
    graph: JSON.stringify(G), insp: q('#insp').innerHTML, held: window.__held.length,
  };
});
// A live run of the replay diagram, paused after a second, with its baseline saved; then a fast-forward of a day
// whose first chunk has run and whose next chunk is held.
async function busy(page) {
  await importJSON(page, REPLAY);
  await page.locator('#run').click();
  await page.waitForFunction(() => window.__drylay.sim.t > 1);
  await page.locator('#run').click();
  await stand(page);
  await page.locator('#insp [data-ab="save"]').click();
  await page.evaluate(() => { window.__live = window.__drylay.sim; window.__liveT = window.__drylay.sim.t; window.__held = []; window.__hold = true; });
  await page.locator(DAY_FAST).click();
  const job = await page.evaluate((T) => {
    window.__job = window.__drylay.sim;
    return { held: window.__held.length, own: window.__job !== window.__live, part: window.__job.t > 0 && window.__job.t < T, progress: document.querySelector('#st-prog').textContent };
  }, DAY);
  assert.deepEqual({ ...job, progress: undefined }, { held: 1, own: true, part: true, progress: undefined }, 'one chunk ran on a run of its own, the next one waits');
  assert.match(job.progress, /^Simulating /);
}
// Takes the first held chunk, the job's retained callback, out of the queue; late() then calls it.
const retain = (page) => page.evaluate(() => { window.__late = window.__held.shift(); });
const late = (page) => page.evaluate(() => window.__late());
const STOPPED = 'Fast-forward stopped. Start it again for a complete result.';
// Every normal way to change the inputs while the job runs. Each must stop the job before the change: the earlier
// run is shown again with its clock, the baseline stays, and the change reaches that run.
const EDITS = {
  'a parameter in the inspector': async (page) => {
    await node(page, 'a').click();
    await page.locator('#insp [data-k="costHour"]').fill('9');
  },
  'a drag that changes the cascade order': async (page) => {
    const box = await node(page, 'b').locator('.body').boundingBox(), target = await node(page, 'a').locator('.body').boundingBox();
    const x0 = box.x + box.width / 3, y0 = box.y + box.height / 3;
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move(x0, target.y - box.height, { steps: 8 });
    await page.mouse.up();
    assert.equal(await page.evaluate(() => window.__live.cascadeRoles('r').small.to), 'b', 'the earlier run takes the new order');
  },
  'a new call': async (page) => {
    await node(page, 's').click();
    await page.locator('#insp [data-act="link"]').click();
    await node(page, 'a').click();
    assert.equal(await page.evaluate(() => window.__drylay.G.edges.some((e) => e.from === 's' && e.to === 'a')), true);
  },
  'a fault button': async (page) => {
    await node(page, 'b').click();
    await page.locator('#insp [data-chaos="down"]').click();
    assert.deepEqual(await page.evaluate(() => [window.__live.R('b').down, window.__job.R('b').down]), [true, false], 'the fault reaches the earlier run only');
    assert.equal(await page.locator('#insp [data-chaos="down"]').textContent(), 'Restore node');
  },
  'Ctrl+D on the keyboard': async (page) => {
    await node(page, 'b').click();
    await page.keyboard.press('Control+d');
    assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), 5);
  },
  'Delete on the keyboard': async (page) => {
    await node(page, 'b').click();
    await page.keyboard.press('Delete');
    assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), 3);
  },
  'closing the tab': async (page) => {
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  },
};
// Ways that end the job and the earlier run with it, or start the next job.
const ENDS = {
  'Reset': async (page) => { await page.locator('#reset').click(); },
  'Run and Pause': async (page) => { await page.locator('#run').click(); await page.locator('#run').click(); },
  'a new diagram from a template': async (page) => { await page.locator('#menu summary').click(); await page.locator('[data-tpl="rag"]').click(); },
  'an imported diagram': async (page) => { await importJSON(page, REPLAY); },
  'the next fast-forward': async (page) => { await stand(page); await page.locator(DAY_FAST).click(); },
};

// The primary / standby demo: one request every 2 s, Cache A down from 60 s to 120 s.
const STANDBY = JSON.parse(require('node:fs').readFileSync(require('node:path').join(path0(), 'scenarios/standby.json'), 'utf8'));
function path0() { return require('node:path').join(require('node:path').dirname(new URL(import.meta.url).pathname), '..', '..'); }
// Steps the paused run to t seconds and reselects the node, so the inspector redraws its live list.
async function stepTo(page, t, id) {
  await page.evaluate((t) => { const { sim } = window.__drylay; while (sim.t < t - 1e-9) sim.step(0.01); }, t);
  await node(page, 'clients').click();
  await node(page, id).click();
}
const roleLabels = (page) => page.evaluate(() => {
  const { G } = window.__drylay, out = {};
  for (const e of G.edges.filter((x) => x.from === 'ingress')) out[e.to] = document.querySelector(`#edges .edge[data-id="${e.id}"] .role`).textContent;
  return out;
});

export const checks = [
  {
    name: 'large overviews reserve motion for the inspected flow and restore it on zoom',
    async run({ open }) {
      const { graph } = require('../scale.js');
      const { page } = await open({ viewport: { width: 1280, height: 800 } });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const motion = () => page.locator('.edge.live .flow').evaluateAll((lines) =>
        lines.filter((line) => getComputedStyle(line).animationName !== 'none').length);
      async function load(size) {
        await importJSON(page, graph(size));
        await page.locator('[data-z="fit"]').click();
        await page.locator('#run').click();
        await page.waitForFunction(() => document.querySelectorAll('.edge.live').length >= 2);
        await page.locator('#run').click();
      }
      await load(48);
      assert.equal(await motion(), 0);
      assert.ok(await page.locator('.edge.live .lbl').first().textContent(), 'rates remain on the overview');
      await page.evaluate(() => window.__drylay.select({ kind: 'edge', id: document.querySelector('.edge.live').dataset.id }));
      assert.equal(await motion(), 1, 'only the selected edge has an animation');
      for (let i = 0; i < 5; i++) await page.locator('[data-z="in"]').click();
      assert.ok(await motion() >= 2, 'the detail view keeps every live path');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await motion(), 0);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await load(24);
      assert.ok(await motion() >= 2, 'a smaller board still shows motion at overview zoom');
    },
  },
  {
    name: 'primary / standby demo: exact requests per cache router at 60, 120 and 180 s, roles on the calls, distinct roles and a stale role kept',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, STANDBY);
      await node(page, 'ingress').click();
      const fields = () => page.evaluate(() => [...document.querySelectorAll('#insp [data-k]')].map((el) => el.dataset.k).join());
      assert.equal(await fields(), 'strategy,primary,standby,failover');
      const choice = (k) => page.evaluate((k) => { const el = document.querySelector(`#insp [data-k="${k}"]`); return { value: el.value, options: [...el.options].map((o) => o.textContent) }; }, k);
      assert.deepEqual(await choice('primary'), { value: 'cacheA', options: ['Not selected', 'Cache A', 'Cache B'] });
      assert.deepEqual(await choice('standby'), { value: 'cacheB', options: ['Not selected', 'Cache A', 'Cache B'] });
      assert.deepEqual(await roleLabels(page), { cacheA: 'primary', cacheB: 'standby' });
      const counts = async () => { const l = await live(page); return [l['Cache A · primary'], l['Cache B · standby']]; };
      await stepTo(page, 59.9, 'ingress');
      assert.deepEqual(await counts(), ['30 requests', '0 requests'], 'healthy: the standby receives none');
      await stepTo(page, 119.9, 'ingress');
      assert.deepEqual(await counts(), ['30 requests', '30 requests'], 'primary offline: new requests go to the standby');
      assert.deepEqual(await roleLabels(page), { cacheA: 'off', cacheB: 'standby' });
      await stepTo(page, 179.9, 'ingress');
      assert.deepEqual(await counts(), ['60 requests', '30 requests'], 'restored: new requests go to the primary again');
      // Choosing the standby's node as primary swaps the roles: the two stay distinct.
      await page.locator('#insp [data-k="primary"]').selectOption('cacheB');
      assert.deepEqual([(await choice('primary')).value, (await choice('standby')).value], ['cacheB', 'cacheA']);
      let back = await exported(page);
      assert.deepEqual(back.nodes.find((n) => n.id === 'ingress').p, { ...STANDBY.nodes.find((n) => n.id === 'ingress').p, primary: 'cacheB', standby: 'cacheA' });
      // A saved and reopened scenario keeps the roles; so does a moved card.
      await importJSON(page, back);
      const before = await exported(page);
      const box = await node(page, 'cacheB').boundingBox();
      await page.mouse.move(box.x + 40, box.y + 20); await page.mouse.down();
      await page.mouse.move(box.x + 40, box.y - 300, { steps: 8 }); await page.mouse.up();   // Cache B now sits above Cache A
      back = await exported(page);
      assert.ok(back.nodes[3].y < before.nodes[2].y, 'the card moved above Cache A');
      assert.deepEqual([back.nodes[1].p.primary, back.nodes[1].p.standby], ['cacheB', 'cacheA']);
      // A role whose call was deleted stays as written and shows as missing until the user picks another node.
      const edge = await page.evaluate(() => window.__drylay.G.edges.find((e) => e.from === 'ingress' && e.to === 'cacheA').id);
      await page.locator(`#edges .edge[data-id="${edge}"] .hit`).click({ force: true });
      await page.locator('#insp [data-act="del"]').click();
      await node(page, 'ingress').click();
      assert.deepEqual(await choice('standby'), { value: 'cacheA', options: ['Not selected', 'Missing destination: Cache A', 'Cache B'] });
      assert.equal((await exported(page)).nodes[1].p.standby, 'cacheA');
    },
  },
  {
    name: 'switching a router to primary / standby fills both roles once with two different destinations',
    async run({ open }) {
      const { page } = await open();
      const graph = T.exportScenario(T.template('gateway', 'h')), router = graph.nodes.find((n) => n.type === 'router');
      await importJSON(page, graph);
      await node(page, router.id).click();
      await page.locator('#insp [data-k="strategy"]').selectOption('standby');
      const kids = graph.edges.filter((e) => e.from === router.id).map((e) => e.to);
      const p = (await exported(page)).nodes.find((n) => n.id === router.id).p;
      assert.deepEqual([p.strategy, p.primary, p.standby], ['standby', kids[0], kids[1]]);
    },
  },
  {
    name: 'through the inspector: a delay edit and a new call during service keep the run, one request in service and one waiting',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, QUEUE);
      await page.locator('#run').click();
      // Time stops in the same turn of the page that sees one request in service and one waiting.
      await page.waitForFunction(() => {
        const { sim } = window.__drylay, r = sim.R('g');
        if (r.busy !== 1 || r.queue.length !== 1) return false;
        window.__drylay.setRunning(false);
        window.__run = { sim, t: sim.t, due: sim.timers.peek().t };
        return true;
      });
      await node(page, 'g').click();
      const shownLive = await live(page);
      assert.deepEqual([shownLive['Workers busy'], shownLive.Queue], ['1 of 1', '1'], 'the inspector shows one request in service and one waiting');
      await page.locator('#insp [data-k="ms"]').fill('0');
      await page.locator('#insp [data-act="link"]').click();
      await node(page, 'b').click();
      const paused = await page.evaluate(() => {
        const { sim, G } = window.__drylay, r = sim.R('g'), edge = G.edges.find((e) => e.from === 'g' && e.to === 'b');
        return { same: sim === window.__run.sim, t: sim.t === window.__run.t, due: sim.timers.peek().t === window.__run.due, ids: G.nodes.map((n) => n.id).join(),
          busy: r.busy, queued: r.queue.length, ms: G.nodes.find((n) => n.id === 'g').p.ms, edge: !!edge, kids: sim.kids('g').map((e) => e.to).join(), backend: sim.R('b').nIn };
      });
      assert.deepEqual(paused, { same: true, t: true, due: true, ids: 'c,g,b', busy: 1, queued: 1, ms: 0, edge: true, kids: 'b', backend: 0 });
      await node(page, 'g').click();
      assert.equal((await live(page))['Workers busy'], '1 of 1', 'still one request in service after the edits');
      assert.equal((await live(page)).Queue, '1');
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.tot.ok + window.__drylay.sim.tot.fail === 2);
      const after = await page.evaluate(() => {
        const { sim } = window.__drylay, [first, second] = sim.done.map((d) => d.t);
        return { same: sim === window.__run.sim, ok: sim.tot.ok, backend: sim.R('b').nIn, servedAtDue: first >= window.__run.due, gap: second - first };
      });
      assert.ok(after.gap < 0.3, `the queued request is checked with the new 0 ms delay, ${after.gap} s after the first`);
      assert.deepEqual({ ...after, gap: undefined }, { same: true, ok: 2, backend: 2, servedAtDue: true, gap: undefined }, 'both requests reach the backend over the new call');
    },
  },
  {
    name: 'importing JSON, replacing the diagram with a template and undoing the replacement each start a new paused run',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, QUEUE);
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 0.3);
      await keep(page);
      await importJSON(page, QUEUE);
      assert.equal(await same(page), false, 'import: a new run');
      assert.deepEqual(await page.evaluate(() => window.__drylay.sim.t), 0);
      assert.deepEqual(await runState(page), { text: 'Run', pressed: 'false' });
      const before = await exported(page);
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 0.3);
      await keep(page);
      await page.locator('#menu summary').click();
      await page.locator('[data-tpl="rag"]').click();
      assert.equal(await same(page), false, 'template: a new run');
      assert.deepEqual(await runState(page), { text: 'Run', pressed: 'false' });
      assert.equal(await page.locator('#toast span').textContent(), 'Diagram replaced');
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 0.3);
      await keep(page);
      await page.locator('#toast button').click();
      assert.equal(await same(page), false, 'undo: a new run');
      assert.deepEqual(await page.evaluate(() => window.__drylay.sim.t), 0);
      assert.deepEqual(await runState(page), { text: 'Run', pressed: 'false' });
      assert.deepEqual(await exported(page), before, 'undo brings the previous diagram back');
    },
  },
  {
    name: 'a field shown only for some values appears and disappears as the controlling field changes',
    async run({ open }) {
      const { page } = await open();
      const router = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'router').id);
      await node(page, router).click();
      const fields = () => page.evaluate(() => [...document.querySelectorAll('#insp [data-k]')].map((el) => el.dataset.k).join());
      assert.equal(await fields(), 'strategy,spill,spillGap,spillRatio,burst,failover');
      await page.locator('#insp [data-k="spill"]').uncheck();
      assert.equal(await fields(), 'strategy,spill,burst,failover');
      await page.locator('#insp [data-k="strategy"]').selectOption('cascade');
      assert.equal(await fields(), 'strategy,easyPct,escalatePct,failover');
      await page.locator('#insp [data-k="strategy"]').selectOption('affinity');
      assert.equal(await fields(), 'strategy,spill,burst,failover', 'the unchecked spill is kept');
      const source = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'source').id);
      await node(page, source).click();
      const has = (k) => page.locator(`#insp [data-k="${k}"]`).count();
      assert.deepEqual([await has('nightPct'), await has('timeout'), await has('deadline')], [0, 1, 0]);
      await page.locator('#insp [data-k="profile"]').selectOption('day');
      await page.locator('#insp [data-k="klass"]').selectOption('batch');
      assert.deepEqual([await has('nightPct'), await has('timeout'), await has('deadline')], [1, 0, 1]);
    },
  },
  {
    name: 'editing a model parameter of an LLM resets a calibrated diagram to assumed; other fields keep the evidence level',
    async run({ open }) {
      const { page } = await open();
      const graph = T.exportScenario(T.template('gateway', 'h'));
      Object.assign(graph, { basis: 'calibrated', basisNote: 'fitted on 2026-11-30' });
      await importJSON(page, graph);
      const basis = () => page.evaluate(() => ({ text: document.querySelector('#k-basis').textContent, cls: document.querySelector('#k-basis').parentNode.className, title: document.querySelector('#k-basis').parentNode.title }));
      assert.deepEqual((await basis()).text, 'calibrated');
      assert.match((await basis()).title, /fitted on 2026-11-30$/);
      const llm = graph.nodes.find((n) => n.type === 'llm').id;
      await node(page, llm).click();
      await page.locator('#insp [data-k="costHour"]').fill('7');
      assert.equal((await basis()).text, 'calibrated', 'the price is not a model parameter');
      await page.locator('#insp [data-k="prefillTps"]').fill('9000');
      assert.deepEqual(await basis(), { text: 'assumed', cls: 'kpi basis b-assumed', title: T.BASIS_HINT.assumed });
      assert.equal(await page.locator('#toast span').textContent(), 'Editing model parameters changed the evidence level to “assumed”.');
      const back = await exported(page);
      assert.equal(back.basis, 'assumed');
      assert.equal('basisNote' in back, false);
      assert.equal(back.nodes.find((n) => n.id === llm).p.prefillTps, 9000);
    },
  },
  {
    name: 'any model or topology edit takes a validated diagram to assumed; a name keeps the evidence level',
    async run({ open }) {
      const { page } = await open();
      const graph = T.exportScenario(T.template('gateway', 'h'));
      Object.assign(graph, { basis: 'validated', basisNote: 'checked on 2026-11-30' });
      const llm = graph.nodes.find((n) => n.type === 'llm').id;
      const toast = 'Editing model parameters changed the evidence level to “assumed”.';
      const lowered = async (what) => {
        const back = await exported(page);
        assert.deepEqual([back.basis, 'basisNote' in back], ['assumed', false], what);
        assert.equal(await page.locator('#toast span').textContent(), toast, what);
      };
      await importJSON(page, graph);
      await node(page, llm).click();
      await page.locator('#insp [data-name]').fill('Main LLM');
      const named = await exported(page);
      assert.deepEqual([named.basis, named.basisNote], ['validated', 'checked on 2026-11-30'], 'a name is not the model');
      await node(page, llm).click();
      await page.locator('#insp [data-k="costHour"]').fill('7');
      await lowered('a field');
      await importJSON(page, graph);
      await page.locator('#pal [data-type="cache"]').click();
      await lowered('a new node');
      await importJSON(page, graph);
      await node(page, llm).click();
      await page.locator('#insp [data-name]').fill('Temp LLM');
      await page.locator('#insp [data-name]').blur();
      await node(page, llm).click();
      await page.locator('#insp [data-chaos="down"]').click();
      await lowered('a fault');
      // A fault is not graph-undoable: Undo rolls back the earlier rename while the fault stays and keeps basis assumed.
      await page.keyboard.press('Control+z');
      await lowered('undo after fault');
      assert.equal(await page.evaluate((id) => window.__drylay.G.nodes.find((n) => n.id === id).name, llm), graph.nodes.find((n) => n.id === llm).name, 'undo reverted the rename before the fault');
      assert.equal(await page.evaluate((id) => document.querySelector(`#nodes .node[data-id="${id}"]`)?.classList.contains('is-down'), llm), true, 'the fault remains active after undo');
      // Without an intermediate edit, Undo rolls back the import itself rather than a phantom fault step.
      await importJSON(page, T.exportScenario(T.template('rag', 'h')));
      await importJSON(page, graph);
      await node(page, llm).click();
      await page.locator('#insp [data-chaos="down"]').click();
      await lowered('a fault on fresh import');
      await page.keyboard.press('Control+z');
      assert.equal(await exported(page).then((g) => g.nodes.length), T.template('rag', 'h').nodes.length, 'undo rolled back the import replacement');
    },
  },
  {
    name: 'a name typed in the inspector stays through EN → RU → EN while the form and the palette follow the language',
    async run({ open }) {
      const { page } = await open();
      const router = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'router').id);
      await node(page, router).click();
      await page.locator('#insp [data-name]').fill('Мой роутер Ω');
      const names = () => page.evaluate(() => window.__drylay.G.nodes.map((n) => n.name));
      const shown = () => page.evaluate((id) => ({
        field: document.querySelector('#insp [data-name]').value, card: document.querySelector(`#nodes .node[data-id="${id}"] .nm`).textContent,
        title: document.querySelector('#insp h2').textContent.replace('×', ''), palette: document.querySelector('#pal [data-type="router"]').textContent,
      }), router);
      const en = await names();
      assert.deepEqual(await shown(), { field: 'Мой роутер Ω', card: 'Мой роутер Ω', title: 'Router', palette: 'Router' });
      await page.locator('#language').click();
      assert.deepEqual(await names(), en, 'a renamed diagram is no longer a template: no name changes');
      assert.deepEqual(await shown(), { field: 'Мой роутер Ω', card: 'Мой роутер Ω', title: 'Роутер', palette: 'Роутер' });
      await page.locator('#language').click();
      assert.deepEqual(await names(), en);
      assert.deepEqual(await shown(), { field: 'Мой роутер Ω', card: 'Мой роутер Ω', title: 'Router', palette: 'Router' });
    },
  },
  {
    name: 'the keyboard selects, runs, duplicates, deletes and deselects without replacing the run',
    async run({ open }) {
      const { page } = await open();
      await keep(page);
      let focused = null;
      for (let i = 0; i < 40 && !focused; i++) {
        await page.keyboard.press('Tab');
        focused = await page.evaluate(() => document.activeElement.closest('.node')?.dataset.id || null);
      }
      assert.ok(focused, 'Tab reaches a node');
      assert.equal(await page.evaluate(() => document.body.classList.contains('has-sel')), true, 'focus selects it');
      assert.equal(await page.locator('#insp [data-name]').inputValue(), await page.evaluate((id) => window.__drylay.G.nodes.find((n) => n.id === id).name, focused));
      await page.keyboard.press(' ');
      assert.deepEqual(await runState(page), { text: 'Pause', pressed: 'true' });
      await page.keyboard.down('Space');
      await page.keyboard.down('Space');
      await page.keyboard.up('Space');
      assert.deepEqual(await runState(page), { text: 'Run', pressed: 'false' }, 'holding Space toggles only once');
      await page.locator('.kpi.errs').press('Space');
      assert.deepEqual(await runState(page), { text: 'Run', pressed: 'false' }, 'the error button handles its own Space');
      await page.locator('#run').press('Space');
      assert.deepEqual(await runState(page), { text: 'Pause', pressed: 'true' }, 'native Space on Run toggles only once');
      await page.locator('#insp [data-name]').press(' ');
      assert.deepEqual(await runState(page), { text: 'Pause', pressed: 'true' }, 'a space typed into a field is text');
      await page.evaluate(() => document.activeElement.blur());
      await page.keyboard.press(' ');
      assert.deepEqual(await runState(page), { text: 'Run', pressed: 'false' });
      const count = await page.evaluate(() => window.__drylay.G.nodes.length);
      await node(page, focused).click();
      await page.keyboard.press('Control+d');
      const copy = await page.evaluate(() => window.__drylay.G.nodes.at(-1).id);
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), count + 1, 'Ctrl+D duplicates');
      assert.notEqual(copy, focused);
      assert.equal(await page.locator(`#nodes .node.sel`).getAttribute('data-id'), copy, 'the copy is selected');
      await page.keyboard.press('Delete');
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), count, 'Delete removes it');
      const readings = await page.locator('#nodes .node').evaluateAll((cards) =>
        cards.map((el) => {
          const status = el.querySelector(el.closest('.overview') ? '.brief' : '.stx');
          return [status.textContent, el.getAttribute('aria-description')];
        }));
      assert.ok(readings.length && readings.every(([text, description]) => text && description),
        'deleting a card while paused immediately restores visible and spoken readings on every remaining card');
      assert.equal(await page.evaluate((id) => window.__drylay.G.edges.some((e) => e.from === id || e.to === id), copy), false, 'with its calls');
      await node(page, focused).click();
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.body.classList.contains('has-sel')), false, 'Escape deselects');
      assert.equal(await same(page), true, 'the same run throughout');
    },
  },
  {
    name: 'buttons show their state: run, speed, faults and the baseline',
    async run({ open }) {
      const { page } = await open();
      const speeds = () => page.evaluate(() => [...document.querySelectorAll('.seg button')].map((b) => b.getAttribute('aria-pressed')).join());
      assert.equal(await speeds(), 'true,false,false');
      await page.locator('.seg [data-sp="4"]').click();
      assert.equal(await speeds(), 'false,true,false');
      const llm = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'llm').id);
      await node(page, llm).click();
      const down = page.locator('#insp [data-chaos="down"]');
      assert.deepEqual([await down.textContent(), await down.getAttribute('class')], ['Take node down', 'btn ']);
      await down.click();
      assert.deepEqual([await down.textContent(), await down.getAttribute('class')], ['Restore node', 'btn on']);
      assert.match(await node(page, llm).getAttribute('class'), /\bis-down\b/);
      assert.equal(await page.evaluate((id) => window.__drylay.sim.R(id).down, llm), true);
      await down.click();
      assert.deepEqual([await down.textContent(), await down.getAttribute('class')], ['Take node down', 'btn ']);
      await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      assert.equal(await page.locator('#insp [data-ab="save"]').isDisabled(), true, 'nothing to save before a run');
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 1);
      await page.locator('#run').click();
      await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
      assert.equal(await page.locator('#insp [data-ab="save"]').isDisabled(), false);
      await page.locator('#insp [data-ab="save"]').click();
      assert.match(await page.locator('.review-entry').innerText(), /saved run/);
      assert.deepEqual(await page.locator('#st-ab-btn button').allTextContents(), ['Run for the same duration', 'Test under load', 'Forget run']);
      assert.equal(await page.locator('#st-ab table.ab tbody tr').count(), 9);
      await page.locator('#insp [data-ab="drop"]').click();
      assert.doesNotMatch(await page.locator('.review-entry').innerText(), /saved run/);
      assert.deepEqual(await page.locator('#st-ab-btn button').allTextContents(), ['Save this run']);
    },
  },
  ...[['h', { width: 1280, height: 800 }], ['v', { width: 390, height: 844 }]].map(([dir, viewport]) => ({
    name: `cascade calls are drawn from port to card with their roles in a ${dir === 'h' ? 'left-to-right' : 'top-to-bottom'} diagram, and follow a drag`,
    async run({ open }) {
      const { page } = await open({ viewport });
      await importJSON(page, cascade(dir));
      await keep(page);
      const expect = async () => {
        const [r, a, b] = [await at(page, 'r'), await at(page, 'a'), await at(page, 'b')];
        return { ra: wire(dir, r, a), rb: wire(dir, r, b) };
      };
      const shape = async (id) => { const d = await drawn(page, id); return { start: d.start, end: d.end, role: d.role }; };
      let want = await expect();
      assert.deepEqual(await shape('ra'), want.ra);
      assert.deepEqual(await shape('rb'), want.rb);
      assert.deepEqual([(await drawn(page, 'ra')).label, (await drawn(page, 'rb')).label, (await drawn(page, 'ra')).ord], ['small', 'large', ''], 'the first destination in diagram order is the small model');
      // Drag B before A along the call order: above it left to right, to its left top to bottom.
      const box = await node(page, 'b').locator('.body').boundingBox(), target = await node(page, 'a').locator('.body').boundingBox();
      const x0 = box.x + box.width / 3, y0 = box.y + box.height / 3;
      await page.mouse.move(x0, y0);
      await page.mouse.down();
      if (dir === 'h') await page.mouse.move(x0, target.y - box.height, { steps: 8 });
      else await page.mouse.move(target.x - box.width, y0, { steps: 8 });
      await page.mouse.up();
      const [a, b] = [await at(page, 'a'), await at(page, 'b')];
      assert.ok(dir === 'h' ? b.y < a.y : b.x < a.x, `B now comes first: ${JSON.stringify({ a, b })}`);
      want = await expect();
      assert.deepEqual(await shape('ra'), want.ra, 'the call to A follows');
      assert.deepEqual(await shape('rb'), want.rb, 'the call to B follows the drag');
      assert.deepEqual([(await drawn(page, 'ra')).label, (await drawn(page, 'rb')).label], ['large', 'small'], 'the roles follow the new order');
      assert.deepEqual(await page.evaluate(() => window.__drylay.sim.cascadeRoles('r').small.to), 'b', 'and so does the run');
      assert.equal(await same(page), true, 'a drag keeps the run');
      await page.locator('#language').click();
      assert.deepEqual([(await drawn(page, 'ra')).label, (await drawn(page, 'rb')).label], ['большая', 'малая']);
    },
  })),
  ...Object.entries(EDITS).map(([route, edit]) => ({
    name: `fast-forward, then ${route}: the job stops before the change, the earlier run and the baseline stay, a late callback changes nothing`,
    async run({ open }) {
      const { page } = await open({ init: HOLD });
      await busy(page);
      await edit(page);
      await stand(page);
      await retain(page);
      const before = await view(page);
      assert.equal(before.shown, 'live', 'the earlier run is shown again');
      assert.equal(before.t, await page.evaluate(() => window.__liveT), 'with its clock');
      assert.equal(await page.locator('#st-prog').textContent(), STOPPED);
      assert.equal(await page.locator('#st-ab table.ab tbody tr').count(), 9, 'the baseline stays');
      await late(page);
      assert.deepEqual(await view(page), before, 'the late callback changed nothing');
    },
  })),
  ...Object.entries(ENDS).map(([route, end]) => ({
    name: `fast-forward, then ${route}: the partial run is not shown and a late callback changes nothing`,
    async run({ open }) {
      const { page } = await open({ init: HOLD });
      await busy(page);
      await end(page);
      await stand(page);
      await retain(page);
      const before = await view(page);
      assert.notEqual(before.shown, 'job');
      assert.doesNotMatch(await page.locator('#st-prog').textContent(), /^Finished/);
      await late(page);
      assert.deepEqual(await view(page), before, 'the late callback changed nothing');
    },
  })),
  {
    name: 'a partial fast-forward cannot be saved as a baseline; the finished one can',
    async run({ open }) {
      const { page } = await open({ init: HOLD });
      await importJSON(page, REPLAY);
      await stand(page);
      await page.evaluate(() => { window.__hold = true; });
      await page.locator(DAY_FAST).click();
      assert.match(await page.locator('#st-prog').textContent(), /^Simulating /);
      const save = page.locator('#insp [data-ab="save"]');
      assert.equal(await save.isDisabled(), true, 'refused while the job is busy');
      await page.evaluate(() => { const b = document.querySelector('#insp [data-ab="save"]'); b.disabled = false; b.click(); });
      assert.deepEqual(await page.locator('#st-ab-btn button').allTextContents(), ['Save this run'], 'a forced click saves nothing');
      await page.evaluate(() => { window.__hold = false; });
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      assert.equal(await save.isDisabled(), false);
      await save.click();
      assert.equal(await page.locator('#st-ab table.ab tbody tr').count(), 9);
    },
  },
  {
    name: 'Save this run is disabled from the first chunk of a fast-forward, after live results or a finished one, until it is cancelled or finishes',
    async run({ open }) {
      const { page } = await open({ init: HOLD });
      const enabled = () => page.locator('#insp [data-ab="save"]:enabled').count();
      await importJSON(page, REPLAY);
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 1);
      await page.locator('#run').click();
      await stand(page);
      assert.equal(await enabled(), 1, 'the live results can be saved');
      await page.evaluate(() => { window.__held = []; window.__hold = true; });
      await page.locator(DAY_FAST).click();
      assert.equal(await enabled(), 0, 'disabled after the first chunk');
      await page.evaluate(() => window.__held.shift()());
      assert.equal(await page.evaluate(() => window.__held.length), 1, 'the second chunk ran and the third waits');
      assert.equal(await enabled(), 0, 'still disabled after the second chunk');
      await retain(page);
      await page.locator('#cfg-thr').fill('60');
      assert.equal(await page.locator('#st-prog').textContent(), STOPPED);
      assert.equal(await enabled(), 1, 'the cancel shows the live results again, and they can be saved');
      await late(page);
      assert.equal(await enabled(), 1, 'a late callback leaves it so');
      await page.evaluate(() => { window.__hold = false; });
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      assert.equal(await enabled(), 1, 'the finished run can be saved');
      await page.evaluate(() => { window.__held = []; window.__hold = true; });
      await page.locator(DAY_FAST).click();
      assert.equal(await enabled(), 0, 'disabled when the next job starts after a finished one');
      await page.evaluate(() => window.__held.shift()());
      assert.equal(await enabled(), 0);
      await page.locator('#run').click();
      await page.locator('#run').click();
      assert.equal(await enabled(), 1, 'Run and Pause end the job; the finished run can be saved again');
    },
  },
  {
    name: 'a repeat of the baseline runs to its exact duration with its events and gives the numbers of a direct run of the same inputs',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, REPLAY);
      await stand(page);
      await page.locator('#insp [data-fast="600"]').click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await page.locator('#insp [data-ab="save"]').click();
      await node(page, 'b').click();
      await page.locator('#insp [data-k="maxSeqs"]').fill('8');
      await stand(page);
      await page.locator('#insp [data-ab="rerun"]').click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      const got = await page.evaluate(() => {
        const { sim, G } = window.__drylay, Sim = sim.constructor;
        // The previous editor's repeat: a new run of the open diagram with a copy of the events, stepped to the duration.
        const T = 600, script = sim.script.map((a) => ({ ...a })), ref = new Sim(G);
        ref.plan = script.map((a) => ({ ...a }));
        while (ref.t < T - 1e-6) ref.step(0.01);
        return { t: sim.t, refT: ref.t, events: sim.script.map((a) => `${a.m} ${a.id}`), same: JSON.stringify(sim.summary(75, true)) === JSON.stringify(ref.summary(75, true)) };
      });
      assert.deepEqual(got, { t: got.refT, refT: got.refT, events: ['kill a', 'restore a'], same: true });
      assert.ok(Math.abs(got.t - 600) < 1e-6);
      assert.equal(await page.locator('#st-ab .note').textContent().then((t) => /Run for the same duration/.test(t)), false, 'equal intervals');
    },
  },
  {
    name: 'changing the language alone keeps a running fast-forward, the baseline and the numbers',
    async run({ open }) {
      const { page } = await open({ init: HOLD });
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 1);
      await page.locator('#run').click();
      await stand(page);
      await page.locator('#insp [data-ab="save"]').click();
      const base = () => page.evaluate(() => [...document.querySelectorAll('#st-ab tbody tr')].map((tr) => tr.children[1].textContent).join('|'));
      const saved = await base();
      const heading = page.getByRole('heading', { level: 1 });
      const columns = page.locator('#st-ab').getByRole('columnheader');
      const titles = async () => [await heading.textContent(), await columns.first().textContent(), await columns.last().getAttribute('aria-label')];
      const en = ['Drylay simulation board', 'Metric', 'Change, %'];
      assert.equal(await heading.count(), 1);
      assert.deepEqual(await titles(), en);
      await page.evaluate(() => { window.__held = []; window.__hold = true; });
      await page.locator(DAY_FAST).click();
      await page.evaluate(() => { window.__job = window.__drylay.sim; window.__jobT = window.__job.t; });
      const names = await page.evaluate(() => window.__drylay.G.nodes.map((n) => n.name).join());
      await page.locator('#language').click();
      assert.notEqual(await page.evaluate(() => window.__drylay.G.nodes.map((n) => n.name).join()), names, 'the template’s names follow the language');
      await page.evaluate(() => window.__held.shift()());
      assert.deepEqual(await page.evaluate(() => [window.__drylay.sim === window.__job, window.__job.t > window.__jobT]), [true, true], 'the job goes on');
      assert.match(await page.locator('#st-prog').textContent(), /^Считаю: /);
      assert.deepEqual(await titles(), ['Стенд Drylay', 'Метрика', 'Изменение, %']);
      await page.locator('#language').click();
      assert.deepEqual(await titles(), en);
      assert.equal(await base(), saved, 'the baseline column stays');
      // A finished run keeps its numbers through the language too.
      await page.evaluate(() => { window.__hold = false; });
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      const summary = () => page.evaluate(() => JSON.stringify(window.__drylay.sim.summary(75, true)));
      const done = await summary(), ab = await page.locator('#st-ab').innerHTML();
      await page.evaluate(() => { window.__done = window.__drylay.sim; });
      await page.locator('#language').click();
      await page.locator('#language').click();
      assert.equal(await summary(), done, 'the numbers stay');
      assert.equal(await page.evaluate(() => window.__drylay.sim === window.__done), true);
      assert.equal(await page.locator('#st-ab').innerHTML(), ab, 'and so does the A/B table');
      assert.equal(await base(), saved);
    },
  },
  {
    name: 'a model edit before saving offers a clean repeat before comparing the saved diagram',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, REPLAY);
      await stand(page);
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await node(page, 'b').click();
      await page.locator('#insp [data-chaos="down"]').click();
      assert.equal(await page.evaluate(() => window.__drylay.sim.R('b').down), true);
      await page.locator('#insp [data-k="costHour"]').fill('1');
      await stand(page);
      assert.equal(await page.locator('[data-ab="save"]:enabled').count(), 0);
      assert.match(await page.locator('#st-ab').textContent(), /diagram changed.*manual faults/);
      await page.locator('[data-ab="refresh"]').click();
      await page.locator('[data-ab="save"]:enabled').click();
      assert.equal(await page.locator('#st-ab-btn [data-review-open="baseline"]').count(), 1);
      const events = await page.evaluate(() => window.__drylay.sim.script.map(({ m, id }) => [m, id]));
      assert.deepEqual(events, [['kill', 'a'], ['restore', 'a']], 'the clean run retains the two scheduled events only');
      assert.equal(await page.evaluate(() => window.__drylay.sim.R('b').down), false);
      assert.ok(Math.abs(await page.evaluate(() => window.__drylay.sim.t) - 600) < 0.01);
    },
  },
  {
    name: 'editing the diagram marks a saved baseline stale with dashes and no fake savings, and replay restores honest money verdicts',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, REPLAY);
      await stand(page);
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await page.locator('#insp [data-ab="save"]').click();
      // Edit a model parameter: Current and Delta must become dashes, with stale notice and no fake savings.
      await node(page, 'b').click();
      await page.locator('#insp [data-k="costHour"]').fill('1');
      await stand(page);
      const staleRows = await page.locator('#st-ab tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)));
      assert.equal(staleRows.length, 9);
      for (const [, cur, delta] of staleRows) assert.deepEqual([cur, delta], ['—', '—'], 'stale comparison masks Current and Delta');
      const staleNote = await page.locator('#st-ab .note').textContent();
      assert.match(staleNote, /The diagram changed since the last run/);
      assert.doesNotMatch(staleNote, /Annual savings/);
      // Replay restores Current/Delta and warns instead of celebrating fake savings when overloaded or dropping requests.
      await page.locator('#insp [data-ab="rerun"]').click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      const freshNote = await page.locator('#st-ab .note').textContent();
      assert.match(freshNote, /not a valid saving/);
      assert.doesNotMatch(freshNote, /Annual savings/);
      // On a healthy assumed scenario, lower hourly spend prints an illustrative difference, never unqualified Annual savings.
      const healthy = { ...REPLAY, events: [], nodes: REPLAY.nodes.map((n) => (n.id === 's' ? { ...n, p: { rps: 1 } } : n)) };
      await importJSON(page, healthy);
      await stand(page);
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await page.locator('#insp [data-ab="save"]').click();
      await node(page, 'b').click();
      await page.locator('#insp [data-k="costHour"]').fill('1');
      await stand(page);
      await page.locator('#insp [data-ab="rerun"]').click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      const assumedNote = await page.locator('#st-ab .note').textContent();
      assert.match(assumedNote, /Illustrative difference on assumed prices/);
      assert.doesNotMatch(assumedNote, /Annual savings/);
    },
  },
  {
    name: 'Escape closes an open Scenario menu before deselecting, and duplicating a node avoids overlapping existing nodes',
    async run({ open }) {
      const { page } = await open();
      const llms = await page.evaluate(() => window.__drylay.G.nodes.filter((n) => n.type === 'llm').map((n) => n.id));
      const lastLlm = llms.at(-1);
      await node(page, lastLlm).click();
      await page.locator('#menu summary').click();
      assert.equal(await page.evaluate(() => document.querySelector('#menu').open), true);
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.querySelector('#menu').open), false, 'Escape closes Scenario menu');
      assert.equal(await page.evaluate(() => document.body.classList.contains('has-sel')), true, 'first Escape keeps selection');
      // Duplicate the bottom LLM node (above External API): the copy must not overlap any existing node.
      await page.locator('#insp [data-act="dup"]').click();
      const overlap = await page.evaluate(() => {
        const nodes = window.__drylay.G.nodes, copy = nodes.at(-1);
        const hOf = (n) => (n.type === 'llm' ? 104 : ['api', 'service', 'guardrails', 'classifier', 'cache', 'rag', 'tools', 'reranker'].includes(n.type) ? 62 : 54);
        const h = hOf(copy);
        return nodes.slice(0, -1).some((m) => Math.abs(m.x - copy.x) < 180 && copy.y < m.y + hOf(m) && m.y < copy.y + h);
      });
      assert.equal(overlap, false, 'duplicated node does not overlap existing nodes');
      // Russian pluralization for agent steps.
      await page.locator('#pal [data-type="agent"]').click();
      const agentId = await page.evaluate(() => window.__drylay.G.nodes.at(-1).id);
      await page.locator('#language').click();
      for (const [steps, want] of [['1', '1 шаг на запрос'], ['3', '3 шага на запрос'], ['5', '5 шагов на запрос']]) {
        await page.locator('#insp [data-k="steps"]').fill(steps);
        assert.equal(await node(page, agentId).locator('.stx').textContent(), want);
      }
    },
  },

  {
    name: 'a fault injected after the baseline is replayed by Run for the same duration instead of being erased',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, { ...REPLAY, events: [] });
      await stand(page);
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await page.locator('#insp [data-ab="save"]').click();
      await node(page, 'a').click();
      await page.locator('#insp [data-chaos="down"]').click();
      await node(page, 'b').click();
      await page.locator('#insp [data-chaos="down"]').click();
      await stand(page);
      assert.match(await page.locator('#st-ab .note').textContent(), /A fault was injected after you saved the run/);
      await page.locator('#insp [data-ab="rerun"]').click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      const got = await page.evaluate(() => window.__drylay.sim.script.map((a) => `${a.t.toFixed(2)} ${a.m} ${a.id}`));
      assert.deepEqual(got, ['0.01 kill a', '0.01 kill b'], 'both faults act from the start of the repeat');
      const ok = await page.locator('#st-ab tbody tr').nth(1).evaluate((tr) => [...tr.children].map((td) => td.textContent));
      assert.equal(ok[0], 'Successful');
      assert.notEqual(ok[3], '0%', `the success rate shows the faults: ${ok}`);
      assert.doesNotMatch(await page.locator('#st-ab .note').textContent(), /Run for the same duration/, 'the repeat is comparable');
    },
  },
  {
    name: 'a drag that reorders a cascade marks the baseline stale; a drag that keeps the order does not',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, cascade('h'));
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 1);
      await page.locator('#run').click();
      await stand(page);
      await page.locator('#insp [data-ab="save"]').click();
      const drag = async (id, dx, dy) => {
        const box = await node(page, id).locator('.body').boundingBox(), x0 = box.x + box.width / 3, y0 = box.y + box.height / 3;
        await page.mouse.move(x0, y0);
        await page.mouse.down();
        await page.mouse.move(x0 + dx, y0 + dy, { steps: 8 });
        await page.mouse.up();
      };
      await drag('b', 60, 0);
      await stand(page);
      assert.doesNotMatch(await page.locator('#st-ab').textContent(), /The diagram changed/, 'a move that keeps the order is layout');
      const a = await node(page, 'a').locator('.body').boundingBox(), b = await node(page, 'b').locator('.body').boundingBox();
      await drag('b', 0, a.y - b.y - b.height);
      assert.equal(await page.evaluate(() => window.__drylay.sim.cascadeRoles('r').small.to), 'b');
      await stand(page);
      assert.match(await page.locator('#st-ab .note').textContent(), /The diagram changed since the last run/);
    },
  },
  {
    name: 'the run summary shows both the saturated-pool note and the KV note when queue_full and kv_oom happen together',
    async run({ open }) {
      const { page } = await open();
      const rows = Array.from({ length: 400 }, (_, i) => ({ t: i * 0.05, prompt: i % 10 ? 2000 : 100000, out: 200 }));
      await importJSON(page, {
        dir: 'h', cfg: { thr: 75 },
        nodes: [
          { id: 's', type: 'source', name: 'Client', x: 40, y: 140, p: { timeout: 600 }, trace: rows },
          { id: 'r', type: 'router', name: 'Router', x: 280, y: 140, p: { strategy: 'least' } },
          { id: 'a', type: 'llm', name: 'A', x: 520, y: 30, p: { cacheK: 50, maxSeqs: 2, queueMax: 2, decodeTps: 50 } },
          { id: 'b', type: 'llm', name: 'B', x: 520, y: 250, p: { cacheK: 50, maxSeqs: 2, queueMax: 2, decodeTps: 50 } },
        ],
        edges: [{ id: 'sr', from: 's', to: 'r' }, { id: 'ra', from: 'r', to: 'a' }, { id: 'rb', from: 'r', to: 'b' }],
      });
      await stand(page);
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      const note = await page.locator('#st-need').textContent();
      assert.match(note, /The pool reached capacity/, note);
      assert.match(note, /increase cacheK or shorten prompts/, note);
    },
  },

  {
    name: 'a price edit at full success is an illustrative difference even when the target asks for more nodes, and stays one when either side is assumed',
    async run({ open }) {
      const { page } = await open();
      // At 5 requests a second the starter peaks near 80 %: the 75 % target asks for a third node, but nothing is lost.
      const g = T.template('platform', 'h');
      g.nodes[0].p.rps = 5;
      await importJSON(page, g);
      await stand(page);
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await page.locator('#insp [data-ab="save"]').click();
      await node(page, 'n8').click();
      await page.locator('#insp [data-k="costHour"]').fill('4');
      await stand(page);
      const verdict = async () => {
        await page.locator('#insp [data-ab="rerun"]').click();
        await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
        return page.locator('#st-ab .note').textContent();
      };
      let note = await verdict();
      const s = await page.evaluate(() => { const s = window.__drylay.sim.summary(75, true); return { need: s.need, nLlm: s.nLlm, ok: s.okShare, atLeast: s.needAtLeast }; });
      assert.ok(s.need > s.nLlm && s.ok >= 0.99 && !s.atLeast, JSON.stringify(s));
      assert.match(note, /Illustrative difference on assumed prices/, note);
      assert.doesNotMatch(note, /overloaded|not a valid saving/, note);
      // The current diagram claims validated evidence, the baseline was assumed: the money is still illustrative.
      await page.evaluate(() => { window.__drylay.G.basis = 'validated'; });
      note = await verdict();
      assert.match(note, /Illustrative difference on assumed prices/, note);
      assert.doesNotMatch(note, /Annual savings/, note);
    },
  },

  {
    name: 'changing the target utilization keeps a saved baseline comparable',
    async run({ open }) {
      const { page } = await open();
      await importJSON(page, { ...REPLAY, events: [] });
      await stand(page);
      await page.locator(TEN_MINUTES).click();
      await page.waitForFunction(() => /^Finished/.test(document.querySelector('#st-prog').textContent));
      await page.locator('#insp [data-ab="save"]').click();
      await page.locator('#cfg-thr').fill('60');
      assert.doesNotMatch(await page.locator('#st-ab').textContent(), /The diagram changed/);
      assert.equal(await page.locator('#st-ab tbody tr').nth(0).locator('td').nth(1).textContent().then((t) => t !== '—'), true, 'Current keeps its numbers');
    },
  },
  {
    name: 'a copy that the browser refuses says so instead of “Copied”',
    async run({ open }) {
      const init = () => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) } });
        document.execCommand = () => false;
      };
      const { page } = await open({ init });
      await page.locator('#menu summary').click();
      await page.locator('[data-dlg="json"]').click();
      await page.locator('#json-copy').click();
      await page.waitForFunction(() => document.querySelector('#json-msg').textContent !== '');
      assert.match(await page.locator('#json-msg').textContent(), /^Copy failed\./);
      assert.notEqual(await page.locator('#json-copy').textContent(), 'Copied');
      await page.locator('#json-cli-copy').click();
      await page.waitForFunction(() => document.querySelector('#json-cli-copy').textContent !== 'Copy');
      assert.equal(await page.locator('#json-cli-copy').textContent(), 'Copy failed');
    },
  },
  {
    name: 'external API exposes prefillTps, itpm, otpm and priceCacheWrite under collapsed Advanced settings in EN and RU',
    async run({ open }) {
      const apiGraph = {
        dir: 'h', cfg: { thr: 75 },
        nodes: [{ id: 'a', type: 'api', name: 'API', x: 100, y: 100 }],
        edges: [],
      };
      for (const [lang, summary, labels] of [
        ['en', 'Advanced settings', ['Prefill throughput, tokens/s (0 to disable)', 'Input token limit, tokens/min (0 for unlimited)', 'Output token limit, tokens/min (0 for unlimited)', 'Cache write, $ per 1M tokens (0 to use input price)']],
        ['ru', 'Расширенные настройки', ['Скорость prefill, ток/с (0 — выкл.)', 'Лимит входных токенов, ток/мин (0 — без лимита)', 'Лимит выходных токенов, ток/мин (0 — без лимита)', 'Запись в кэш, $ за млн токенов (0 — по цене входа)']],
      ]) {
        const { page } = await open({ hash: `?lang=${lang}` });
        await importJSON(page, apiGraph);
        await node(page, 'a').click();
        const adv = page.locator('#insp details.adv');
        assert.equal(await adv.getAttribute('open'), null, `${lang}: adv collapsed by default`);
        assert.equal(await adv.locator('summary').textContent(), summary, `${lang}: adv summary`);
        assert.equal(await page.locator('#insp [data-k="ttftMs"]').isVisible(), true, `${lang}: primary field visible`);
        await adv.locator('summary').click();
        for (const k of ['prefillTps', 'itpm', 'otpm', 'priceCacheWrite']) {
          const inp = adv.locator(`[data-k="${k}"]`);
          assert.equal(await inp.isVisible(), true, `${lang}: ${k} visible`);
          assert.equal(await inp.inputValue(), '0', `${lang}: ${k} defaults to 0`);
        }
        const texts = await adv.locator('label').allTextContents();
        for (const lbl of labels) assert.ok(texts.some((t) => t.includes(lbl)), `${lang}: missing label "${lbl}" in ${JSON.stringify(texts)}`);
      }
      const { page } = await open({ hash: '?lang=en' });
      await importJSON(page, apiGraph);
      await node(page, 'a').click();
      await page.locator('#insp details.adv summary').click();
      await page.locator('#insp [data-k="prefillTps"]').fill('2000');
      await page.locator('#insp [data-k="itpm"]').fill('60000');
      await page.locator('#insp [data-k="otpm"]').fill('15000');
      await page.locator('#insp [data-k="priceCacheWrite"]').fill('0.75');
      const exp = await exported(page);
      const p = exp.nodes.find((n) => n.id === 'a').p;
      assert.deepEqual([p.prefillTps, p.itpm, p.otpm, p.priceCacheWrite], [2000, 60000, 15000, 0.75]);
    },
  },
  {
    name: 'gateway advanced retry fields render in EN and RU inside Advanced settings and round-trip via JSON export',
    async run({ open }) {
      const { page } = await open();
      const gw = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'gateway').id);
      await node(page, gw).click();
      assert.equal(await page.locator('#insp details.adv').getAttribute('open'), null, 'advanced section collapsed by default');
      const advKeys = await page.evaluate(() => [...document.querySelectorAll('#insp details.adv [data-k]')].map((el) => el.dataset.k));
      assert.deepEqual(advKeys, ['attemptTimeout', 'retryBudget', 'retryBackoffMs']);
      await page.locator('#insp details.adv summary').click();
      assert.match(await page.locator('#insp details.adv').textContent(), /Attempt timeout.*Retry budget.*Retry backoff/s);
      await page.locator('#insp [data-k="attemptTimeout"]').fill('2.5');
      await page.locator('#insp [data-k="retryBudget"]').fill('20');
      await page.locator('#insp [data-k="retryBackoffMs"]').fill('100');
      await page.locator('#language').click();
      await page.locator('#insp details.adv summary').click();
      assert.match(await page.locator('#insp details.adv').textContent(), /Таймаут попытки.*Бюджет повторов.*Задержка повтора/s);
      const back = await exported(page);
      const p = back.nodes.find((n) => n.id === gw).p;
      assert.deepEqual([p.attemptTimeout, p.retryBudget, p.retryBackoffMs], [2.5, 20, 100]);
    },
  },
  {
    name: 'dragging a node to reorder outgoing calls shows a localized toast for any basis and keeps the lowered notice for validated',
    async run({ open }) {
      const makeGraph = (basis) => ({
        dir: 'h', basis, ...(basis === 'validated' ? { basisNote: 'checked' } : {}), cfg: { thr: 75 },
        nodes: [
          { id: 'c', type: 'source', name: 'Client', x: 40, y: 140, p: { rps: 2 } },
          { id: 'r', type: 'router', name: 'Router', x: 260, y: 140, p: { strategy: 'cascade' } },
          { id: 'a', type: 'llm', name: 'LLM-1', x: 520, y: 40, p: {} },
          { id: 'b', type: 'llm', name: 'LLM-2', x: 520, y: 240, p: {} },
        ],
        edges: [{ from: 'c', to: 'r' }, { from: 'r', to: 'a' }, { from: 'r', to: 'b' }],
      });
      const dragAbove = async (page, targetId, aboveId) => {
        const bBox = await node(page, targetId).boundingBox();
        const aBox = await node(page, aboveId).boundingBox();
        await page.mouse.move(bBox.x + bBox.width / 2, bBox.y + bBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(bBox.x + bBox.width / 2, aBox.y - 40, { steps: 6 });
        await page.mouse.up();
      };
      const { page } = await open();
      await importJSON(page, makeGraph('assumed'));
      await dragAbove(page, 'b', 'a');
      assert.match(await page.locator('#toast span').textContent(), /Call order changed/);
      await page.locator('#language').click();
      assert.match(await page.locator('#toast span').textContent(), /Порядок вызовов изменился/);
      assert.equal(await page.locator('#toast button').textContent(), 'Отменить');
      await page.locator('#toast button').click();
      assert.deepEqual(await page.evaluate(() => window.__drylay.sim.kids('r').map((e) => e.to)), ['a', 'b'], 'Undo restores call order');
      // Validated diagram shows both call-order and lowered-evidence notices.
      await page.locator('#language').click();
      await importJSON(page, makeGraph('validated'));
      await dragAbove(page, 'b', 'a');
      assert.match(await page.locator('#toast span').textContent(), /Call order changed.*Evidence level changed to “assumed”\./);
    },
  },
];
