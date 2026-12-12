// Suite "embed": the page inside another page (?embed=1), as Chromium draws it on a desktop in the light and dark
// theme and on a 390×844 phone. Only the diagram, the run controls, the clock, the case card and the metrics show, with
// a "Made with Drylay ↗" link to the full editor; editing tools, menus and the first-visit hint are gone. The case
// links keep the page embedded in its theme, ?speed= and ?autorun= start the run as asked, and a drylay:theme message
// from the host page switches the colours and redraws the chart. Outside an embed nothing changes.
import assert from 'node:assert/strict';

const SITE = 'https://drylay.tech/'; // rename: keep
const CASES = ['timestamp-in-prompt', 'agent-session-affinity', 'agent-tight-cache', 'agent-api-cache', 'api-vs-gpu-day'];
const HIDDEN = ['#pal', '.brand', '#undo', '#redo', '#language', '#about', '#github', '#cases-menu', '#menu', '.case-card .cli-cmd', '#insp details.how', '#run-hint'];
const SHOWN = ['#run', '.seg', '#reset', '#clock', '#embed-link', '#stage', '#met'];
const PHONE = { width: 390, height: 844 };
const THEME = { light: { paper: 'rgb(237, 241, 243)', flow: '#1F5FD0' }, dark: { paper: 'rgb(16, 35, 63)', flow: '#7FB2FF' } };

const ready = (page) => page.waitForFunction(() => window.__drylay && !document.body.inert);
async function navigate(page, action) {
  await Promise.all([page.waitForEvent('load'), action()]);
  await ready(page);
}
async function visibility(page, selectors) {
  const out = {};
  for (const s of selectors) out[s] = await page.locator(s).first().isVisible().catch(() => false);
  return out;
}
const all = (selectors, value) => Object.fromEntries(selectors.map((s) => [s, value]));
// The header as drawn: each shown control's box, and whether the header or the page scrolls sideways.
const header = (page) => page.evaluate(() => {
  const top = document.querySelector('#top'), r = (e) => e.getBoundingClientRect();
  const shown = [...top.children].filter((e) => getComputedStyle(e).display !== 'none' && r(e).width > 0);
  return {
    items: shown.map((e) => ({ id: e.id || e.className, left: r(e).left, right: r(e).right, top: r(e).top, bottom: r(e).bottom, clipped: e.scrollWidth > e.clientWidth + 1 })),
    top: { left: r(top).left, right: r(top).right, bottom: r(top).bottom },
    overflow: top.scrollWidth > top.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1,
    width: innerWidth,
  };
});
function assertHeader(h, where) {
  const at = `${where}: ${h.items.map((i) => `${i.id} [${Math.round(i.left)}–${Math.round(i.right)}]×[${Math.round(i.top)}–${Math.round(i.bottom)}]`).join(', ')}`;
  assert.equal(h.overflow, false, `nothing scrolls sideways at ${at}`);
  for (const [k, a] of h.items.entries()) {
    assert.ok(a.left >= -0.5 && a.right <= h.width + 0.5, `${a.id} is inside the window at ${at}`);
    assert.equal(a.clipped, false, `${a.id} is not cut off at ${at}`);
    for (const b of h.items.slice(k + 1)) {
      const overlap = a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
      assert.ok(!overlap, `${a.id} and ${b.id} do not overlap at ${at}`);
    }
  }
}
const theme = (page) => page.evaluate(() => ({ data: document.documentElement.dataset.theme ?? null, paper: getComputedStyle(document.body).backgroundColor }));
// Whether the chart has pixels of this colour: the TTFT line is drawn in --flow.
const chartHas = (page, hex) => page.evaluate((hex) => {
  const c = document.querySelector('#chart'), { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
  const want = [0, 2, 4].map((i) => parseInt(hex.slice(1 + i, 3 + i), 16));
  let n = 0;
  for (let o = 0; o < data.length; o += 4) if (data[o + 3] >= 200 && Math.hypot(data[o] - want[0], data[o + 1] - want[1], data[o + 2] - want[2]) <= 30) n++;
  return n;
}, hex);
const variantLinks = (page) => page.evaluate(() => [...document.querySelectorAll('#insp .case-card .variants a')].map((a) => a.getAttribute('href')));
const query = (page) => page.evaluate(() => Object.fromEntries(new URL(location.href).searchParams));

export const checks = [
  {
    name: 'a desktop embed in the light theme shows the diagram, the run controls, the case card and the metrics, and links to the full editor',
    async run({ open }) {
      for (const slug of CASES) {
        const { page } = await open({ hash: `?embed=1&theme=light&lang=en&case=${slug}` });
        assert.equal(await page.evaluate(() => document.body.classList.contains('embed')), true, slug);
        assert.deepEqual(await visibility(page, HIDDEN), all(HIDDEN, false), `${slug}: the editing tools are hidden`);
        assert.deepEqual(await visibility(page, SHOWN), all(SHOWN, true), `${slug}: the run controls show`);
        assert.equal(await page.locator('#insp .case-card').isVisible(), true, `${slug}: the case card shows beside the diagram`);
        assert.equal(await page.locator('#insp .case-card table.ab').isVisible(), true, `${slug}: with its A/B table`);
        assert.deepEqual(await theme(page), { data: 'light', paper: THEME.light.paper });
        const link = page.locator('#embed-link');
        assert.equal(await link.textContent(), 'Made with Drylay ↗');
        assert.equal(await link.getAttribute('href'), `${SITE}?case=${slug}&variant=a&lang=en`);
        assert.equal(await link.getAttribute('target'), '_blank');
        assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
        const h = await header(page);
        assertHeader(h, slug);
        assert.ok(h.items.at(-1).id === 'embed-link' && h.top.right - h.items.at(-1).right < 16, `${slug}: the link ends the header on the right`);
        const box = await page.evaluate(() => Object.fromEntries(['#stage', '#insp', '#met'].map((s) => [s, document.querySelector(s).getBoundingClientRect().toJSON()])));
        assert.ok(box['#stage'].left < 1 && box['#stage'].width > 900, `${slug}: the diagram takes the width the palette had`);
        assert.ok(Math.abs(box['#insp'].width - 276) < 1, `${slug}: the case card is a 276 px column`);
        assert.equal(await page.evaluate(() => window.__drylay.sim.t), 0, `${slug}: the run waits for Run`);
      }
    },
  },
  {
    name: 'a desktop embed in the dark theme and in Russian, at a medium width and with variant B',
    async run({ open }) {
      for (const slug of ['agent-api-cache', 'api-vs-gpu-day']) {
        const { page } = await open({ hash: `?embed=1&theme=dark&lang=ru&case=${slug}&variant=b`, viewport: { width: 1024, height: 720 } });
        assert.deepEqual(await theme(page), { data: 'dark', paper: THEME.dark.paper });
        assert.deepEqual(await visibility(page, HIDDEN), all(HIDDEN, false));
        assert.deepEqual(await visibility(page, SHOWN), all(SHOWN, true));
        assert.equal(await page.locator('#embed-link').textContent(), 'Сделано в Drylay ↗');
        assert.equal(await page.locator('#embed-link').getAttribute('href'), `${SITE}?case=${slug}&variant=b&lang=ru`);
        assert.equal(await page.locator('#run').textContent(), 'Пуск');
        assert.ok(Math.abs(await page.evaluate(() => document.querySelector('#insp').getBoundingClientRect().width) - 256) < 1, 'the card column narrows to 256 px');
        assertHeader(await header(page), slug);
      }
    },
  },
  {
    name: 'an embed on a 390×844 phone shows the diagram unobstructed; a tap on a node opens the drawer and × closes it',
    async run({ open }) {
      for (const [slug, lang] of CASES.map((s, i) => [s, i % 2 ? 'ru' : 'en'])) {
        for (const mode of ['light', 'dark']) {
          const { page } = await open({ hash: `?embed=1&theme=${mode}&lang=${lang}&case=${slug}`, viewport: PHONE });
          assert.equal((await theme(page)).paper, THEME[mode].paper);
          assert.equal(await page.locator('#insp').isVisible(), false, `${slug}: no drawer covers the diagram`);
          assert.equal(await page.evaluate(() => document.body.classList.contains('has-sel')), false);
          assert.deepEqual(await visibility(page, HIDDEN), all(HIDDEN, false), slug);
          assert.deepEqual(await visibility(page, SHOWN), all(SHOWN, true), `${slug}: the clock and the link stay on a phone`);
          assertHeader(await header(page), `${slug} ${lang} ${mode}`);
          const stage = await page.evaluate(() => document.querySelector('#stage').getBoundingClientRect().toJSON());
          assert.ok(stage.height > 400 && stage.width >= 389, `${slug}: the diagram has the screen (${Math.round(stage.width)}×${Math.round(stage.height)})`);
          // Every node of the case is drawn inside the visible diagram.
          const nodes = await page.evaluate(() => [...document.querySelectorAll('#nodes .node')].map((n) => n.getBoundingClientRect().toJSON()));
          assert.ok(nodes.length > 0);
          for (const n of nodes) assert.ok(n.left >= stage.left - 1 && n.right <= stage.right + 1 && n.top >= stage.top - 1 && n.bottom <= stage.bottom + 1, `${slug}: a node is inside the diagram`);
        }
      }
      const { page } = await open({ hash: '?embed=1&lang=en&case=timestamp-in-prompt', viewport: PHONE });
      await page.locator('#nodes .node').first().click();
      await page.locator('#insp').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => window.__drylay.G.nodes.length), 6);
      await page.locator('#insp .x').click();
      await page.locator('#insp').waitFor({ state: 'hidden' });
    },
  },
  {
    name: 'a variant link keeps embed=1 and the theme, and the embed stays embedded',
    async run({ open }) {
      const { page } = await open({ hash: '?embed=1&theme=dark&lang=en&case=agent-tight-cache' });
      const links = await variantLinks(page);
      assert.deepEqual(links, ['?lang=en&case=agent-tight-cache&variant=b&embed=1&theme=dark']);
      await page.evaluate(() => { window.__noReload = true; });
      await page.locator('#insp .case-card .variants a').first().click();
      assert.equal(await page.evaluate(() => window.__noReload), true, 'A→B inside embed switches in-place without reloading');
      assert.deepEqual(await query(page), { lang: 'en', case: 'agent-tight-cache', variant: 'b', embed: '1', theme: 'dark' });
      assert.equal(await page.evaluate(() => document.body.classList.contains('embed')), true);
      assert.deepEqual(await theme(page), { data: 'dark', paper: THEME.dark.paper });
      assert.equal(await page.locator('#insp .case-card .variants [aria-current]').textContent().then((t) => t.startsWith('B:')), true);
      assert.equal(await page.locator('#embed-link').getAttribute('href'), `${SITE}?case=agent-tight-cache&variant=b&lang=en`);
      assert.deepEqual(await variantLinks(page), ['?lang=en&case=agent-tight-cache&embed=1&theme=dark']);
      await page.locator('#insp .case-card .variants a').first().click();
      assert.equal(await page.evaluate(() => window.__noReload), true, 'B→A inside embed switches in-place without reloading');
      assert.deepEqual(await query(page), { lang: 'en', case: 'agent-tight-cache', embed: '1', theme: 'dark' });
      assert.equal(await page.evaluate(() => document.body.classList.contains('embed')), true);
      // Reloading after an in-place switch to B still opens B embedded in dark theme.
      await page.locator('#insp .case-card .variants a').first().click();
      await navigate(page, () => page.reload());
      assert.deepEqual(await query(page), { lang: 'en', case: 'agent-tight-cache', variant: 'b', embed: '1', theme: 'dark' });
      assert.equal(await page.evaluate(() => document.body.classList.contains('embed')), true);
      assert.deepEqual(await theme(page), { data: 'dark', paper: THEME.dark.paper });
    },
  },
  {
    name: '?autorun=1 starts the run and ?speed= picks the speed; an invalid speed keeps 1×',
    async run({ open }) {
      const pressed = (page) => page.evaluate(() => [...document.querySelectorAll('.seg button')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.sp));
      for (const sp of ['4', '16']) {
        const { page } = await open({ hash: `?embed=1&lang=en&case=timestamp-in-prompt&autorun=1&speed=${sp}` });
        assert.deepEqual(await pressed(page), [sp]);
        assert.equal(await page.locator('#run').getAttribute('aria-pressed'), 'true', 'the run started');
        assert.equal(await page.locator('#run').textContent(), 'Pause');
        await page.waitForTimeout(1000);
        const t = await page.evaluate(() => window.__drylay.sim.t);
        assert.ok(t > 2, `${sp}× ran faster than real time (${t} s after 1 s)`);
      }
      for (const hash of ['?embed=1&lang=en&case=timestamp-in-prompt&speed=2', '?embed=1&lang=en&case=timestamp-in-prompt&autorun=0']) {
        const { page } = await open({ hash });
        assert.deepEqual(await pressed(page), ['1'], hash);
        await page.waitForTimeout(300);
        assert.equal(await page.evaluate(() => window.__drylay.sim.t), 0, `${hash}: no run starts`);
        assert.equal(await page.locator('#run').getAttribute('aria-pressed'), 'false');
      }
      // Switching variant B during autorun=1&speed=4 keeps running at 4× without reloading.
      const auto = (await open({ hash: '?embed=1&lang=en&case=timestamp-in-prompt&autorun=1&speed=4' })).page;
      await auto.evaluate(() => { window.__noReload = true; });
      await auto.waitForFunction(() => window.__drylay.sim.t > 1, null, { timeout: 15000 });
      await auto.locator('#insp .case-card .variants a').first().click();
      assert.equal(await auto.evaluate(() => window.__noReload), true, 'autorun embed switches in-place');
      assert.deepEqual(await pressed(auto), ['4']);
      assert.equal(await auto.locator('#run').getAttribute('aria-pressed'), 'true');
      await auto.waitForFunction(() => window.__drylay.sim.t > 1 && window.__drylay.sim.R('n1').bust === true, null, { timeout: 15000 });
      // The speed works outside an embed too; the first-visit hint stays out of an autorun.
      const { page } = await open({ hash: '?speed=16&autorun=true' });
      assert.deepEqual(await pressed(page), ['16']);
      assert.equal(await page.locator('#run').getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#run-hint').isVisible(), false);
    },
  },
  {
    name: 'a drylay:theme message switches the theme, redraws the chart and updates the variant links; other messages change nothing',
    async run({ open }) {
      const { page } = await open({ hash: '?embed=1&theme=light&lang=en&case=timestamp-in-prompt&autorun=1&speed=16' });
      await page.waitForFunction(() => window.__drylay.sim.t > 20, null, { timeout: 30000 });
      await page.evaluate(() => window.__drylay.setRunning(false));
      assert.ok(await chartHas(page, THEME.light.flow) > 20, 'the TTFT line is drawn in the light colour');
      const post = (data) => page.evaluate((data) => new Promise((resolve) => { window.postMessage(data, '*'); setTimeout(resolve, 100); }), data);
      for (const bad of [{ type: 'drylay:theme', theme: 'blue' }, { type: 'drylay:other', theme: 'dark' }, 'drylay:theme', null, [1], { theme: 'dark' }]) {
        await post(bad);
        assert.equal((await theme(page)).data, 'light', JSON.stringify(bad));
      }
      await post({ type: 'drylay:theme', theme: 'dark' });
      assert.deepEqual(await theme(page), { data: 'dark', paper: THEME.dark.paper });
      assert.ok(await chartHas(page, THEME.dark.flow) > 20, 'the paused chart is redrawn in the dark colour');
      assert.equal(await chartHas(page, THEME.light.flow), 0, 'no light line is left');
      assert.deepEqual(await variantLinks(page), ['?lang=en&case=timestamp-in-prompt&variant=b&embed=1&theme=dark']);
      await post({ type: 'drylay:theme', theme: 'light' });
      assert.deepEqual(await theme(page), { data: 'light', paper: THEME.light.paper });
      assert.ok(await chartHas(page, THEME.light.flow) > 20);
      await post({ type: 'drylay:theme', theme: 'dark' });
      await page.evaluate(() => { window.__noReload = true; });
      await page.locator('#insp .case-card .variants a').first().click();
      assert.equal(await page.evaluate(() => window.__noReload), true, 'switching variant after postMessage theme keeps same document');
      assert.deepEqual(await query(page), { lang: 'en', case: 'timestamp-in-prompt', variant: 'b', embed: '1', theme: 'dark' });
      assert.deepEqual(await theme(page), { data: 'dark', paper: THEME.dark.paper });
      await navigate(page, () => page.reload());
      assert.deepEqual(await query(page), { lang: 'en', case: 'timestamp-in-prompt', variant: 'b', embed: '1', theme: 'dark' });
      assert.deepEqual(await theme(page), { data: 'dark', paper: THEME.dark.paper });
    },
  },
  {
    targets: ['http'],
    name: 'a host page switches the theme of the page in its iframe',
    async run({ open }) {
      const { page } = await open();
      await page.evaluate(() => new Promise((resolve) => {
        const f = document.createElement('iframe');
        f.style.cssText = 'position:fixed;inset:0;width:800px;height:520px;z-index:99;border:0';
        f.src = location.origin + '/?embed=1&theme=light&lang=en&case=api-vs-gpu-day';
        f.onload = resolve;
        document.body.append(f);
      }));
      const frame = page.frames().find((f) => f !== page.mainFrame());
      await frame.waitForFunction(() => window.__drylay && !document.body.inert);
      assert.equal(await frame.evaluate(() => document.documentElement.dataset.theme), 'light');
      await page.evaluate(() => document.querySelector('iframe').contentWindow.postMessage({ type: 'drylay:theme', theme: 'dark' }, '*'));
      await frame.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      assert.equal(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor), THEME.dark.paper);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme ?? null), null, 'the host page keeps its own theme');
    },
  },
  {
    name: 'without embed=1 the editor is unchanged: no attribution, plain case links; a theme in the address still applies and carries',
    async run({ open }) {
      const plain = (await open({ hash: '?case=timestamp-in-prompt' })).page;
      assert.equal(await plain.evaluate(() => document.body.classList.contains('embed')), false);
      assert.equal(await plain.locator('#embed-link').isVisible(), false);
      assert.deepEqual(await visibility(plain, ['#pal', '.brand', '#menu', '#cases-menu', '#language', '.case-card .cli-cmd']), all(['#pal', '.brand', '#menu', '#cases-menu', '#language', '.case-card .cli-cmd'], true));
      assert.equal(await plain.evaluate(() => document.documentElement.dataset.theme ?? null), null);
      assert.deepEqual(await variantLinks(plain), ['?case=timestamp-in-prompt&variant=b']);
      const dark = (await open({ hash: '?lang=en&case=timestamp-in-prompt&theme=dark' })).page;
      assert.deepEqual(await theme(dark), { data: 'dark', paper: THEME.dark.paper });
      assert.equal(await dark.locator('#embed-link').isVisible(), false);
      assert.deepEqual(await variantLinks(dark), ['?lang=en&case=timestamp-in-prompt&variant=b&theme=dark']);
      assert.equal(await dark.locator('#case-menu a[data-case="agent-api-cache"]').getAttribute('href'), '?lang=en&case=agent-api-cache&theme=dark');
    },
  },
  {
    name: 'an embed without a case links to the full editor in its language and keeps no first-visit hint',
    async run({ open }) {
      const { page } = await open({ hash: '?embed=1&lang=ru' });
      assert.equal(await page.locator('#embed-link').getAttribute('href'), `${SITE}?lang=ru`);
      assert.equal(await page.locator('#embed-link').isVisible(), true);
      assert.equal(await page.locator('#run-hint').isVisible(), false, 'no onboarding popover covers the canvas');
    },
  },
];
