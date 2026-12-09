'use strict';
// The page embedded in another page (?embed=1): the options its address names, the theme message a host page posts,
// the case links that keep the page embedded in its theme, the link back to the full editor, and how the built page
// carries all of it. The browser side is test/browser/embed.mjs.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { THEME_MESSAGE, embedOptions, themeMessage, caseQuery, editorHref, embedUrl, embedSnippet } = require('../ui/embed.js');

const repo = path.join(__dirname, '..');
const SITE = 'https://drylay.tech/'; // rename: keep
const KEEP = 'rename' + ': keep';
const q = (s) => new URLSearchParams(s);

test('the address names embed, theme, speed and autorun; anything else keeps the default', () => {
  assert.deepEqual(embedOptions(q('')), { embed: false, theme: null, speed: 1, autorun: false });
  assert.deepEqual(embedOptions(q('embed=1&theme=dark&speed=16&autorun=1')), { embed: true, theme: 'dark', speed: 16, autorun: true });
  assert.deepEqual(embedOptions(q('embed=true&theme=light&speed=4&autorun=true')), { embed: true, theme: 'light', speed: 4, autorun: true });
  for (const bad of ['embed=0', 'embed=yes', 'embed=', 'embed']) assert.equal(embedOptions(q(bad)).embed, false, bad);
  for (const bad of ['theme=Dark', 'theme=auto', 'theme=', 'theme=dark%20']) assert.equal(embedOptions(q(bad)).theme, null, bad);
  for (const bad of ['speed=2', 'speed=0', 'speed=-4', 'speed=4.0', 'speed=1e1', 'speed=16x', 'speed=', 'speed=Infinity']) assert.equal(embedOptions(q(bad)).speed, 1, bad);
  for (const bad of ['autorun=0', 'autorun=on', 'autorun=']) assert.equal(embedOptions(q(bad)).autorun, false, bad);
});

test('only a well-formed drylay:theme message switches the theme', () => {
  assert.equal(THEME_MESSAGE, 'drylay:theme'); // rename: keep
  assert.equal(themeMessage({ type: THEME_MESSAGE, theme: 'dark' }), 'dark');
  assert.equal(themeMessage({ type: THEME_MESSAGE, theme: 'light', extra: 1 }), 'light');
  for (const bad of [null, undefined, 'drylay:theme', 42, [THEME_MESSAGE, 'dark'], { type: THEME_MESSAGE }, { type: THEME_MESSAGE, theme: 'auto' },
    { type: THEME_MESSAGE, theme: 'DARK' }, { type: 'drylay:other', theme: 'dark' }, { theme: 'dark' }, Object.assign([], { type: THEME_MESSAGE, theme: 'dark' })]) {
    assert.equal(themeMessage(bad), null, JSON.stringify(bad));
  }
});

test('a case link keeps the plain form outside an embed and adds embed=1 and the theme inside one', () => {
  assert.equal(caseQuery({ slug: 'timestamp-in-prompt' }), 'case=timestamp-in-prompt');
  assert.equal(caseQuery({ slug: 'x', variant: 'b', lang: 'ru' }), 'lang=ru&case=x&variant=b');
  assert.equal(caseQuery({ slug: 'x', variant: 'b', embed: true }), 'case=x&variant=b&embed=1');
  assert.equal(caseQuery({ slug: 'x', variant: 'b', lang: 'en', embed: true, theme: 'dark' }), 'lang=en&case=x&variant=b&embed=1&theme=dark');
  assert.equal(caseQuery({ slug: 'x', theme: 'light' }), 'case=x&theme=light', 'the theme of a page outside an embed carries too');
  assert.equal(caseQuery({ slug: 'x', embed: true, theme: 'sepia' }), 'case=x&embed=1', 'an unknown theme is left out');
  assert.equal(caseQuery({ slug: 'a&b c' }), 'case=a%26b+c', 'the slug is encoded');
});

test('the link to the full editor names the case, its variant and the language, or keeps a shared scenario', () => {
  assert.equal(editorHref(SITE, { slug: 'agent-api-cache', variant: 'b', lang: 'ru' }), SITE + '?case=agent-api-cache&variant=b&lang=ru');
  assert.equal(editorHref(SITE, { slug: 'agent-api-cache', variant: 'a', lang: 'en' }), SITE + '?case=agent-api-cache&variant=a&lang=en');
  assert.equal(editorHref(SITE, { lang: 'en' }), SITE + '?lang=en');
  assert.equal(editorHref(SITE, { lang: 'ru', hash: '#s=1j.abc' }), SITE + '?lang=ru#s=1j.abc');
  assert.equal(editorHref(SITE, { lang: 'en', hash: '#other' }), SITE + '?lang=en', 'only a share fragment carries');
  assert.equal(editorHref(SITE, { slug: 'x', lang: 'en', hash: '#s=1j.abc' }), SITE + '?case=x&variant=a&lang=en', 'a case link has no scenario fragment');
});

test('the built page carries the embed link, hidden outside an embed, and the theme protocol', () => {
  const page = fs.readFileSync(path.join(repo, 'drylay.html'), 'utf8');
  const link = /<a id="embed-link" class="embed-link" target="_blank" rel="noopener noreferrer" href="([^"]*)" data-ru="([^"]*)">([^<]*)<\/a>/.exec(page);
  assert.ok(link, 'the header has the embed link');
  assert.deepEqual(link.slice(1), [SITE, 'Сделано в Drylay ↗', 'Made with Drylay ↗']);
  const top = page.slice(page.indexOf('<header id="top">'), page.indexOf('</header>'));
  assert.ok(top.indexOf('id="embed-link"') > top.indexOf('class="grow"'), 'the link is at the right end of the header');
  assert.match(page, /\.embed-link \{ display: none; \}/, 'the link is hidden outside an embed');
  assert.match(page, /body\.embed \.embed-link \{[^}]*display: inline-flex/, 'an embed shows it');
  for (const hidden of ['#pal', '.brand', '#undo', '#redo', '#language', '#about', '#github', '#cases-menu', '#menu', '.case-card .cli-cmd', '#insp details.how']) {
    assert.ok(page.includes('body.embed ' + hidden), `an embed hides ${hidden}`);
  }
  assert.ok(page.includes("'drylay:theme'"), 'the page listens for the theme message'); // rename: keep
});

test('a renamed fork keeps the theme protocol and renames the attribution', () => {
  const lines = (file) => fs.readFileSync(path.join(repo, file), 'utf8').split('\n');
  const protocol = lines('ui/embed.js').filter((l) => l.includes("'drylay:theme'")); // rename: keep
  assert.equal(protocol.length, 1);
  assert.ok(protocol[0].includes(KEEP), 'the protocol line is kept by scripts/rename.js');
  const attribution = lines('ui/shell.html').filter((l) => l.includes('Made with Drylay'));
  assert.equal(attribution.length, 1);
  assert.ok(!attribution[0].includes(KEEP), 'the attribution follows a fork name');
});

test('embedUrl and embedSnippet build escaped iframe markup for cases and shared links', () => {
  assert.equal(
    embedUrl(SITE, { slug: 'timestamp-in-prompt', variant: 'b', lang: 'ru', theme: 'dark', autorun: true }),
    SITE + '?lang=ru&case=timestamp-in-prompt&variant=b&embed=1&theme=dark&autorun=1',
  );
  assert.equal(
    embedUrl(SITE, { slug: 'timestamp-in-prompt', theme: 'light' }),
    SITE + '?case=timestamp-in-prompt&embed=1&theme=light',
  );
  assert.equal(
    embedUrl(SITE, { lang: 'ru', theme: 'dark', hash: '#s=1g.abc' }),
    SITE + '?lang=ru&embed=1&theme=dark#s=1g.abc',
  );
  assert.equal(
    embedUrl(SITE, { slug: 'x', hash: '#s=1g.abc' }),
    SITE + '?case=x&embed=1',
    'case embed drops scenario hash',
  );
  const html = embedSnippet('https://drylay.tech/?case=a&embed=1&theme=light', { title: 'A "quoted" <case>', height: 520 });
  assert.equal(
    html,
    '<iframe src="https://drylay.tech/?case=a&amp;embed=1&amp;theme=light" title="A &quot;quoted&quot; &lt;case&gt;" width="100%" height="520" style="border:1px solid #d7d7dc;border-radius:8px" loading="lazy"></iframe>',
  );
});
