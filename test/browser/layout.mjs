// Suite "layout": geometry of the editor as Chromium draws it, in English and Russian, with the bundled cases as data.
// Footer: every metric stays fully visible and never sits under the TTFT chart, which keeps a usable size.
// Chart: the TTFT line is read back from the canvas pixels; it spans the plot from the first seconds of a run and fills
// its height on the scale the chart label states.
// Cards: the text of an LLM card stays inside the card and clear of the cache bar, for the widest value it can show.
// A node name is shown in full when it fits at a slightly smaller size; a longer one is shortened with an ellipsis and
// stays whole in the card's hover title and accessible name.
// The "slot bound" / "prefill bound" / "KV bound" mark of an LLM card explains itself on hover and to assistive technology.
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

// The TTFT line as drawn on the canvas: the extent of its pixels (the --flow colour) in CSS pixels of the chart.
const chartLine = (page) => page.evaluate(() => {
  const c = document.querySelector('#chart'), x = c.getContext('2d'), dpr = c.width / c.clientWidth;
  const hex = getComputedStyle(document.documentElement).getPropertyValue('--flow').trim().replace('#', '');
  const want = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const { data, width, height } = x.getImageData(0, 0, c.width, c.height);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let y = 0; y < height; y++) for (let i = 0; i < width; i++) {
    const o = (y * width + i) * 4;
    if (data[o + 3] < 200 || Math.hypot(data[o] - want[0], data[o + 1] - want[1], data[o + 2] - want[2]) > 40) continue;
    if (i < x0) x0 = i; if (i > x1) x1 = i; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { w: c.clientWidth, h: c.clientHeight, found: x1 >= 0, left: x0 / dpr, right: (x1 + 1) / dpr, top: y0 / dpr, bottom: (y1 + 1) / dpr, label: document.querySelector('#ch-label').textContent };
});
// The highest TTFT p95 among the samples of the last three simulated minutes, the window the chart shows.
const recentPeak = (page) => page.evaluate(() => { const s = window.__drylay.sim; return Math.max(...s.hist.filter((p) => p.t >= s.t - 180 && p.ttft95 != null).map((p) => p.ttft95)); });
const frame = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

// The pan and zoom of the canvas as drawn: the transform of the diagram layer.
const viewOf = (page) => page.evaluate(() => document.querySelector('#world').getAttribute('transform'));
// Cards of the diagram by height: the lowest one, the next lowest and the highest one.
const narrowNodes = (page) => page.evaluate(() => {
  const by = [...window.__drylay.G.nodes].sort((a, b) => a.y - b.y);
  return { top: by[0].id, low: by.at(-1).id, next: by.at(-2).id };
});
// A point of the visible canvas, above the drawer, where a press lands on the canvas itself: not a card, a call or a hint.
const emptyPoint = (page) => page.evaluate(() => {
  const c = document.querySelector('#cv').getBoundingClientRect();
  for (let y = c.top + 12; y < c.top + c.height * 0.45; y += 12) for (let x = c.left + 12; x < c.right - 12; x += 12) {
    const e = document.elementFromPoint(x, y);
    if (e && e.closest('#cv') && !e.closest('.node, .edge, .zoom')) return { x, y };
  }
  return null;
});
async function selectNode(page, id) { await page.evaluate((id) => window.__drylay.select({ kind: 'node', id }), id); await frame(page); }
async function closeBySelect(page) { await page.evaluate(() => window.__drylay.select(null)); await frame(page); }
async function closeByButton(page) { await page.locator('#insp .x').click(); await frame(page); }
// Two touch pointers on empty canvas spread apart by factor: the pinch zoom of a touch screen, where the zoom buttons are
// hidden. The pointer events go through the canvas's own handlers.
async function pinch(page, factor) {
  const p = await emptyPoint(page);
  await page.evaluate(({ x, y, factor }) => {
    const svg = document.querySelector('#cv'), at = (type, id, cx) => svg.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, bubbles: true, cancelable: true, clientX: cx, clientY: y, button: 0 }));
    at('pointerdown', 1, x); at('pointerdown', 2, x + 20);
    for (let i = 1; i <= 5; i++) at('pointermove', 2, x + 20 * (1 + (factor - 1) * i / 5));
    at('pointerup', 2, x + 20 * factor); at('pointerup', 1, x);
  }, { x: p.x, y: p.y, factor });
}

// The cache row of every LLM card, in the card's own coordinates: the card, the cache bar track, the hit-rate text as
// drawn and the width the widest hit rate (100 %) takes in the same text element.
const cacheRows = (page) => page.evaluate(() => [...document.querySelectorAll('#nodes .node')].filter((g) => g.querySelector('.cachetx')).map((g) => {
  const bb = (e) => { const b = e.getBBox(); return { left: b.x, right: b.x + b.width, top: b.y, bottom: b.y + b.height }; };
  const text = g.querySelector('.cachetx'), probe = text.cloneNode(false);
  probe.textContent = document.documentElement.lang === 'ru' ? 'попад. 100 %' : 'hit 100%';
  text.after(probe); const widest = probe.getComputedTextLength(); probe.remove();
  return { name: g.querySelector('.nm').textContent, value: text.textContent, card: bb(g.querySelector('.body')), track: bb(g.querySelector('.cachebar').previousElementSibling), text: bb(text), widest };
}));

// The name line of each card as drawn, in the card's coordinates, with the card's hover title and accessible label.
const names = (page) => page.evaluate(() => [...document.querySelectorAll('#nodes .node')].map((g) => {
  const t = g.querySelector('.nm'), b = t.getBBox(), n = window.__drylay.G.nodes.find((x) => x.id === g.dataset.id);
  const r = t.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const owner = hit && hit.closest('[data-id]'), tip = owner && [...owner.children].find((c) => c.tagName === 'title');
  return { id: g.dataset.id, name: n.name, shown: t.textContent, right: b.x + b.width, card: g.querySelector('.body').getBBox().width,
    size: parseFloat(getComputedStyle(t).fontSize), hover: tip ? tip.textContent : null, hoverOwner: owner && owner.dataset.id, label: t.getAttribute('aria-label') };
}));
// The accessible name and description Chromium gives each card, from its accessibility tree.
async function axCards(page) {
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes.filter((n) => n.role && n.role.value === 'button' && !n.ignored).map((n) => ({ name: n.name ? n.name.value : '', description: n.description ? n.description.value : '' }));
}
async function rename(page, id, name) {
  await page.evaluate((id) => window.__drylay.select({ kind: 'node', id }), id);
  await page.locator('#insp [data-name]').fill(name);
  await page.evaluate(() => window.__drylay.select(null));
}

// What the bound mark of an LLM card says when pointed at, and the card's accessible description, per marked card.
const BOUND = {
  en: {
    slot: ['slot bound', 'Slot bound: at least 85% of decode slots have been busy over the last few seconds. New requests may wait in the queue for a free slot.'],
    prefill: ['prefill bound', 'Prefill bound: prefill has been at least 85% busy over the last few seconds. New prompts may wait for prefill before generation starts.'],
    kv: ['KV bound', 'KV bound: active requests have reserved at least 85% of the KV cache over the last few seconds. New requests may wait for memory even while slots are free.'],
  },
  ru: {
    slot: ['упор: слоты', 'Упор в слоты: последние секунды заняты не меньше 85 % слотов decode. Новые запросы могут ждать свободный слот в очереди.'],
    prefill: ['упор: prefill', 'Упор в prefill: последние секунды prefill занят не меньше чем на 85 %. Новые промпты могут ждать prefill, прежде чем начнётся генерация.'],
    kv: ['упор: KV', 'Упор в KV: последние секунды активные запросы держат не меньше 85 % KV-памяти. Новые запросы могут ждать память даже при свободных слотах.'],
  },
};
const bounds = (page) => page.evaluate(() => [...document.querySelectorAll('#nodes .node')].filter((g) => g.querySelector('.bindtx')).map((g) => {
  const t = g.querySelector('.bindtx'), r = t.getBoundingClientRect();
  const hit = r.width ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
  let tip = null;
  for (let e = hit; e && !tip; e = e.parentElement) tip = [...e.children].find((c) => c.tagName === 'title') || null;
  const reading = [g.querySelector('.stx').textContent, g.querySelector('.cachetx').textContent].filter(Boolean).join(' · ');
  return { id: g.dataset.id, mark: t.textContent, hover: tip ? tip.textContent : null, reading, description: g.getAttribute('aria-description') };
}));

// Representative data: the draft before a run, a case whose run reports errors and a case whose evidence label is the
// longest one, each fast-forwarded through the page's own button.
const DATA = [
  { name: 'the draft before a run', query: '' },
  { name: 'percentiles-keep-outcomes after ten minutes', query: 'case=percentiles-keep-outcomes', run: true },
  { name: 'inferencex-glm5-decode after ten minutes', query: 'case=inferencex-glm5-decode', run: true },
];

export const checks = [
  ...[1440, 1366, 1536, 1280, 1920, 1024].flatMap((width) => ['en', 'ru'].map((language) => ({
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
  ...['en', 'ru'].map((language) => ({
    name: `in ${language === 'en' ? 'English' : 'Russian'} the TTFT line spans the chart from the first seconds of a run`,
    async run({ open }) {
      const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${language}` });
      await setLanguage(page, language);
      await page.locator('[data-sp="16"]').click();
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t >= 40);
      await page.locator('#run').click();
      await frame(page);
      // Samples come once a simulated second; the chart shows the run so far, from 0 to now, across its width.
      const { t, last } = await page.evaluate(() => { const s = window.__drylay.sim; return { t: s.t, last: s.hist.filter((p) => p.ttft95 != null).at(-1).t }; });
      const line = await chartLine(page), want = last / t * line.w;
      assert.ok(line.found, 'the line is drawn');
      assert.ok(Math.abs(line.right - want) <= 2.5, `the newest sample (${last.toFixed(1)} s of ${t.toFixed(1)} s) is drawn at ${want.toFixed(1)} px: ${JSON.stringify(line)}`);
      assert.ok(line.right - line.left >= 0.8 * line.w, `the line spans most of the chart after ${t.toFixed(1)} s: ${JSON.stringify(line)}`);
    },
  })),
  ...['en', 'ru'].map((language) => ({
    name: `in ${language === 'en' ? 'English' : 'Russian'} a small TTFT fills the chart height on the scale its label states`,
    async run({ open }) {
      const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${language}&case=percentiles-keep-outcomes` });
      await setLanguage(page, language);
      await fastForward(page);
      await frame(page);
      const line = await chartLine(page), peak = await recentPeak(page);
      const scale = Number(/(\d+(?:[.,]\d+)?)\s*(?:s|с)(?!\p{L})/u.exec(line.label)[1].replace(',', '.'));
      // The plot runs from 3 px above the bottom edge to 20 px below the top, under the label.
      const plot = line.h - 23, drawn = (line.h - 3 - line.top) / plot, stated = peak / scale;
      assert.ok(Math.abs(drawn - stated) * plot <= 2.5, `the peak ${peak} s is drawn at ${drawn.toFixed(2)} of the plot on the stated scale ${scale} s (${stated.toFixed(2)}): ${line.label}`);
      assert.ok(stated >= 1 / 3, `the peak ${peak} s fills at least a third of the plot on the scale ${scale} s: ${line.label}`);
    },
  })),
  ...['en', 'ru'].map((language) => ({
    name: `in ${language === 'en' ? 'English' : 'Russian'} the cache hit rate of an LLM card stays inside the card, clear of its bar`,
    async run({ open }) {
      // Opened in the language, and switched to it from the other one after the run.
      for (const start of [language, language === 'en' ? 'ru' : 'en']) {
        const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${start}` });
        await page.evaluate(() => document.fonts.ready);
        await fastForward(page);
        await setLanguage(page, language);
        const rows = await cacheRows(page);
        assert.ok(rows.length >= 2, 'the draft has LLM cards');
        for (const r of rows) {
          const at = `opened in ${start}, ${r.name}: “${r.value}” [${r.text.left.toFixed(1)}–${r.text.right.toFixed(1)}], bar [${r.track.left}–${r.track.right}], card width ${r.card.right}`;
          assert.ok(r.value, `the card shows its hit rate: ${at}`);
          assert.ok(r.text.right <= r.card.right - 10.5, `the hit rate ends inside the card padding: ${at}`);
          assert.ok(r.text.left >= r.track.right + 3, `the hit rate starts after the cache bar: ${at}`);
          assert.ok(r.track.right + 3 + r.widest <= r.card.right - 10.5, `a 100% hit rate (${r.widest.toFixed(1)} px) would fit too: ${at}`);
        }
      }
    },
  })),
  ...[['ru', 'gateway', 'Продуктовые команды'], ['en', 'rag', 'Knowledge base search']].map(([language, template, name]) => ({
    name: `in ${language === 'en' ? 'English' : 'Russian'} the ${template} template shows “${name}” in full inside its card`,
    async run({ open }) {
      const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${language}` });
      await page.evaluate(() => document.fonts.ready);
      await setLanguage(page, language);
      await page.locator('#menu summary').click();
      await page.locator(`[data-tpl="${template}"]`).click();
      const all = await names(page), card = all.find((c) => c.name === name);
      assert.ok(card, `the template has “${name}”: ${all.map((c) => c.name)}`);
      for (const c of all) {
        assert.equal(c.shown, c.name, `“${c.name}” is not shortened (${c.size}px)`);
        assert.ok(c.right <= c.card - 10.5, `“${c.name}” ends inside the card: ${c.right.toFixed(1)} of ${c.card}`);
        assert.ok(c.size >= 12.5, `“${c.name}” keeps a readable size: ${c.size}px`);
        assert.equal(c.hover, null, `“${c.name}” shown in full needs no hover title`);
      }
    },
  })),
  ...[['en', 'Product analytics and internal services'], ['ru', 'Продуктовые команды и внутренние сервисы']].map(([language, long]) => ({
    name: `in ${language === 'en' ? 'English' : 'Russian'} a name too long for its card ends with an ellipsis and stays whole in the hover title and the accessible name`,
    async run({ open }) {
      const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${language}` });
      await page.evaluate(() => document.fonts.ready);
      await setLanguage(page, language);
      const id = await page.evaluate(() => window.__drylay.G.nodes.find((n) => n.type === 'llm').id);
      await rename(page, id, long);
      let c = (await names(page)).find((x) => x.id === id);
      assert.ok(c.shown.endsWith('…') && c.shown.length < long.length, `the card shows a shortened name: “${c.shown}”`);
      assert.ok(c.right <= c.card - 10.5, `the shortened name ends inside the card: ${c.right.toFixed(1)} of ${c.card}`);
      assert.equal(c.hoverOwner, id, 'pointing at the name points at its card');
      assert.equal(c.hover, c.label, 'the hover title and the accessible label include the same type and full name');
      assert.ok(c.label.endsWith(' ' + long), `the card’s label holds the whole name: ${c.label}`);
      assert.ok((await axCards(page)).some((b) => b.name.endsWith(' ' + long)), 'Chromium exposes the whole name to assistive technology');
      await rename(page, id, 'LLM-A');
      c = (await names(page)).find((x) => x.id === id);
      assert.equal(c.shown, 'LLM-A');
      assert.equal(c.hover, null, 'a name shown in full drops the hover title');
      assert.ok(c.label.endsWith(' LLM-A'), `the label follows the rename: ${c.label}`);
      assert.ok((await axCards(page)).some((b) => b.name === c.label && b.description),
        'Chromium exposes the type and full name even without a hover title, with a separate reading');
    },
  })),
  ...['en', 'ru'].map((language) => ({
    name: `in ${language === 'en' ? 'English' : 'Russian'} the bound mark of an LLM card explains itself on hover and to assistive technology`,
    async run({ open }) {
      // Opened in the language, and switched to it from the other one after the run.
      for (const start of [language, language === 'en' ? 'ru' : 'en']) {
        const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${start}` });
        // The starter opens with headroom; 6 requests a second from its product apps keep an LLM card bound.
        await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes.find((n) => n.type === 'source').id }));
        await page.locator('#insp [data-k="rps"]').fill('6');
        await page.evaluate(() => window.__drylay.select({ kind: 'stand' }));
        await fastForward(page);
        await setLanguage(page, language);
        await frame(page);
        const cards = await bounds(page), marked = cards.filter((c) => c.mark);
        assert.ok(marked.length > 0, `after ten minutes the busier draft has a bound LLM card: ${JSON.stringify(cards)}`);
        const ax = await axCards(page);
        for (const c of cards) {
          const kind = Object.keys(BOUND[language]).find((k) => BOUND[language][k][0] === c.mark);
          if (!c.mark) { assert.equal(c.description, c.reading, `an unmarked card describes only the live reading (opened in ${start})`); continue; }
          assert.ok(kind, `the mark “${c.mark}” is one of the known marks`);
          const want = BOUND[language][kind][1];
          assert.equal(c.hover, want, `pointing at “${c.mark}” shows its explanation (opened in ${start})`);
          assert.equal(c.description, c.reading + ' · ' + want, `the card describes “${c.mark}” (opened in ${start})`);
          assert.ok(ax.some((b) => b.description.includes(want)), `Chromium exposes the explanation of “${c.mark}” to assistive technology (opened in ${start})`);
        }
      }
    },
  })),
  ...['en', 'ru'].map((language) => ({
    name: `in ${language === 'en' ? 'English' : 'Russian'} the prefill bound mark explains itself after the prompt grows by 20k tokens`,
    async run({ open }) {
      const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${language}` });
      await setLanguage(page, language);
      await page.locator('[data-sp="16"]').click();
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 5);
      await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes.find((n) => n.type === 'source').id }));
      await page.locator('#insp [data-chaos="bloat"]').click();
      await page.evaluate(() => window.__drylay.select(null));
      const [mark, want] = BOUND[language].prefill;
      await page.waitForFunction((mark) => {
        if (![...document.querySelectorAll('.bindtx')].some((t) => t.textContent === mark)) return false;
        const run = document.querySelector('#run');
        if (run.getAttribute('aria-pressed') === 'true') run.click();
        return true;
      }, mark, { timeout: 30000 });
      await frame(page);
      const marked = (await bounds(page)).filter((c) => c.mark === mark), ax = await axCards(page);
      assert.ok(marked.length > 0, `a card is marked “${mark}”`);
      for (const c of marked) {
        assert.equal(c.hover, want, `pointing at “${mark}” shows its explanation`);
        assert.equal(c.description, c.reading + ' · ' + want, `the card describes “${mark}”`);
      }
      assert.ok(ax.some((b) => b.description.includes(want)), `Chromium exposes the explanation of “${mark}” to assistive technology`);
    },
  })),
  ...['en', 'ru'].map((language) => ({
    name: `in ${language === 'en' ? 'English' : 'Russian'} the KV bound mark explains itself once the KV cache of every node is cut to 20k tokens`,
    async run({ open }) {
      const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${language}` });
      await setLanguage(page, language);
      // 20,000 tokens hold about six 3,300-token requests of the template, far fewer than the 32 decode slots, so the
      // KV pool fills while the slots stay free and the card must name memory, not slots.
      const llms = await page.evaluate(() => window.__drylay.G.nodes.filter((n) => n.type === 'llm').map((n) => n.id));
      assert.ok(llms.length > 0, 'the template has LLM nodes');
      for (const id of llms) {
        await page.evaluate((id) => window.__drylay.select({ kind: 'node', id }), id);
        await page.locator('#insp [data-k="cacheK"]').fill('20');
        await page.locator('#insp [data-k="cacheK"]').blur();
      }
      await page.evaluate(() => window.__drylay.select(null));
      await page.locator('[data-sp="16"]').click();
      await page.locator('#run').click();
      const [mark, want] = BOUND[language].kv;
      await page.waitForFunction((mark) => {
        if (![...document.querySelectorAll('.bindtx')].some((t) => t.textContent === mark)) return false;
        const run = document.querySelector('#run');
        if (run.getAttribute('aria-pressed') === 'true') run.click();
        return true;
      }, mark, { timeout: 60000 });
      await frame(page);
      const marked = (await bounds(page)).filter((c) => c.mark === mark), ax = await axCards(page);
      assert.ok(marked.length > 0, `a card is marked “${mark}”`);
      for (const c of marked) {
        assert.equal(c.hover, want, `pointing at “${mark}” shows its explanation`);
        assert.equal(c.description, c.reading + ' · ' + want, `the card describes “${mark}”`);
      }
      assert.ok(ax.some((b) => b.description.includes(want)), `Chromium exposes the explanation of “${mark}” to assistive technology`);
    },
  })),
  {
    // On a narrow screen the node drawer covers the bottom of the canvas, so selecting a low card moves the diagram up.
    // Closing the drawer puts the diagram back where it was, also after a switch to another card.
    name: 'at 390×844 closing the node drawer puts back the view a low card moved, also after switching cards',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 } });
      const { low, next } = await narrowNodes(page);
      for (const close of [closeBySelect, closeByButton]) {
        const before = await viewOf(page);
        await selectNode(page, low);
        const moved = await viewOf(page);
        assert.notEqual(moved, before, `selecting the lowest card moves the diagram up (${close.name})`);
        await close(page);
        assert.equal(await viewOf(page), before, `closing puts back the view exactly (${close.name})`);
      }
      const before = await viewOf(page);
      await selectNode(page, low);
      await selectNode(page, next);
      await closeBySelect(page);
      assert.equal(await viewOf(page), before, 'after a switch to another card closing puts back the view from before the drawer');
    },
  },
  {
    // Deleting the selected card, or a redo that removes it, closes the drawer as well: the view comes back too.
    name: 'at 390×844 deleting the selected low card or redoing its removal puts back the view it moved',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 } });
      const { low } = await narrowNodes(page);
      const before = await viewOf(page);
      await selectNode(page, low);
      assert.notEqual(await viewOf(page), before, 'selecting the lowest card moves the diagram up');
      await page.locator('#insp [data-act="del"]').click();
      await frame(page);
      assert.equal(await page.evaluate((id) => window.__drylay.G.nodes.some((n) => n.id === id), low), false, 'the card is deleted');
      assert.equal(await viewOf(page), before, 'deleting the card puts back the view exactly');
      // The history buttons are hidden at this width; the keys work.
      await page.keyboard.press('Control+z');
      await frame(page);
      assert.equal(await page.evaluate((id) => window.__drylay.G.nodes.some((n) => n.id === id), low), true, 'undo brings the card back');
      assert.equal(await viewOf(page), before);
      await selectNode(page, low);
      assert.notEqual(await viewOf(page), before, 'the drawer moved the diagram again');
      await page.keyboard.press('Control+Shift+z');
      await frame(page);
      assert.equal(await page.evaluate((id) => window.__drylay.G.nodes.some((n) => n.id === id), low), false, 'redo deletes the selected card');
      assert.equal(await page.evaluate(() => document.body.classList.contains('has-sel')), false, 'the drawer closed');
      assert.equal(await viewOf(page), before, 'a redo that removes the selected card puts back the view exactly');
    },
  },
  {
    name: 'at 390×844 a pan, a wheel zoom or a pinch used while the node drawer is open is kept when it closes',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 } });
      const { low } = await narrowNodes(page);
      const moves = {
        async pan() { const p = await emptyPoint(page); await page.mouse.move(p.x, p.y); await page.mouse.down(); await page.mouse.move(p.x + 40, p.y + 60, { steps: 5 }); await page.mouse.up(); },
        async wheel() { const p = await emptyPoint(page); await page.mouse.move(p.x, p.y); await page.mouse.wheel(0, -200); },
        async pinch() { await pinch(page, 1.5); },
      };
      for (const [how, move] of Object.entries(moves)) {
        await page.evaluate(() => window.__drylay.fit());
        const before = await viewOf(page);
        await selectNode(page, low);
        const shifted = await viewOf(page);
        assert.notEqual(shifted, before, `the drawer moved the diagram (${how})`);
        await move();
        await frame(page);
        const manual = await viewOf(page);
        assert.notEqual(manual, shifted, `the ${how} changed the view`);
        assert.equal(await page.evaluate(() => document.body.classList.contains('has-sel')), true, `the drawer stays open after the ${how}`);
        await closeBySelect(page);
        assert.equal(await viewOf(page), manual, `the view set by the ${how} is kept`);
      }
    },
  },
  {
    name: 'at 390×844 a card already in view and a select closed before the next frame leave the view as it is',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 } });
      const { low, top } = await narrowNodes(page);
      // A view set by the user, then a card already in sight: nothing to move, nothing to put back.
      await selectNode(page, low);
      await closeBySelect(page);
      await page.evaluate(() => window.__drylay.fit());
      const p = await emptyPoint(page); await page.mouse.move(p.x, p.y); await page.mouse.wheel(0, 140);   // the zoom buttons are hidden at this width
      await frame(page);
      const manual = await viewOf(page);
      await selectNode(page, top);
      assert.equal(await viewOf(page), manual, 'a card in view does not move the diagram');
      await closeBySelect(page);
      assert.equal(await viewOf(page), manual, 'and closing keeps the view the user set');
      // Select one card and then another in the same frame: only the card left selected is brought into view.
      await page.evaluate(([a, b]) => { window.__drylay.select({ kind: 'node', id: a }); window.__drylay.select({ kind: 'node', id: b }); }, [low, top]);
      await frame(page);
      assert.equal(await viewOf(page), manual, 'the move queued for a card no longer selected does not happen');
      await closeBySelect(page);
      assert.equal(await viewOf(page), manual);
    },
  },
  {
    name: 'at 390×844 a node drawer closed in the frame it opened does not move the diagram',
    async run({ open }) {
      const { page } = await open({ viewport: { width: 390, height: 844 } });
      const { low } = await narrowNodes(page);
      // Panned down until the lowest card is off the canvas, then select and close in the same frame: the move queued
      // for the card never happens.
      const cv = await page.locator('#cv').boundingBox(), p = await emptyPoint(page);
      await page.mouse.move(p.x, p.y); await page.mouse.down();
      await page.mouse.move(p.x, cv.y + cv.height - 4, { steps: 8 }); await page.mouse.up();
      const panned = await viewOf(page);
      const off = await page.evaluate((id) => {
        const r = document.querySelector(`#nodes [data-id="${id}"]`).getBoundingClientRect(), c = document.querySelector('#cv').getBoundingClientRect();
        return r.top >= c.bottom || r.bottom <= c.top || r.left >= c.right || r.right <= c.left;
      }, low);
      assert.ok(off, 'the lowest card is off the canvas');
      await page.evaluate((id) => { window.__drylay.select({ kind: 'node', id }); window.__drylay.select(null); }, low);
      await frame(page);
      assert.equal(await viewOf(page), panned, 'a drawer closed before the next frame does not move the diagram');
    },
  },
  {
    name: 'at 1280×800 the zoom buttons are on screen and zoom the diagram in and out',
    async run({ open }) {
      const { page } = await open();
      const scale = async () => Number(/scale\(([\d.]+)\)/.exec(await viewOf(page))[1]);
      for (const z of ['in', 'out', 'fit']) assert.equal(await page.locator(`.zoom [data-z="${z}"]`).isVisible(), true, `the ${z} button is visible`);
      const k0 = await scale();
      assert.ok(k0 * 1.25 < 2.2, `room to zoom in from ${k0}`);
      await page.locator('.zoom [data-z="in"]').click();
      assert.ok(Math.abs(await scale() - k0 * 1.25) < 1e-6, 'zoom in scales the diagram by 1.25');
      const k1 = await scale();
      await page.locator('.zoom [data-z="out"]').click();
      assert.ok(Math.abs(await scale() - k1 * 0.8) < 1e-6, 'zoom out scales it by 0.8');
    },
  },
  {
    name: 'LLM cards show cacheK in idle status and cache caption without overflowing or overlapping the bound mark, and the model dialog mentions KV cache',
    async run({ open }) {
      for (const language of ['en', 'ru']) {
        const { page } = await open({ viewport: { width: 1440, height: 900 }, hash: `?lang=${language}` });
        await page.evaluate(() => document.fonts.ready);
        await setLanguage(page, language);
        const idle = await page.evaluate(() => [...document.querySelectorAll('#nodes .node')].filter((g) => g.querySelector('.cachetx')).map((g) => {
          const bb = (e) => { const b = e.getBBox(); return { left: b.x, right: b.x + b.width }; };
          return {
            stx: g.querySelector('.stx').textContent,
            stxBox: bb(g.querySelector('.stx')),
            cap: g.querySelector('.cachelbl')?.textContent ?? null,
            capBox: g.querySelector('.cachelbl') ? bb(g.querySelector('.cachelbl')) : null,
            card: bb(g.querySelector('.body')),
          };
        }));
        assert.ok(idle.length >= 2, 'has LLM cards');
        for (const c of idle) {
          assert.match(c.stx, language === 'en' ? /^32 slots · 400k KV · \$5\.00\/h$/ : /^32 слота · KV 400k · \$5,00\/ч$/, `idleText shows cacheK (${language}): ${c.stx}`);
          assert.equal(c.cap, language === 'en' ? 'KV 400k' : 'кэш 400k', `cache caption shows cacheK (${language})`);
          assert.ok(c.stxBox.right <= c.card.right - 8, `idleText stays inside card (${language}): ${JSON.stringify(c)}`);
          assert.ok(c.capBox.right <= c.card.right - 10.5, `cache caption stays inside card (${language}): ${JSON.stringify(c)}`);
        }
        // Check model dialog utilization bullet mentions KV cache.
        await page.locator('#menu summary').click();
        await page.locator('[data-dlg="model"]').click();
        const modelText = await page.locator('#dlg-model').textContent();
        assert.match(modelText, language === 'en' ? /utilization.*KV cache/i : /Загрузка ноды.*KV/i, `model dialog mentions KV cache (${language})`);
        await page.locator('#dlg-model [data-close]').click();
        // Trigger prefill bound and verify cache caption does not collide with .bindtx.
        await page.locator('[data-sp="16"]').click();
        await page.locator('#run').click();
        await page.waitForFunction(() => window.__drylay.sim.t > 5);
        await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes.find((n) => n.type === 'source').id }));
        await page.locator('#insp [data-chaos="bloat"]').click();
        await page.evaluate(() => window.__drylay.select(null));
        const [mark] = BOUND[language].prefill;
        await page.waitForFunction((mark) => {
          if (![...document.querySelectorAll('.bindtx')].some((t) => t.textContent === mark)) return false;
          const run = document.querySelector('#run');
          if (run.getAttribute('aria-pressed') === 'true') run.click();
          return true;
        }, mark, { timeout: 30000 });
        const clear = await page.evaluate(() => [...document.querySelectorAll('#nodes .node')].filter((g) => g.querySelector('.bindtx')?.textContent).map((g) => {
          const cap = g.querySelector('.cachelbl').getBBox(), bind = g.querySelector('.bindtx').getBBox();
          return { capRight: cap.x + cap.width, bindLeft: bind.x };
        }));
        assert.ok(clear.length > 0, 'has a prefill-bound card');
        for (const r of clear) assert.ok(r.capRight + 4 <= r.bindLeft, `cache caption stays clear of bindtx (${language}): ${JSON.stringify(r)}`);
      }
    },
  },
  {
    name: 'a 390×844 window keeps a 1-row header, a 40 px chart strip, and a compact 1-row scrollable KPI strip',
    async run({ open }) {
      for (const language of ['en', 'ru']) {
        const { page } = await open({ viewport: { width: 390, height: 844 }, hash: `?lang=${language}` });
        await page.evaluate(() => document.fonts.ready);
        await setLanguage(page, language);
        const f = await footer(page);
        assert.equal(Math.round(f.chart.width), 390, `the chart spans the window (${language})`);
        assert.equal(Math.round(f.chart.height), 40, `the chart keeps its 40 px strip (${language})`);
        assert.ok(f.chart.bottom <= f.strip.top + 1.5, `the chart sits above the metrics (${language})`);
        const mobile = await page.evaluate(() => {
          const top = document.querySelector('#top').getBoundingClientRect();
          const met = document.querySelector('#met').getBoundingClientRect();
          const kpis = [...document.querySelectorAll('.kpis .kpi')].map((el) => Math.round(el.getBoundingClientRect().top));
          return { topH: Math.round(top.height), metH: Math.round(met.height), kpiRows: new Set(kpis).size };
        });
        assert.ok(mobile.topH <= 46, `mobile header stays on 1 row (${language}, ${mobile.topH}px)`);
        assert.equal(mobile.kpiRows, 1, `mobile KPIs stay on 1 horizontal row (${language})`);
        assert.ok(mobile.metH <= 100, `mobile footer stays compact (${language}, ${mobile.metH}px)`);
        await page.context().close();
      }
    },
  },
  {
    name: 'at 1280×800 desktop keeps 1-row KPIs, a >=55px chart on the right, and all 14 palette items visible without scroll',
    async run({ open }) {
      for (const language of ['en', 'ru']) {
        const { page } = await open({ viewport: { width: 1280, height: 800 }, hash: `?lang=${language}` });
        await page.evaluate(() => document.fonts.ready);
        await setLanguage(page, language);
        const f = await footer(page);
        assertFooter(f, `1280×800, ${language}`);
        const d = await page.evaluate(() => {
          const kpis = [...document.querySelectorAll('.kpis .kpi')].map((el) => Math.round(el.getBoundingClientRect().top));
          const pal = document.querySelector('#pal');
          const palR = pal.getBoundingClientRect();
          const btns = [...pal.querySelectorAll('button[data-type]')];
          const lastBtn = btns[btns.length - 1].getBoundingClientRect();
          const chart = document.querySelector('.chartbox').getBoundingClientRect();
          const strip = document.querySelector('.kpis').getBoundingClientRect();
          return {
            kpiRows: new Set(kpis).size,
            chartH: Math.round(chart.height),
            chartRightOfStrip: chart.left >= strip.right - 2,
            palCount: btns.length,
            palOverflowY: pal.scrollHeight - pal.clientHeight,
            lastVisible: lastBtn.bottom <= palR.bottom + 1,
          };
        });
        assert.equal(d.kpiRows, 1, `1280×800 (${language}) KPIs stay on 1 row`);
        assert.ok(d.chartRightOfStrip, `1280×800 (${language}) chart sits to the right of KPIs`);
        assert.ok(d.chartH >= 55, `1280×800 (${language}) chart is >=55px tall (${d.chartH}px)`);
        assert.equal(d.palCount, 14, `1280×800 (${language}) has 14 palette buttons`);
        assert.ok(d.palOverflowY <= 2 && d.lastVisible, `1280×800 (${language}) all 14 palette items visible without scroll (overflow=${d.palOverflowY})`);
        await page.context().close();
      }
    },
  },
  {
    name: 'at 1024×768 the compact desktop layout keeps footer unclipped and diagram cards readable inside the canvas',
    async run({ open }) {
      for (const language of ['en', 'ru']) {
        const { page } = await open({ viewport: { width: 1024, height: 768 }, hash: `?lang=${language}` });
        await page.evaluate(() => document.fonts.ready);
        await setLanguage(page, language);
        assertFooter(await footer(page), `1024×768, ${language}`);
        const layout = await page.evaluate(() => {
          const pal = document.querySelector('#pal').getBoundingClientRect();
          const insp = document.querySelector('#insp').getBoundingClientRect();
          const cv = document.querySelector('#cv').getBoundingClientRect();
          const k = Number(/scale\(([\d.]+)\)/.exec(document.querySelector('#world').getAttribute('transform'))[1]);
          const cards = [...document.querySelectorAll('#nodes .node .body')].map((b) => {
            const r = b.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          });
          return { palW: Math.round(pal.width), inspW: Math.round(insp.width), cv, k, cards };
        });
        assert.equal(layout.palW, 136, 'palette uses compact 136px width at 1024px');
        assert.equal(layout.inspW, 268, 'inspector uses compact 268px width at 1024px');
        assert.ok(layout.k >= 0.45, `diagram stays readable at 1024×768 (scale=${layout.k})`);
        for (const c of layout.cards) {
          assert.ok(c.left >= layout.cv.left - 1 && c.right <= layout.cv.right + 1 && c.top >= layout.cv.top - 1 && c.bottom <= layout.cv.bottom + 1,
            `card stays inside canvas at 1024×768: ${JSON.stringify({ c, cv: layout.cv })}`);
        }
        await page.context().close();
      }
    },
  },
];
