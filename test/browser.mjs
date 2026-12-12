#!/usr/bin/env node
/* Browser checks in real Chromium.
   node test/browser.mjs [--suite <name>] [--artifact <absolute-path> | --url <url>]
   Without --suite every suite runs except the opt-in measurement suite "scale".
   Without --url the HTML (default: drylay.html) is opened from disk with the network off and through a temporary local
   HTTP server. --url checks a published copy. Exit 0: every check passed; 1: a check failed; 2: usage or setup error.
   Needs the separate QA kit: npm ci --prefix test/qa && npm exec --prefix test/qa -- playwright-core install chromium */
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SUITES = { review: './browser/review.mjs', baseline: './browser/baseline.mjs', modules: './browser/modules.mjs', service: './browser/service.mjs', metrics: './browser/metrics.mjs', scenario: './browser/scenario.mjs', editor: './browser/editor.mjs', edition: './browser/edition.mjs', delivery: './browser/delivery.mjs', release: './browser/release.mjs', scale: './browser/scale.mjs', cases: './browser/cases.mjs', history: './browser/history.mjs', guide: './browser/guide.mjs', layout: './browser/layout.mjs', embed: './browser/embed.mjs' };
// Suites that run only when named with --suite: measurements, not checks every change must pass.
const OPT_IN = new Set(['scale']);
const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const usage = (m) => { console.error(`browser: ${m}\nUsage: node test/browser.mjs [--suite ${Object.keys(SUITES).join('|')}] [--artifact <absolute-path> | --url <url>]`); process.exit(2); };

const opt = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const k = process.argv[i], v = process.argv[i + 1];
  if (!['--suite', '--artifact', '--url'].includes(k) || v == null || v.startsWith('--')) usage(`unexpected argument ${k}`);
  opt[k.slice(2)] = v;
}
if (opt.suite && !SUITES[opt.suite]) usage(`unknown suite ${opt.suite}`);
if (opt.artifact && opt.url) usage('use either --artifact or --url');
if (opt.artifact && (!path.isAbsolute(opt.artifact) || !existsSync(opt.artifact))) usage('--artifact needs the absolute path of an existing file');
if (opt.url && !/^https?:\/\//.test(opt.url)) usage('--url needs an http(s) address');

let chromium;
try { ({ chromium } = createRequire(path.join(repo, 'test', 'qa', 'package.json'))('playwright-core')); }
catch { usage('the QA kit is missing. Run: npm ci --prefix test/qa && npm exec --prefix test/qa -- playwright-core install chromium'); }

let server;
const targets = [];
if (opt.url) targets.push({ name: 'url', href: opt.url });
else {
  const file = opt.artifact || path.join(repo, 'drylay.html'), bytes = readFileSync(file);
  server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x'), ok = pathname === '/' || pathname === '/index.html';
    res.writeHead(ok ? 200 : 404, { 'content-type': ok ? 'text/html; charset=utf-8' : 'text/plain' }).end(ok ? bytes : 'not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  targets.push({ name: 'file', href: pathToFileURL(file).href, offline: true, file }, { name: 'http', href: `http://127.0.0.1:${server.address().port}/`, file });
}

// The page may ask for its optional web font over HTTP(S). Every other request must stay on the page's own origin.
const OPTIONAL_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
// init: an optional script that runs in the page before its own scripts, on every load. file: the absolute path of
// another built page, opened from disk with the network off instead of the target. href: the http(s) address of another
// page, which may reach its own origin only. permissions: browser permissions for the context, e.g. clipboard access.
// requests: every http(s) address the pages of the context asked for, in order.
async function open(browser, opened, { viewport = { width: 1280, height: 800 }, hash = '', init, file, href, permissions = [] } = {}) {
  const target = file ? { href: pathToFileURL(file).href, offline: true } : href ? { href } : opened;
  const context = await browser.newContext({ viewport, offline: !!target.offline, permissions }), requests = [];
  context.on('request', (r) => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  if (init) await context.addInitScript(init);
  const page = await context.newPage(), problems = [], origin = new URL(target.href).origin;
  page.on('pageerror', (e) => problems.push('page error: ' + e.message));
  page.on('request', (r) => {
    if (!/^https?:/.test(r.url())) return;
    const u = new URL(r.url());
    if (target.offline || (u.origin !== origin && !OPTIONAL_HOSTS.has(u.hostname))) problems.push('network request: ' + u.href);
  });
  await context.route(/^https?:/, (route) => (new URL(route.request().url()).origin === origin && !target.offline ? route.continue() : route.abort()));
  await page.goto(target.href + hash);
  await page.waitForFunction(() => window.__drylay && !document.body.inert);
  return { page, context, problems, requests };
}

const browser = await chromium.launch();
let failed = 0, passed = 0;
try {
  console.log(`Chromium ${browser.version()}, Node ${process.version}`);
  for (const name of opt.suite ? [opt.suite] : Object.keys(SUITES).filter((s) => !OPT_IN.has(s))) {
    const { checks } = await import(SUITES[name]);
    for (const target of targets) {
      // check.targets: the only targets a check applies to (file, http, url); all when absent.
      for (const check of checks.filter((c) => !c.targets || c.targets.includes(target.name))) {
        const label = `${name}/${target.name} ${check.name}`;
        const opened = [], session = { target, repo, open: async (o) => { const s = await open(browser, target, o); opened.push(s); return s; } };
        try {
          await check.run(session);
          const problems = opened.flatMap((s) => s.problems);
          if (problems.length) throw new Error(problems.join('\n'));
          passed++; console.log(`✔ ${label}`);
        } catch (e) {
          failed++; console.log(`✖ ${label}\n  ${String(e.message).split('\n').join('\n  ')}`);
        } finally { for (const s of opened) await s.context.close(); }
      }
    }
  }
} finally { await browser.close(); if (server) server.close(); }
console.log(failed ? `FAILED: ${failed} of ${failed + passed} browser checks.` : `OK: ${passed} browser checks.`);
process.exitCode = failed ? 1 : 0;
