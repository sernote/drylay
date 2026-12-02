// Suite "service": an ordinary service keeps its run through edits in the editor, and a private service node needs
// only its definition and one line in the node list to appear in the palette, the inspector, the JSON and the run. A
// private client of the source family is read, run and refused exactly as the stock client, and a private model of the
// llm family is drawn as the stock LLM card when added, run and opened from a saved draft.
// What the definition declares besides its fields (no outgoing calls, its failure actions, the fields that drop
// calibration) reaches the editor's controls the same way.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { privateEdition, INDEX, RECORDED_CLIENT, SPREAD_CLIENT, PRIVATE_LLM } = require('../private-node.js');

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
// The inspector's fault buttons of the selected node, in order, and its controls that depend on the type.
const controls = (page) => page.evaluate(() => ({
  chaos: [...document.querySelectorAll('#chaos [data-chaos]')].map((b) => b.dataset.chaos + ': ' + b.textContent),
  link: document.querySelectorAll('#insp [data-act="link"]').length,
}));
// A private type whose catalog texts are ordinary words with an entity spelling and angle-bracketed units.
const LITERAL = `'use strict';
const service = require('./families/service.js');

module.exports = {
  id: 'slocheck',
  family: service.family,
  label: ['SLO check &copy; <ms>', 'Проверка SLO &copy; <мс>'],
  group: ['R&D <lab>', 'НИОКР & <лаб>'],
  icon: 'M3 9h12',
  fields: service.fields(4, 10, [
    { k: 'slo', label: ['Latency < SLO, ms', 'Задержка < SLO, мс'], def: 100, min: 0, g: ['Budget &amp; <limits>', 'Бюджет &amp; <пределы>'] },
    { k: 'mode', label: ['Mode <p50|p95>', 'Режим <p50|p95>'], def: 'p50', options: [['p50', ['Median &lt;p50&gt;', 'Медиана &lt;p50&gt;']], ['p95', ['Tail <p95> & up', 'Хвост <p95> и выше']]] },
    { k: 'strict', label: ['Strict &nbsp;<on>', 'Строго &nbsp;<вкл>'], def: false, bool: true },
  ]),
};
`;
// A private display type whose catalog values are sizes in inches, written with the inch mark ": the type id, two
// field keys and the option values carry it as part of the plain text.
const INCHES = `'use strict';
const service = require('./families/service.js');

module.exports = {
  id: 'monitor 27"',
  family: service.family,
  label: ['Monitor 27"', 'Монитор 27"'],
  group: ['Displays', 'Дисплеи'],
  icon: 'M2 3h14v10H2zM6 15h6',
  fields: service.fields(4, 10, [
    { k: 'panel "in"', label: ['Panel', 'Панель'], def: '24"', options: [['24"', ['24 inches', '24 дюйма']], ['27"', ['27 inches', '27 дюймов']], ['32"', ['32 inches', '32 дюйма']]] },
    { k: 'bezel "mm"', label: ['Bezel, mm', 'Рамка, мм'], def: 5, min: 0 },
    { k: 'hdr "on"', label: ['HDR', 'HDR'], def: false, bool: true },
  ]),
};
`;
const ports = (page, id) => page.evaluate((id) => document.querySelectorAll(`#nodes .node[data-id="${id}"] .port-out`).length, id);
// Two requests at 0 s reach one slot of guardrails with a 2 s check. The backend is on the diagram but not connected.
const QUEUE = {
  dir: 'h', cfg: { thr: 75 },
  nodes: [
    { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, trace: [{ t: 0, prompt: 100, out: 10 }, { t: 0, prompt: 100, out: 10 }] },
    { id: 'g', type: 'guardrails', name: 'Check', x: 280, y: 40, p: { conc: 1, ms: 2000, blockPct: 0 } },
    { id: 'b', type: 'service', name: 'Backend', x: 520, y: 40 },
  ],
  edges: [{ from: 'c', to: 'g' }],
};

// The card of a node as drawn: its height, its slot cells, whether it has the cache bar and bound label of an LLM card,
// and where an incoming call ends on it, from the top of the card.
const card = (page, id) => page.evaluate((id) => {
  const el = document.querySelector(`#nodes .node[data-id="${id}"]`), n = window.__drylay.G.nodes.find((m) => m.id === id);
  const edge = window.__drylay.G.edges.find((e) => e.to === id), wire = edge && document.querySelector(`#edges .edge[data-id="${edge.id}"] .wire`);
  const end = wire && wire.getAttribute('d').trim().split(/[\s,]+/).slice(-1)[0];
  return {
    height: Number(el.querySelector('.body').getAttribute('height')),
    cells: el.querySelectorAll('.slots .cell').length,
    cachebar: !!el.querySelector('.cachebar'), cachetx: !!el.querySelector('.cachetx'), bindtx: !!el.querySelector('.bindtx'),
    callEndsAt: end == null ? null : Number(end) - n.y,
  };
}, id);
// A stock and a private model, each called by a client whose prompts share a prefix.
const MODELS = {
  dir: 'h', cfg: { thr: 75 },
  nodes: [
    { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, p: { rps: 20, sharedPct: 90, prefixes: 1 } },
    { id: 'm', type: 'private-llm', name: 'Private', x: 280, y: 40, p: { maxSeqs: 8 } },
    { id: 'd', type: 'source', name: 'Other client', x: 40, y: 240, p: { rps: 20, sharedPct: 90, prefixes: 1 } },
    { id: 'l', type: 'llm', name: 'Stock', x: 280, y: 240, p: { maxSeqs: 8 } },
  ],
  edges: [{ id: 'e1', from: 'c', to: 'm' }, { id: 'e2', from: 'd', to: 'l' }],
};
const LLM_CARD = { height: 104, cells: 8, cachebar: true, cachetx: true, bindtx: true, callEndsAt: 52 };

export const checks = [
  {
    name: 'editing the delay and adding a call during service keeps the run, the served work and the queue',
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
      await page.locator('#insp [data-k="ms"]').fill('0');
      await page.locator('#insp [data-act="link"]').click();
      await node(page, 'b').click();
      const paused = await page.evaluate(() => {
        const { sim, G } = window.__drylay, r = sim.R('g'), edge = G.edges.find((e) => e.from === 'g' && e.to === 'b');
        return { same: sim === window.__run.sim, t: sim.t === window.__run.t, due: sim.timers.peek().t === window.__run.due,
          busy: r.busy, queued: r.queue.length, ms: G.nodes.find((n) => n.id === 'g').p.ms, edge: !!edge, backend: sim.R('b').nIn };
      });
      assert.deepEqual(paused, { same: true, t: true, due: true, busy: 1, queued: 1, ms: 0, edge: true, backend: 0 });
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
    name: 'a private service node appears in the palette and the inspector, survives the JSON and runs like its CLI',
    async run({ open }) {
      const edition = privateEdition();
      try {
        const { page } = await open({ file: path.join(edition.dir, 'drylay.html') });
        const button = page.locator('#pal [data-type="promptlimit"]');
        assert.equal(await button.textContent(), 'Prompt limit');
        await button.click();
        const id = await page.evaluate(() => window.__drylay.G.nodes.at(-1).id);
        assert.equal(await page.evaluate(() => window.__drylay.G.nodes.at(-1).type), 'promptlimit');
        const input = page.locator('#insp [data-k="maxPrompt"]');
        assert.equal(await input.inputValue(), '8000');
        await input.fill('99');
        assert.equal((await exported(page)).nodes.find((n) => n.id === id).p.maxPrompt, 99);

        const graph = {
          dir: 'h', cfg: { thr: 75 },
          nodes: [
            { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, trace: [{ t: 0, prompt: 100, out: 10 }] },
            { id: 'l', type: 'promptlimit', name: 'Limit', x: 280, y: 40, p: { maxPrompt: 99 } },
            { id: 'b', type: 'service', name: 'Backend', x: 520, y: 40 },
          ],
          edges: [{ from: 'c', to: 'l' }, { from: 'l', to: 'b' }],
        };
        await importJSON(page, graph);
        const back = await exported(page);
        assert.equal(back.nodes[1].type, 'promptlimit');
        assert.equal(back.nodes[1].p.maxPrompt, 99);
        const file = path.join(edition.dir, 'limit.json');
        writeFileSync(file, JSON.stringify(back));
        const cli = (limit) => JSON.parse(execFileSync(process.execPath, ['cli.js', 'run', file, '--seed', '1', '--seeds', '1', '--duration', '30', '--warmup', '0', '--set', `Limit.maxPrompt=${limit}`, '--json'],
          { cwd: edition.dir, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } }));
        for (const limit of [99, 100]) {
          const seen = await page.evaluate((limit) => {
            const { sim, G } = window.__drylay;
            G.nodes.find((n) => n.id === 'l').p.maxPrompt = limit;
            const s = new sim.constructor(G, 1);
            for (let i = 0; i < 3000; i++) s.step(0.01);
            const r = s.summary(G.cfg.thr, true);
            return { errors: r.errs, arr: r.arr, ok: r.ok, backend: s.R('b').nIn };
          }, limit);
          const want = cli(limit);
          assert.deepEqual(seen, { errors: want.errors, arr: want.mean.arr, ok: want.mean.arr * want.mean.okShare, backend: limit === 99 ? 0 : 1 }, `limit ${limit}`);
        }
      } finally { edition.remove(); }
    },
  },
  {
    name: 'a private type gets its declared fault buttons, no outgoing port and calibration fields, and an edit keeps the paused queue',
    async run({ open }) {
      const edition = privateEdition({ files: { kbindex: INDEX } });
      try {
        const { page } = await open({ file: path.join(edition.dir, 'drylay.html') });
        assert.equal(await page.locator('#pal [data-type="kbindex"]').textContent(), 'Knowledge index');
        // Two requests at 0 s reach one slot of the index with a 2 s lookup; the scenario was calibrated.
        const graph = {
          dir: 'h', cfg: { thr: 75 }, basis: 'calibrated', basisNote: 'fitted on 2026-11-30',
          nodes: [
            { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, trace: [{ t: 0, prompt: 100, out: 10 }, { t: 0, prompt: 100, out: 10 }] },
            { id: 'k', type: 'kbindex', name: 'Index', x: 280, y: 40, p: { conc: 1, ms: 2000 } },
            { id: 'r', type: 'router', name: 'Router', x: 520, y: 40 },
            { id: 'l', type: 'llm', name: 'Model', x: 760, y: 40 },
          ],
          edges: [{ from: 'c', to: 'k' }],
        };
        await importJSON(page, graph);
        assert.deepEqual([await ports(page, 'k'), await ports(page, 'r'), await ports(page, 'l')], [0, 1, 0], 'a terminal type has no outgoing port');

        await page.locator('#run').click();
        await page.waitForFunction(() => {
          const { sim } = window.__drylay, r = sim.R('k');
          if (r.busy !== 1 || r.queue.length !== 1) return false;
          window.__drylay.setRunning(false);
          window.__run = { sim, t: sim.t, due: sim.timers.peek().t };
          return true;
        });
        await node(page, 'k').click();
        assert.deepEqual(await controls(page), { chaos: ['down: Take node down', 'flush: Flush cache'], link: 0 }, 'the declared actions, no slowdown, no Connect to');
        await page.locator('#chaos [data-chaos="flush"]').click();
        assert.deepEqual(await page.evaluate(() => window.__drylay.sim.script.map((a) => [a.m, a.id])), [['flush', 'k']], 'the button flushes this node in the open run');

        const basis = () => page.evaluate(() => [window.__drylay.G.basis, document.querySelector('#k-basis').textContent]);
        await page.locator('#insp [data-k="queueMax"]').fill('7');
        assert.deepEqual(await basis(), ['calibrated', 'calibrated'], 'the queue capacity is not a calibration field');
        await page.locator('#insp [data-k="ms"]').fill('0');
        assert.deepEqual(await basis(), ['assumed', 'assumed'], 'the processing time is a calibration field of this type');
        assert.equal(await page.locator('#toast span').textContent(), 'Editing model parameters changed the evidence level to “assumed”.');
        const paused = await page.evaluate(() => {
          const { sim, G } = window.__drylay, r = sim.R('k');
          return { same: sim === window.__run.sim, t: sim.t === window.__run.t, due: sim.timers.peek().t === window.__run.due,
            busy: r.busy, queued: r.queue.length, ms: G.nodes.find((n) => n.id === 'k').p.ms, queueMax: G.nodes.find((n) => n.id === 'k').p.queueMax };
        });
        assert.deepEqual(paused, { same: true, t: true, due: true, busy: 1, queued: 1, ms: 0, queueMax: 7 });
        await page.locator('#run').click();
        await page.waitForFunction(() => window.__drylay.sim.tot.ok + window.__drylay.sim.tot.fail === 2);
        const after = await page.evaluate(() => {
          const { sim } = window.__drylay, [first, second] = sim.done.map((d) => d.t);
          return { same: sim === window.__run.sim, ok: sim.tot.ok, servedAtDue: first >= window.__run.due, quick: second - first < 0.3 };
        });
        assert.deepEqual(after, { same: true, ok: 2, servedAtDue: true, quick: true }, 'the queued request is served with the new 0 ms lookup in the same run');

        // The stock types keep their buttons: a client its traffic faults, a router only going down, an LLM a cache flush.
        await node(page, 'c').click();
        assert.deepEqual(await controls(page), { chaos: ['down: Disable traffic', 'spike: Triple traffic for 30 s', 'bust: Prepend a timestamp to the prompt', 'bloat: Add all scenarios to the prompt (+20k tokens)'], link: 1 });
        await node(page, 'r').click();
        assert.deepEqual(await controls(page), { chaos: ['down: Take node down'], link: 1 });
        await node(page, 'l').click();
        assert.deepEqual(await controls(page), { chaos: ['down: Take node down', 'slow: Slow to one-third speed', 'flush: Flush cache'], link: 0 });
        assert.equal((await exported(page)).basis, 'assumed');
      } finally { edition.remove(); }
    },
  },
  {
    name: 'a private client of the source family replays, blocks a trace file, keeps the daily clock and refuses calls as the stock client',
    async run({ open }) {
      const edition = privateEdition({ files: { 'recorded-client': RECORDED_CLIENT, 'feed-client': SPREAD_CLIENT } });
      try {
        const { page } = await open({ file: path.join(edition.dir, 'drylay.html') });
        assert.equal(await page.locator('#pal [data-type="recorded-client"]').textContent(), 'Recorded client');
        assert.equal(await page.locator('#pal [data-type="feed-client"]').textContent(), 'Feed client');
        const rows = [0, 1, 3].map((t) => ({ t, prompt: 40, out: 15 }));
        const graph = (type, feed) => ({
          dir: 'h', cfg: { thr: 75 },
          nodes: [{ id: 'feed', type, name: 'Measured feed', x: 40, y: 40, ...feed }, { id: 'sink', type: 'service', name: 'Service', x: 280, y: 40, p: { ms: 0, conc: 2 } }],
          edges: [{ from: 'feed', to: 'sink' }],
        });
        const toast = () => page.evaluate(() => (document.querySelector('#toast').classList.contains('show') ? document.querySelector('#toast span')?.textContent : '') || '');
        const quiet = () => page.evaluate(() => { document.querySelector('#toast').classList.remove('show'); document.querySelector('#toast').innerHTML = ''; });
        const seen = async (type) => {
          // Embedded rows: the run replays all three, and the editor does not ask for a client.
          await importJSON(page, graph(type, { p: { rps: 0 }, trace: rows }));
          await quiet();
          await page.locator('#run').click();
          const started = await toast();
          await page.waitForFunction(() => window.__drylay.sim.t > 4);
          await page.locator('#run').click();
          const replay = await page.evaluate(() => ({ arr: window.__drylay.sim.tot.arr, ok: window.__drylay.sim.tot.ok }));
          // A trace file: kept in the JSON as written, and the run is refused before the clock moves.
          const file = graph(type, { p: { rps: 0 }, trace: 'traces/private.jsonl' });
          await importJSON(page, file);
          const kept = (await exported(page)).nodes[0].trace;
          await quiet();
          await page.locator('#run').click();
          await page.evaluate(() => new Promise((resolve) => { let n = 0; const tick = () => (++n === 20 ? resolve() : requestAnimationFrame(tick)); requestAnimationFrame(tick); }));
          const blocked = { t: await page.evaluate(() => window.__drylay.sim.t), toast: await toast() };
          // The daily profile sets the clock of the run to the day.
          await importJSON(page, graph(type, { p: { rps: 1, profile: 'day' } }));
          const day = await page.evaluate(() => [window.__drylay.sim.dayMode(), document.querySelector('#clock').textContent]);
          // No node calls a client.
          await quiet();
          await node(page, 'sink').click();
          await page.locator('#insp [data-act="link"]').click();
          await node(page, 'feed').click();
          const call = { toast: await toast(), edges: await page.evaluate(() => window.__drylay.G.edges.map((e) => `${e.from}>${e.to}`)) };
          return { started, replay, kept, blocked, day, call };
        };
        const stock = await seen('source');
        assert.deepEqual(stock, {
          started: '', replay: { arr: 3, ok: 3 }, kept: 'traces/private.jsonl',
          blocked: { t: 0, toast: 'The run did not start. "Measured feed" replays traces/private.jsonl, a trace file the browser cannot read. Run this scenario with the CLI, or embed the requests in the JSON as a trace array.' },
          day: [true, 'day 1, 00:00'], call: { toast: 'Clients only send requests and cannot receive calls', edges: ['feed>sink'] },
        });
        assert.deepEqual(await seen('recorded-client'), stock);
        assert.deepEqual(await seen('feed-client'), stock, 'a client written as one spread of the stock source');
      } finally { edition.remove(); }
    },
  },
  {
    name: 'a private type’s label, group, field labels and option names show as the literal text of its catalog',
    targets: ['file'],
    async run({ open }) {
      const edition = privateEdition({ files: { slocheck: LITERAL } });
      try {
        const { page } = await open({ file: path.join(edition.dir, 'drylay.html') });
        const palette = () => page.evaluate(() => [...document.querySelectorAll('#pal > *')].map((el) => el.textContent).slice(-2));
        assert.deepEqual(await palette(), ['R&D <lab>', 'SLO check &copy; <ms>']);
        await page.locator('#pal [data-type="slocheck"]').click();
        const shown = () => page.evaluate(() => ({
          title: document.querySelector('#insp h2').firstChild.nextSibling.textContent,
          groups: [...document.querySelectorAll('#insp .fields h3')].map((h) => h.textContent),
          labels: [...document.querySelectorAll('#insp .fields label > span')].map((s) => s.textContent),
          options: [...document.querySelectorAll('#insp [data-k="mode"] option')].map((o) => [o.value, o.textContent]),
          inputs: [...document.querySelectorAll('#insp .fields [data-k]')].map((el) => el.dataset.k),
        }));
        const want = {
          title: 'SLO check &copy; <ms>',
          groups: ['Budget &amp; <limits>'],
          labels: ['Concurrent requests', 'Processing time, ms', 'Queue capacity, requests', 'Latency < SLO, ms', 'Mode <p50|p95>', 'Strict &nbsp;<on>', 'Hourly cost, $'],
          options: [['p50', 'Median &lt;p50&gt;'], ['p95', 'Tail <p95> & up']],
          inputs: ['conc', 'ms', 'queueMax', 'slo', 'mode', 'strict', 'costHour'],
        };
        assert.deepEqual(await shown(), want);
        // The form still edits: the option chosen and the box ticked reach the node, and the redrawn form reads the same.
        await page.locator('#insp [data-k="mode"]').selectOption('p95');
        await page.locator('#insp [data-k="strict"]').check();
        assert.deepEqual(await page.evaluate(() => { const p = window.__drylay.G.nodes.at(-1).p; return [p.mode, p.strict]; }), ['p95', true]);
        assert.deepEqual(await shown(), want);
      } finally { edition.remove(); }
    },
  },
  {
    name: 'a private type whose id, field keys and option values hold the inch mark " is added, shown and edited as written',
    targets: ['file'],
    async run({ open }) {
      const edition = privateEdition({ files: { monitor: INCHES } });
      try {
        const { page } = await open({ file: path.join(edition.dir, 'drylay.html') });
        const type = 'monitor 27"', panel = 'panel "in"', bezel = 'bezel "mm"', hdr = 'hdr "on"';
        const at = (k) => `#insp [data-k=${JSON.stringify(k)}]`;
        assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#pal [data-type]')].map((b) => b.dataset.type).slice(-1)), [type]);
        await page.locator(`#pal [data-type=${JSON.stringify(type)}]`).click();
        const shown = () => page.evaluate(() => ({
          type: window.__drylay.G.nodes.at(-1).type,
          inputs: [...document.querySelectorAll('#insp .fields [data-k]')].map((el) => el.dataset.k),
          options: [...document.querySelectorAll('#insp select option')].map((o) => [o.value, o.textContent, o.selected]),
        }));
        assert.deepEqual(await shown(), {
          type,
          inputs: ['conc', 'ms', 'queueMax', panel, bezel, hdr, 'costHour'],
          options: [['24"', '24 inches', true], ['27"', '27 inches', false], ['32"', '32 inches', false]],
        });
        // Each control edits its own field: the value chosen, typed or ticked reaches the node under the same key.
        await page.locator(at(panel)).selectOption('32"');
        await page.locator(at(bezel)).fill('7');
        await page.locator(at(hdr)).check();
        const p = () => page.evaluate((keys) => keys.map((k) => window.__drylay.G.nodes.at(-1).p[k]), [panel, bezel, hdr]);
        assert.deepEqual(await p(), ['32"', 7, true]);
        assert.deepEqual((await shown()).options.map((o) => o[2]), [false, false, true]);
        // The exported scenario keeps the values, and importing it back selects the same option.
        const graph = await exported(page);
        const saved = graph.nodes.find((n) => n.type === type);
        assert.deepEqual([saved.p[panel], saved.p[bezel], saved.p[hdr]], ['32"', 7, true]);
        await importJSON(page, graph);
        await node(page, saved.id).click();
        assert.equal(await page.locator(at(panel)).inputValue(), '32"');
        assert.deepEqual(await p(), ['32"', 7, true]);
      } finally { edition.remove(); }
    },
  },
  {
    name: 'a private type of the llm family is drawn as an LLM card when added, in the run and after an import',
    async run({ open }) {
      const edition = privateEdition({ files: { 'private-llm': PRIVATE_LLM } });
      try {
        const { page, problems } = await open({ file: path.join(edition.dir, 'drylay.html') });
        await page.locator('#pal [data-type="private-llm"]').click();
        const added = await page.evaluate(() => window.__drylay.G.nodes.at(-1));
        assert.equal(added.type, 'private-llm');
        assert.deepEqual(await card(page, added.id), { ...LLM_CARD, cells: 32, callEndsAt: null }, 'the added card has the slots and cache of an LLM card');
        assert.deepEqual(problems, [], 'adding the card raises no error');

        await importJSON(page, MODELS);
        assert.deepEqual(await card(page, 'm'), LLM_CARD, 'the private model is drawn like the stock one');
        assert.deepEqual(await card(page, 'l'), LLM_CARD);
        await page.locator('#run').click();
        // The live view fills the private card's slots and cache bar as it does the stock one's.
        await page.waitForFunction(() => ['m', 'l'].every((id) => {
          const el = document.querySelector(`#nodes .node[data-id="${id}"]`);
          return el.querySelector('.cell.dec, .cell.pre') && Number(el.querySelector('.cachebar').getAttribute('width')) > 0;
        }), null, { timeout: 15000 });
        assert.deepEqual(problems, [], 'the run draws the private card without errors');
      } finally { edition.remove(); }
    },
  },
  {
    name: 'a saved draft with a private type of the llm family opens unlocked with its LLM card',
    async run({ open }) {
      const edition = privateEdition({ files: { 'private-llm': PRIVATE_LLM } });
      try {
        const { page, problems } = await open({ file: path.join(edition.dir, 'drylay.html') });
        await page.evaluate((graph) => localStorage.setItem('drylay.v1', JSON.stringify({ graph })), MODELS);
        await page.reload();
        await page.waitForFunction(() => window.__drylay && !document.body.inert, null, { timeout: 10000 });
        assert.deepEqual(await page.evaluate(() => window.__drylay.G.nodes.map((n) => n.type)), ['source', 'private-llm', 'source', 'llm'], 'the saved draft is opened');
        assert.deepEqual(await card(page, 'm'), LLM_CARD);
        assert.deepEqual(problems, [], 'opening the draft raises no error');
      } finally { edition.remove(); }
    },
  },
];
