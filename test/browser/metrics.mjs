// Suite "metrics": the run summary shows TPOT from the shared metric catalog, in both languages, with an empty sample
// hidden and a missing side of the comparison shown as a dash. The live success and cache figures take their display
// scale, and the comparison its better direction, from the same catalog: the expected text is computed from it here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const LABEL = { en: 'TPOT p50 / p95, ms/token', ru: 'TPOT p50 / p95, мс на токен' };
const AB_LABEL = { en: 'TPOT p95, ms/token', ru: 'TPOT p95, мс на токен' };
const LOCALE = { en: 'en-US', ru: 'ru-RU' };

// The gateway scenario; batch: every client sends batch requests, which have no TPOT.
const gateway = (repo, batch) => {
  const g = JSON.parse(readFileSync(path.join(repo, 'scenarios/gateway.json'), 'utf8'));
  if (batch) for (const n of g.nodes) if (n.type === 'source') n.p.klass = 'batch';
  return JSON.stringify(g);
};
async function load(page, text) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  await page.locator('#json').fill(text);
  await page.locator('#json-load').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
}
// Ten simulated minutes through the Fast-forward button; the summary is rendered in the same task as the last step.
async function fastForward(page) {
  await page.locator('[data-fast="600"]').click();
  await page.waitForFunction(() => window.__drylay.sim.t >= 600 - 1e-6, null, { timeout: 60000 });
}
const lang = (page) => page.evaluate(() => document.documentElement.lang);
async function setLanguage(page, want) {
  if ((await lang(page)) !== want) await page.locator('#language').click();
  assert.equal(await lang(page), want);
}
// Rows of a <dl>: [term, description].
const terms = (page, sel) => page.locator(sel).evaluate((dl) => [...dl.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling.textContent]));
const tpot = (page) => page.evaluate(() => { const s = window.__drylay.sim.summary(window.__drylay.G.cfg.thr, true); return { p50: s.tpot50, p95: s.tpot95, ok: s.ok }; });
const two = (page, locale, v) => page.evaluate(([l, x]) => new Intl.NumberFormat(l, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(x), [locale, v]);
// The metric catalog the page was built from.
const catalog = (repo) => createRequire(path.join(repo, 'package.json'))('./metrics/catalog.js');
// The page's percent: a whole number, then '%' in English and ' %' in Russian.
const percent = (page, locale, v) => page.evaluate(([l, x]) => new Intl.NumberFormat(l, { minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(x), [locale, v])
  .then((t) => t + (locale === 'ru-RU' ? ' %' : '%'));
// Comparison rows by label → metric key.
const AB_KEYS = {
  en: { Requests: 'arr', Successful: 'okShare', '$ per successful request': 'perReq', '$ per hour': 'perHour', 'TTFT p95': 'ttft95', 'End-to-end p95': 'e2e95', 'TPOT p95, ms/token': 'tpot95', Utilization: 'util', 'Cached prompt share': 'hit' },
  ru: { 'Запросов': 'arr', 'Успешных': 'okShare', '$ за успешный запрос': 'perReq', '$ в час': 'perHour', 'TTFT p95': 'ttft95', 'Ответ p95': 'e2e95', 'TPOT p95, мс на токен': 'tpot95', 'Загрузка': 'util', 'Из кэша': 'hit' },
};
const abTable = (page) => page.locator('#st-ab table').evaluate((t) => [...t.querySelectorAll('tbody tr')].map((r) => {
  const d = r.querySelectorAll('td')[2];
  return { label: r.querySelector('th').textContent, delta: d.textContent, cls: d.className };
}));
const abRow = (page, label) => page.locator('#st-ab table').evaluate((t, l) => {
  const row = [...t.querySelectorAll('tbody tr')].find((r) => r.querySelector('th').textContent === l);
  return row && [...row.querySelectorAll('td')].map((td) => td.textContent);
}, label);

export const checks = [
  {
    name: 'a fast run shows TPOT p50 / p95 of its own summary in ms per token, in English and Russian',
    async run({ open, repo }) {
      const { page } = await open();
      await load(page, gateway(repo, false));
      await fastForward(page);
      const s = await tpot(page);
      assert.ok(s.p50 > 0 && s.p95 >= s.p50, `the gateway has a TPOT sample: ${JSON.stringify(s)}`);
      for (const l of ['en', 'ru']) {
        await setLanguage(page, l);
        const value = `${await two(page, LOCALE[l], s.p50)} / ${await two(page, LOCALE[l], s.p95)}`;
        assert.deepEqual(await terms(page, '#st-tpot'), [[LABEL[l], value]]);
      }
    },
  },
  {
    name: 'zero TPOT is a value: the row shows 0.00, not a dash and not an empty sample',
    async run({ open, repo }) {
      const { page } = await open();
      await load(page, gateway(repo, false));
      await fastForward(page);
      // The engine does not reach exactly zero: the finished run reports it, and a language switch renders the summary again.
      await page.evaluate(() => {
        const sim = window.__drylay.sim, summary = sim.summary.bind(sim);
        sim.summary = (...a) => ({ ...summary(...a), tpot50: 0, tpot95: 0 });
      });
      for (const l of ['ru', 'en']) {
        await setLanguage(page, l);
        const zero = await two(page, LOCALE[l], 0);
        assert.deepEqual(await terms(page, '#st-tpot'), [[LABEL[l], `${zero} / ${zero}`]]);
      }
    },
  },
  {
    name: 'an empty TPOT sample hides the row, and the comparison shows a dash for the side without TPOT',
    async run({ open, repo }) {
      const { page } = await open();
      await load(page, gateway(repo, true));
      await fastForward(page);
      const empty = await tpot(page);
      assert.deepEqual({ p50: empty.p50, p95: empty.p95 }, { p50: null, p95: null }, 'batch requests leave the TPOT sample empty');
      assert.equal(await page.locator('#st-tpot').innerHTML(), '');
      assert.notEqual(await page.locator('#st-cap').innerHTML(), '', 'the rest of the capacity block is shown');
      await page.locator('[data-ab="save"]').click();
      // Back to interactive requests: the current run has TPOT, the baseline has none.
      await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes.find((n) => n.type === 'source').id }));
      await page.locator('#insp [data-k="klass"]').selectOption('interactive');
      await page.evaluate(() => window.__drylay.select(null));
      await fastForward(page);
      const s = await tpot(page);
      assert.ok(s.p95 > 0, 'interactive requests fill the sample');
      for (const l of ['en', 'ru']) {
        await setLanguage(page, l);
        assert.deepEqual(await abRow(page, AB_LABEL[l]), ['—', await two(page, LOCALE[l], s.p95), '—']);
      }
    },
  },
  {
    name: 'the live success and cache figures are shown at the display scale of the catalog, in English and Russian',
    async run({ open, repo }) {
      const { toDisplay } = catalog(repo);
      const { page } = await open();
      await load(page, gateway(repo, false));
      await fastForward(page);
      const s = await page.evaluate(() => { const x = window.__drylay.sim.snapshot(); return { okShare: x.okShare, hit: x.hit }; });
      assert.ok(s.okShare > 0 && s.hit > 0, `the gateway succeeds and hits the cache: ${JSON.stringify(s)}`);
      for (const l of ['en', 'ru']) {
        await setLanguage(page, l);
        assert.equal(await page.locator('#k-ok').textContent(), await percent(page, LOCALE[l], toDisplay('okShare', s.okShare)));
        assert.equal(await page.locator('#k-hit').textContent(), await percent(page, LOCALE[l], toDisplay('hit', s.hit)));
      }
    },
  },
  {
    name: 'the comparison marks a change as better or worse by the direction of the metric in the catalog',
    async run({ open, repo }) {
      const { getMetric } = catalog(repo);
      const { page } = await open();
      await load(page, gateway(repo, false));
      await fastForward(page);
      await page.locator('[data-ab="save"]').click();
      // Twice the traffic on the same pool changes load, latency and cost.
      await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes.find((n) => n.type === 'source').id }));
      await page.locator('#insp [data-k="rps"]').fill('16');
      await page.locator('#insp [data-k="rps"]').dispatchEvent('change');
      await page.evaluate(() => window.__drylay.select(null));
      await fastForward(page);
      for (const l of ['en', 'ru']) {
        await setLanguage(page, l);
        const rows = await abTable(page);
        assert.deepEqual(rows.map((r) => AB_KEYS[l][r.label]), Object.values(AB_KEYS[l]), 'every comparison row is a known metric');
        const changed = rows.filter((r) => /^[+−]/.test(r.delta));
        assert.ok(['util', 'perReq'].every((k) => changed.some((r) => AB_KEYS[l][r.label] === k)), `traffic changes load and cost: ${JSON.stringify(rows)}`);
        for (const r of rows) {
          const better = getMetric(AB_KEYS[l][r.label]).better;
          const want = !better || !/^[+−]/.test(r.delta) ? '' : (r.delta[0] === '−') === (better === 'low') ? 'good' : 'bad';
          assert.equal(r.cls, want, `${r.label} ${r.delta}`);
        }
      }
    },
  },
  {
    name: 'per-client table appears in Run summary only when two or more sources exist, in English and Russian',
    async run({ open, repo }) {
      const { page } = await open();
      // Single-source: no per-client table even after fast-forward
      await load(page, gateway(repo, false));
      await fastForward(page);
      assert.equal(await page.locator('#st-clients').innerHTML(), '');

      // Multi-source: scenarios/day.json has Chat (interactive) + Batch labeling (batch)
      const day = readFileSync(path.join(repo, 'scenarios/day.json'), 'utf8');
      await load(page, day);
      assert.equal(await page.locator('#st-clients').innerHTML(), '');
      await fastForward(page);

      for (const [l, heading, names] of [
        ['en', 'By client', ['Chat (daytime peak)', 'Batch labeling']],
        ['ru', 'По клиентам', ['Чат, пик днём', 'Разметка, пакетная']],
      ]) {
        await setLanguage(page, l);
        assert.equal(await page.locator('#st-clients h3').textContent(), heading);
        const rows = await page.locator('#st-clients table tbody tr').evaluateAll((trs) => trs.map((tr) => ({
          name: tr.querySelector('th').textContent,
          cells: [...tr.querySelectorAll('td')].map((td) => td.textContent),
        })));
        assert.deepEqual(rows.map((r) => r.name), names);
        // Chat (interactive) has non-dash TTFT, E2E, and $/task; Batch has dashes for TTFT & E2E and non-dash $/task
        assert.notEqual(rows[0].cells[1], '—');
        assert.notEqual(rows[0].cells[2], '—');
        assert.match(rows[0].cells[3], /^\$/);
        assert.equal(rows[1].cells[1], '—');
        assert.equal(rows[1].cells[2], '—');
        assert.match(rows[1].cells[3], /^\$/);
        const fit = await page.locator('#insp').evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
        assert.ok(fit, `per-client table fits inside inspector panel (${l})`);
      }
    },
  },
];
