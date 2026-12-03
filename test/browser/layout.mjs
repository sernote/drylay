// Suite "layout": geometry of the editor as Chromium draws it, in English and Russian, with the bundled cases as data.
// Footer: every metric stays fully visible and never sits under the TTFT chart, which keeps a usable size.
import assert from 'node:assert/strict';

// Ten simulated minutes through the Fast-forward button of the run summary.
async function fastForward(page) {
  await page.locator('[data-fast="600"]').click();
  await page.waitForFunction(() => window.__drylay.sim.t >= 600 - 1e-6, null, { timeout: 60000 });
}
const lang = (page) => page.evaluate(() => document.documentElement.lang);
async function setLanguage(page, want) {
  if ((await lang(page)) !== want) await page.locator('#language').click();
  assert.equal(await lang(page), want);
}

// The footer as drawn: the strip of metrics, each metric's box and the chart's box, in CSS pixels.
const footer = (page) => page.evaluate(() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const strip = document.querySelector('.kpis');
  return {
    strip: { ...box(strip), scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth },
    kpis: [...strip.querySelectorAll('.kpi')].map((k) => ({ label: k.querySelector('span').textContent, value: k.querySelector('b').textContent, ...box(k), labelBox: box(k.querySelector('span')) })),
    chart: box(document.querySelector('.chartbox')),
    viewport: { width: innerWidth, height: innerHeight },
  };
});
const overlaps = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
// Every metric is inside the visible strip, none is covered by the chart, and the chart has room to plot.
function assertFooter(f, where) {
  const at = `${where}: ${f.kpis.map((k) => `${k.label}=${k.value} [${Math.round(k.left)}–${Math.round(k.right)}]`).join(', ')}; chart [${Math.round(f.chart.left)}–${Math.round(f.chart.right)}] × ${Math.round(f.chart.height)}`;
  assert.ok(f.strip.scrollWidth <= f.strip.clientWidth + 0.5, `the metric strip is not cut off (${f.strip.scrollWidth} > ${f.strip.clientWidth}) at ${at}`);
  for (const k of f.kpis) {
    assert.ok(k.left >= f.strip.left - 0.5 && k.right <= f.strip.right + 0.5, `“${k.label}” lies inside the visible strip at ${at}`);
    assert.ok(!overlaps(k, f.chart), `the chart does not cover “${k.label}” at ${at}`);
    assert.ok(k.labelBox.right <= f.viewport.width + 0.5, `“${k.label}” ends inside the window at ${at}`);
  }
  assert.ok(f.chart.width >= 160 && f.chart.height >= 36, `the chart keeps room to plot at ${at}`);
  assert.ok(f.chart.right <= f.viewport.width + 0.5 && f.chart.bottom <= f.viewport.height + 0.5, `the chart is inside the window at ${at}`);
}

// Representative data: the draft before a run, a case whose run reports errors and a case whose evidence label is the
// longest one, each fast-forwarded through the page's own button.
const DATA = [
  { name: 'the draft before a run', query: '' },
  { name: 'percentiles-keep-outcomes after ten minutes', query: 'case=percentiles-keep-outcomes', run: true },
  { name: 'inferencex-glm5-decode after ten minutes', query: 'case=inferencex-glm5-decode', run: true },
];

export const checks = [
  ...[1440, 1366, 1536, 1280, 1920].flatMap((width) => ['en', 'ru'].map((language) => ({
    name: `at ${width}×900 in ${language === 'en' ? 'English' : 'Russian'} every footer metric stays fully visible beside or above the TTFT chart`,
    async run({ open }) {
      for (const d of DATA) {
        const { page } = await open({ viewport: { width, height: 900 }, hash: `?lang=${language}${d.query ? '&' + d.query : ''}` });
        await page.evaluate(() => document.fonts.ready);
        await setLanguage(page, language);
        assertFooter(await footer(page), `${width}px, ${language}, ${d.name} at startup`);
        if (d.run) {
          await fastForward(page);
          assertFooter(await footer(page), `${width}px, ${language}, ${d.name}`);
        }
        await page.context().close();
      }
    },
  }))),
  {
    name: 'a 390×844 window keeps the chart as a full-width strip above the metrics',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 } });
      const f = await footer(page);
      assert.equal(Math.round(f.chart.width), 390, 'the chart spans the window');
      assert.equal(Math.round(f.chart.height), 40, 'the chart keeps its 40 px strip');
      assert.ok(f.chart.bottom <= f.strip.top + 1.5, 'the chart sits above the metrics');
    },
  },
];
