// Suite "edition": a private edition, built with its own ID and a private node, keeps one draft per installation, makes
// links that open where it runs, hands over JSON when it has no address, and asks no outside host for anything. The
// target of the run is the official edition: it keeps drylay.v1 and refuses the private node with a diagnosis.
// Each check opens the private pages the way the target is opened: from disk for "file", over HTTP for "http".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { privateEdition } = require('../private-node.js');

const SHARE_BASE = 'https://tools.example/drylay/';
// Built once for the whole suite: acme with a link address, the same edition without one, each with the private node.
let built;
function editions() {
  if (built) return built;
  const linked = privateEdition({ args: ['--edition', 'acme', '--share-base', SHARE_BASE] });
  const bare = privateEdition({ args: ['--edition', 'acme'] });
  const root = mkdtempSync(path.join(os.tmpdir(), 'drylay-installations-'));
  process.on('exit', () => { for (const dir of [linked.dir, bare.dir, root]) rmSync(dir, { recursive: true, force: true }); });
  // Two installations of the linked build side by side, as an operator copies the page into two folders.
  const pages = {};
  for (const name of ['one', 'two']) {
    mkdirSync(path.join(root, name));
    copyFileSync(path.join(linked.dir, 'drylay.html'), pages[name] = path.join(root, name, 'acme.html'));
  }
  copyFileSync(path.join(bare.dir, 'drylay.html'), pages.bare = path.join(root, 'acme-bare.html'));
  // The same folders served over HTTP under one origin.
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    // Each folder answers at /one/, /one/index.html and, as behind a reverse proxy mount, /one without the slash.
    const m = /^\/(one|two|bare)(\/|\/index\.html)?$/.exec(pathname);
    res.writeHead(m ? 200 : 404, { 'content-type': m ? 'text/html; charset=utf-8' : 'text/plain' }).end(m ? readFileSync(pages[m[1]]) : 'not found');
  });
  const listening = new Promise((resolve) => server.listen(0, '127.0.0.1', () => { server.unref(); resolve(`http://127.0.0.1:${server.address().port}`); }));
  return (built = { linked, bare, pages, listening });
}
// A private page opened the way the target is: {file} from disk or {href} over HTTP. name: one, two or bare. tail: what
// follows the folder name in the HTTP address: '/', '/index.html' or '' for a mount without the trailing slash.
async function where(target, name, hash = '', tail = '/') {
  const { pages, listening } = editions();
  if (target.name === 'file') return { file: pages[name], hash };
  return { href: `${await listening}/${name}${tail}`, hash };
}
// The same browser profile opens another page: a second tab of the context.
async function another(context, address, problems) {
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push('page error: ' + e.message));
  await page.goto(address.file ? pathToFileURL(address.file).href : address.href);
  await ready(page);
  return page;
}
const ready = (page) => page.waitForFunction(() => window.__drylay && !document.body.inert);
// The name of the first node, renamed in the inspector as a user does; the draft is saved 300 ms later.
async function rename(page, name) {
  await page.evaluate(() => window.__drylay.select({ kind: 'node', id: window.__drylay.G.nodes[0].id }));
  await page.locator('#insp [data-name]').fill(name);
  await page.evaluate(() => window.__drylay.select(null));
}
const keys = (page) => page.evaluate(() => Object.keys(localStorage).sort());
async function exported(page) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  const text = await page.locator('#json').inputValue();
  await page.locator('#dlg-json [data-close]').click();
  await page.locator('#dlg-json').waitFor({ state: 'hidden' });
  return JSON.parse(text);
}
async function shareDialog(page) {
  await page.locator('#menu summary').click();
  await page.locator('#share').click();
  await page.locator('#dlg-share').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#share-url').value || document.querySelector('#share-msg').textContent);
  return {
    link: await page.locator('#share-url').inputValue(),
    field: await page.locator('#share-url').isVisible(),
    json: await page.locator('#share-json').isVisible(),
    note: await page.locator('#share-msg').textContent(),
  };
}
// A diagram with the private node: one request with a 100-token prompt reaches a limit of 99 tokens.
const LIMITED = {
  dir: 'h', cfg: { thr: 75 },
  nodes: [
    { id: 'c', type: 'source', name: 'Client', x: 40, y: 40, trace: [{ t: 0, prompt: 100, out: 10 }] },
    { id: 'l', type: 'promptlimit', name: 'Limit', x: 280, y: 40, p: { maxPrompt: 99 } },
    { id: 'b', type: 'service', name: 'Backend', x: 520, y: 40 },
  ],
  edges: [{ from: 'c', to: 'l' }, { from: 'l', to: 'b' }],
};
async function importJSON(page, text) {
  await page.locator('#menu summary').click();
  await page.locator('[data-dlg="json"]').click();
  await page.locator('#json').fill(text);
  await page.locator('#json-load').click();
}

export const checks = [
  {
    name: 'the official edition keeps its drafts under drylay.v1',
    async run({ open }) {
      const { page } = await open();
      await rename(page, 'Official Ω');
      await page.waitForFunction(() => /Official Ω/.test(localStorage.getItem('drylay.v1') || ''));
      assert.deepEqual((await keys(page)).filter((k) => !k.endsWith('.lang')), ['drylay.v1']);
    },
  },
  {
    name: 'two installations of a private edition in one browser keep their own drafts',
    async run({ open, target }) {
      const one = await where(target, 'one'), two = await where(target, 'two');
      const { page, context, problems } = await open(one);
      const key = (address) => `acme.v1:${address.file ? pathToFileURL(address.file).href : new URL(address.href).pathname.replace(/\/?$/, '/')}`;
      await rename(page, 'First Ω');
      await page.waitForFunction((k) => /First Ω/.test(localStorage.getItem(k) || ''), key(one));
      const second = await another(context, two, problems);
      assert.notEqual(await second.evaluate(() => window.__drylay.G.nodes[0].name), 'First Ω', 'the second installation does not open the draft of the first');
      await rename(second, 'Second Ω');
      await second.waitForFunction((k) => /Second Ω/.test(localStorage.getItem(k) || ''), key(two));
      assert.deepEqual((await keys(second)).filter((k) => !k.endsWith('.lang')), [key(one), key(two)].sort(), 'no drylay.v1 and one key per installation');
      for (const [p, name] of [[page, 'First Ω'], [second, 'Second Ω']]) {
        await Promise.all([p.waitForEvent('load'), p.reload()]);
        await ready(p);
        assert.equal(await p.evaluate(() => window.__drylay.G.nodes[0].name), name);
      }
    },
  },
  {
    name: 'two mounts without a trailing slash keep their own drafts, and each mount is one installation with its folder and page',
    async run({ open, target }) {
      if (target.name === 'file') {
        // From disk the page file is the installation: the same file keeps its draft when opened with a query.
        const one = await where(target, 'one');
        const { page, context, problems } = await open(one);
        await rename(page, 'File Ω');
        await page.waitForFunction(() => /File Ω/.test(Object.values(localStorage).join()));
        const again = await another(context, { href: pathToFileURL(one.file).href + '?lang=en' }, problems);
        assert.equal(await again.evaluate(() => window.__drylay.G.nodes[0].name), 'File Ω');
        return;
      }
      const one = await where(target, 'one', '', ''), two = await where(target, 'two', '', '');
      const { page, context, problems } = await open(one);
      await rename(page, 'Mount one Ω');
      await page.waitForFunction(() => localStorage.getItem('acme.v1:/one/')?.includes('Mount one Ω'));
      const second = await another(context, two, problems);
      assert.notEqual(await second.evaluate(() => window.__drylay.G.nodes[0].name), 'Mount one Ω', '/two does not open the draft of /one');
      await rename(second, 'Mount two 雪');
      await second.waitForFunction(() => localStorage.getItem('acme.v1:/two/')?.includes('Mount two 雪'));
      assert.deepEqual((await keys(second)).filter((k) => !k.endsWith('.lang')), ['acme.v1:/one/', 'acme.v1:/two/']);
      for (const [p, name] of [[page, 'Mount one Ω'], [second, 'Mount two 雪']]) {
        await Promise.all([p.waitForEvent('load'), p.reload()]);
        await ready(p);
        assert.equal(await p.evaluate(() => window.__drylay.G.nodes[0].name), name, 'kept after reload');
      }
      // The mount, its folder and its page are one installation.
      for (const tail of ['/', '/index.html']) {
        const view = await another(context, await where(target, 'one', '', tail), problems);
        assert.equal(await view.evaluate(() => window.__drylay.G.nodes[0].name), 'Mount one Ω', `/one${tail}`);
        await view.close();
      }
    },
  },
  {
    name: 'a private page opens a bundled case from its own data and leaves the draft of its installation as it was',
    async run({ open, target }) {
      const address = await where(target, 'one');
      const { page, context, problems } = await open(address);
      await rename(page, 'Private draft Ω');
      await page.waitForFunction(() => /Private draft Ω/.test(Object.values(localStorage).join()));
      const before = await page.evaluate(() => ({ ...localStorage }));
      const linked = await another(context, address.file ? { href: pathToFileURL(address.file).href + '?case=replica-prefix-cache' } : { href: address.href + '?case=replica-prefix-cache' }, problems);
      assert.deepEqual(await linked.evaluate(() => window.__drylay.G.nodes.map((n) => [n.type, n.name, Array.isArray(n.trace) ? n.trace.length : null])),
        [['source', 'Synthetic trace', 3], ['router', 'Router', null], ['llm', 'LLM-1', null]]);
      await rename(linked, 'Edited case Ω');
      await linked.waitForTimeout(500);
      assert.deepEqual(await linked.evaluate(() => ({ ...localStorage })), before, 'the installation draft is untouched');
    },
  },
  {
    name: 'without storage a private page still edits, exports and says the draft was not saved',
    async run({ open, target }) {
      const denied = `Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } });`;
      const { page } = await open({ ...(await where(target, 'one')), init: denied });
      await rename(page, 'Kept in the page');
      await page.waitForFunction(() => /Could not save the draft/.test(document.querySelector('#toast').textContent));
      assert.equal((await exported(page)).nodes[0].name, 'Kept in the page');
      await importJSON(page, JSON.stringify(LIMITED));
      await page.locator('#dlg-json').waitFor({ state: 'hidden' });
      assert.deepEqual((await exported(page)).nodes.map((n) => n.type), ['source', 'promptlimit', 'service']);
    },
  },
  {
    name: 'a link opens where the private page runs and gives the colleague the same diagram in a clean browser',
    async run({ open, target }) {
      const address = await where(target, 'one');
      const { page } = await open({ ...address, permissions: ['clipboard-read', 'clipboard-write'] });
      await importJSON(page, JSON.stringify(LIMITED));
      await page.locator('#dlg-json').waitFor({ state: 'hidden' });
      const shared = await shareDialog(page);
      const base = address.file ? SHARE_BASE : address.href;
      assert.ok(shared.link.startsWith(base + '#s=1'), `${shared.link} starts with ${base}`);
      assert.deepEqual([shared.field, shared.json], [true, false]);
      await page.locator('#share-copy').click();
      await page.waitForFunction(() => document.querySelector('#share-msg').textContent === 'Link copied.');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), shared.link);
      // The colleague's browser has nothing stored; from disk the page of the same build opens the fragment.
      const hash = new URL(shared.link).hash;
      const colleague = await open({ ...(await where(target, 'two')), hash });
      const graph = await colleague.page.evaluate(() => window.__drylay.G);
      assert.deepEqual(graph.nodes.map((n) => [n.type, n.name]), LIMITED.nodes.map((n) => [n.type, n.name]));
      assert.equal(await colleague.page.locator('#my-diagram').evaluate((b) => b.hidden), false, 'the menu offers the own diagram back');
    },
  },
  {
    name: 'when the clipboard refuses, the link stays selected for copying by hand',
    async run({ open, target }) {
      const refuse = `Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) } });`;
      const { page } = await open({ ...(await where(target, 'one')), init: refuse });
      const shared = await shareDialog(page);
      await page.locator('#share-copy').click();
      await page.waitForFunction(() => document.querySelector('#share-msg').textContent === 'Copy the selected link.');
      const selection = await page.evaluate(() => { const f = document.activeElement; return { id: f.id, start: f.selectionStart, end: f.selectionEnd, length: f.value.length }; });
      assert.deepEqual(selection, { id: 'share-url', start: 0, end: shared.link.length, length: shared.link.length });
    },
  },
  {
    name: 'an edition without an address offers the JSON export instead of a link from disk',
    async run({ open, target }) {
      const { page } = await open(await where(target, 'bare'));
      const shared = await shareDialog(page);
      if (target.name === 'http') {
        assert.ok(shared.link.startsWith(new URL('/bare/', page.url()).href + '#s=1'), 'a served page still links to itself');
        return;
      }
      assert.deepEqual({ link: shared.link, field: shared.field, json: shared.json }, { link: '', field: false, json: true });
      assert.match(shared.note, /JSON/);
      await page.locator('#share-json').click();
      await page.locator('#dlg-json').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#dlg-share').evaluate((d) => d.open), false);
      const shown = JSON.parse(await page.locator('#json').inputValue());
      assert.deepEqual(shown.nodes.map((n) => n.id), await page.evaluate(() => window.__drylay.G.nodes.map((n) => n.id)), 'the JSON of the open diagram');
    },
  },
  {
    name: 'the official page links to itself when served and to its public address from disk',
    async run({ open, target }) {
      const { page } = await open();
      const shared = await shareDialog(page);
      const base = target.name === 'file' ? 'https://drylay.tech/' : new URL(target.href).href.replace(/[?#].*$/, '');
      assert.ok(shared.link.startsWith(base + '#s=1'), `${shared.link} starts with ${base}`);
    },
  },
  {
    // A clean browser has no language chosen, so the link names Russian when it was made in Russian; an English link
    // stays without a query. The scenario in the fragment is the same in both.
    name: 'a link made in Russian asks for Russian and opens the same diagram in Russian in a clean browser',
    async run({ open, target }) {
      // A diagram of its own: the names of a template follow the language, these stay as written.
      const graph = { dir: 'h', cfg: { thr: 75 }, nodes: [{ id: 'c', type: 'source', name: 'Team Ω', x: 40, y: 40 }, { id: 's', type: 'service', name: 'API Ω', x: 300, y: 40 }], edges: [{ id: 'e', from: 'c', to: 's' }] };
      const { page } = await open({ hash: '?lang=en#s=1j.' + Buffer.from(JSON.stringify(graph)).toString('base64url') });
      const en = new URL((await shareDialog(page)).link);
      await page.locator('#dlg-share [data-close]').click();
      await page.locator('#language').click();
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'ru');
      const ru = new URL((await shareDialog(page)).link);
      const base = target.name === 'file' ? 'https://drylay.tech/' : new URL(target.href).href.replace(/[?#].*$/, '');
      assert.deepEqual([en.origin + en.pathname, en.search], [base, ''], en.href.slice(0, 80));
      assert.deepEqual([ru.origin + ru.pathname, ru.search], [base, '?lang=ru'], ru.href.slice(0, 80));
      assert.match(ru.hash, /^#s=1/);
      assert.equal(ru.hash, en.hash, 'the same scenario in both languages');
      // Opened by a colleague: the official page from disk stands in for its public address.
      const want = await page.evaluate(() => window.__drylay.G.nodes.map((n) => [n.type, n.name]));
      const colleague = await open({ hash: ru.search + ru.hash });
      assert.equal(await colleague.page.evaluate(() => document.documentElement.lang), 'ru');
      assert.equal(await colleague.page.locator('#language').textContent(), 'EN', 'the page offers English, so it is in Russian');
      assert.deepEqual(await colleague.page.evaluate(() => window.__drylay.G.nodes.map((n) => [n.type, n.name])), want);
      const english = await open({ hash: en.search + en.hash });
      assert.equal(await english.page.evaluate(() => document.documentElement.lang), 'en', 'without ?lang=ru the link opens in English');
    },
  },
  {
    name: 'a private page asks no outside host for anything, while the official page over HTTP asks only for its web font',
    async run({ open, target }) {
      const { page, requests } = await open(await where(target, 'one'));
      await page.evaluate(() => document.fonts && document.fonts.ready);
      await page.waitForTimeout(300);
      const origin = new URL(page.url()).origin;
      assert.deepEqual(requests.filter((u) => new URL(u).origin !== origin), [], 'no request outside the page origin');
      if (target.name === 'file') assert.deepEqual(requests, [], 'a page from disk makes no request at all');
      const links = await page.evaluate(() => [...document.querySelectorAll('link')].map((l) => `${l.rel} ${l.href}`));
      // The tab icon is drawn from an inline SVG; any link with an address would be a request.
      assert.deepEqual(links.filter((l) => !/^icon data:image\/svg\+xml,/.test(l)), [], 'no stylesheet, preconnect, dns-prefetch or icon address');
      // The recorder is live: the official page served over HTTP asks the font host and nothing else outside.
      const official = await open();
      await official.page.waitForTimeout(300);
      const outside = official.requests.filter((u) => new URL(u).origin !== new URL(official.page.url()).origin).map((u) => new URL(u).hostname);
      if (target.name === 'http') assert.deepEqual([...new Set(outside)], ['fonts.googleapis.com']);
      else assert.deepEqual(outside, []);
    },
  },
  {
    name: 'the private node is edited in its page, runs in the CLI of the same build and is refused with a diagnosis by the official page',
    async run({ open, target }) {
      const { linked } = editions();
      const { page } = await open(await where(target, 'one'));
      await page.locator('#pal [data-type="promptlimit"]').click();
      await page.locator('#insp [data-k="maxPrompt"]').fill('99');
      await importJSON(page, JSON.stringify(LIMITED));
      await page.locator('#dlg-json').waitFor({ state: 'hidden' });
      const graph = await exported(page);
      const file = path.join(linked.dir, `limit-${target.name}.json`);
      writeFileSync(file, JSON.stringify(graph));
      const cli = (dir) => spawnSync(process.execPath, [path.join(dir, 'cli.js'), 'run', file, '--seed', '1', '--seeds', '1', '--duration', '30', '--warmup', '0', '--json'],
        { cwd: dir, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: 'en' } });
      const same = cli(linked.dir);
      assert.equal(same.status, 0, same.stderr);
      assert.equal(JSON.parse(same.stdout).mean.arr, 1);
      const official = await open();
      const before = await exported(official.page);
      await importJSON(official.page, JSON.stringify(graph));
      await official.page.waitForFunction(() => document.querySelector('#json-msg').textContent);
      assert.match(await official.page.locator('#json-msg').textContent(), /Node "l" has type "promptlimit", which this build does not include\./);
      await official.page.locator('#dlg-json [data-close]').click();
      assert.deepEqual(await exported(official.page), before, 'the official diagram stays');
    },
  },
];
