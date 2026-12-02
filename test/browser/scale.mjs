// Suite "scale" (opt-in: node test/browser.mjs --suite scale): intervals between animation frames while the diagram is
// edited during a live run, on the gateway graph and on two larger graphs from test/scale.js. Each graph gets one
// warmup window and five measured windows of one second; in each window the user renames an LLM in the inspector and
// drags the router. The checks fail only when nothing is drawn, an edit does not reach the exported scenario, or the
// page's own seed-1, 120 s simulation of the unedited graph differs from the CLI of the same build. Frame times are
// reported, never judged here: test/scale.js compares two pages measured on one machine.
// A page that asks for its optional web font while opened from disk offline is measured all the same.
// DRYLAY_SCALE_OUT=<file> writes the measured rows as JSON there after every check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const S = require('../scale.js');
const WINDOW_MS = 1000;
const GRAPHS = [['gateway', 3], ['fanout-24', 24], ['fanout-96', 96]].map(([id, models]) => ({ id, graph: S.graph(models) }));
const rows = [];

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
// The build ID the page embeds, from the bytes it was opened from.
async function pageBuild(href) {
  const html = href.startsWith('file:') ? readFileSync(fileURLToPath(href), 'utf8') : await (await fetch(href)).text();
  const m = /"buildId":\s*"([0-9a-f]{64})"/.exec(html);
  return m ? m[1] : null;
}
const quantile = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

export const checks = GRAPHS.map(({ id, graph }) => ({
  name: `frames while renaming and dragging during a live run: ${id} (${graph.nodes.length} nodes, ${graph.edges.length} edges)`,
  async run({ open, target, repo }) {
    const { page, problems } = await open({ viewport: { width: 1280, height: 800 } });
    await importJSON(page, graph);

    // The page's own deterministic run of the unedited graph, compared with the CLI when the page is of this build.
    const keys = ['arr', 'okShare', 'ttft50', 'ttft95', 'e2e50', 'e2e95', 'tpot50', 'tpot95', 'perHour', 'perReq', 'perYear', 'perMTok', 'util', 'peak', 'need', 'nLlm', 'hit', 'tokPerSec'];
    const seen = await page.evaluate((keys) => {
      const { sim, G } = window.__drylay, s = new sim.constructor(G, 1);
      for (let i = 0; i < 12000; i++) s.step(0.01);
      const r = s.summary(G.cfg.thr, true);
      return keys.map((k) => (r[k] === undefined ? null : r[k]));
    }, keys);
    const sha256 = createHash('sha256').update(JSON.stringify(seen)).digest('hex');
    const cliChecked = (await pageBuild(target.href)) === require(path.join(repo, 'edition.js')).buildId;
    if (cliChecked) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-browser-'));
      try {
        writeFileSync(path.join(dir, 'graph.json'), JSON.stringify(graph));
        const want = JSON.parse(execFileSync(process.execPath, [path.join(repo, 'cli.js'), 'run', 'graph.json', '--seed', '1', '--seeds', '1', '--duration', '120', '--warmup', '0', '--json'], { cwd: dir, encoding: 'utf8' })).mean;
        const diff = keys.filter((k, i) => !Object.is(seen[i], want[k] === undefined ? null : want[k])).map((k) => `${k}: page ${seen[keys.indexOf(k)]}, CLI ${want[k]}`);
        assert.deepEqual(diff, [], 'the page computes what the CLI of its build computes');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }

    await page.evaluate(() => {
      window.__drylay.fit();
      window.__frames = [];
      const tick = (t) => { window.__frames.push(t); requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    await page.locator('#run').click();
    const router = page.locator('#nodes .node[data-id="n3"]'), llms = graph.nodes.filter((n) => n.type === 'llm').map((n) => n.id);
    let edits = 0, lastName = null;
    const window_ = async () => {
      const [from, t0] = await page.evaluate(() => [window.__frames.length, window.__drylay.sim.t]), started = Date.now();
      while (Date.now() - started < WINDOW_MS) {
        const llm = llms[edits % llms.length];
        lastName = `LLM ${llm} edit ${edits}`;
        await page.evaluate((id) => window.__drylay.select({ kind: 'node', id }), llm);
        await page.locator('#insp [data-name]').fill(lastName);
        const box = await router.boundingBox(), dx = edits % 2 ? -12 : 12;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dx, { steps: 4 });
        await page.mouse.up();
        if (!edits) {
          const at = await page.evaluate(() => { const n = window.__drylay.G.nodes.find((x) => x.id === 'n3'); return [n.x, n.y]; });
          const was = graph.nodes.find((n) => n.id === 'n3');
          assert.notDeepEqual(at, [was.x, was.y], 'a drag moves the router in the edited diagram');
        }
        edits++;
      }
      const elapsed = Date.now() - started;
      const [frames, t1] = await page.evaluate((from) => [window.__frames.slice(from), window.__drylay.sim.t], from);
      const gaps = frames.slice(1).map((t, i) => t - frames[i]);
      assert.ok(gaps.length >= 5, `the page drew frames while edited: ${gaps.length + 1}`);
      return { frames: frames.length, medianMs: quantile(gaps, 0.5), p95Ms: quantile(gaps, 0.95), maxMs: Math.max(...gaps), modelSecondsPerSecond: (t1 - t0) / (elapsed / 1000) };
    };
    const warmup = await window_(), measured = [];
    for (let i = 0; i < S.SAMPLES; i++) measured.push(await window_());
    await page.locator('#run').click();

    const out = await exported(page);
    assert.ok(out.nodes.some((n) => n.name === lastName), `the last rename reached the exported scenario: ${lastName}`);

    // Older pages ask for their optional web font even from disk with the network off; the request is refused, counted
    // here and not held against a measurement. Every other request and page error still fails the check.
    const font = (p) => /^network request: https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(p), fontRequests = problems.filter(font).length;
    problems.splice(0, problems.length, ...problems.filter((p) => !font(p)));
    const row = { id, target: target.name, nodes: graph.nodes.length, edges: graph.edges.length, edits, cliChecked, fontRequests, sha256, warmup,
      ...Object.fromEntries(['frames', 'medianMs', 'p95Ms', 'maxMs', 'modelSecondsPerSecond'].map((k) => [k, measured.map((m) => m[k])])) };
    rows.push(row);
    const st = (k) => S.stats(row[k]);
    console.log(`  ${id}/${target.name}: frame interval median ${st('medianMs').median.toFixed(1)} ms, p95 ${st('p95Ms').median.toFixed(1)} ms, max ${st('maxMs').median.toFixed(1)} ms, ${edits} edits, result ${sha256.slice(0, 12)}${cliChecked ? ' = CLI' : ''}`);
    if (process.env.DRYLAY_SCALE_OUT) writeFileSync(process.env.DRYLAY_SCALE_OUT, JSON.stringify({ windowMs: WINDOW_MS, rows }, null, 1) + '\n');
  },
}));
