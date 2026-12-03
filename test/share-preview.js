'use strict';
// What a link to the page shows before anyone opens it: the description, the Open Graph and Twitter card of the
// official site with its preview image, and the tab icon. Only the official edition names the official address; a
// private edition keeps the description and the icon and names no outside host. Nothing in the head loads anything.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { generate } = require('../build.js');

const repo = path.join(__dirname, '..');
const SITE = 'https://drylay.tech/'; // rename: keep
const PREVIEW = 'docs/social-preview.png';
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
const page = (opt) => Object.entries(generate(repo, opt)).find(([name]) => name.endsWith('.html'))[1];
const official = page({});
const privatePage = page({ edition: 'acme', shareBase: 'https://tools.example/drylay/' });

const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const head = (html) => html.slice(0, html.indexOf('</head>'));
// Attributes of every tag with this name in the head, e.g. tags(html, 'meta').
function tags(html, name) {
  return [...head(html).matchAll(new RegExp(`<${name}\\s([^>]*)>`, 'g'))]
    .map(([, attrs]) => Object.fromEntries([...attrs.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, k, v]) => [k, decode(v)])));
}
// The content of <meta name|property="key">, or undefined; a key may appear once.
function meta(html, key) {
  const found = tags(html, 'meta').filter((m) => m.name === key || m.property === key);
  assert.ok(found.length <= 1, `${key} appears once`);
  return found[0]?.content;
}
// Width and height of a PNG from its IHDR chunk.
function png(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${file} is a PNG`);
  assert.equal(b.subarray(12, 16).toString(), 'IHDR');
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), bytes: b.length };
}

test('the official page describes the project in the words of its package', () => {
  assert.equal(meta(official, 'description'), pkg.description);
  assert.ok(pkg.description.length >= 70 && pkg.description.length <= 160, 'a search result shows the whole description');
});

test('the official page has an Open Graph and Twitter card with an absolute address and preview image', () => {
  const title = decode(/<title[^>]*>([^<]*)<\/title>/.exec(official)[1]);
  const want = {
    'og:type': 'website', 'og:site_name': 'drylay', 'og:title': title, 'og:description': pkg.description,
    'og:url': SITE, 'og:image': SITE + 'og.png', 'og:image:type': 'image/png', 'og:image:width': '1200', 'og:image:height': '630',
    'twitter:card': 'summary_large_image', 'twitter:title': title, 'twitter:description': pkg.description, 'twitter:image': SITE + 'og.png',
  };
  for (const [key, value] of Object.entries(want)) assert.equal(meta(official, key), value, key);
  const alt = meta(official, 'og:image:alt');
  assert.match(alt, /router/i, 'the alternative text says what the picture shows');
  assert.match(alt, /LLM/);
  assert.equal(meta(official, 'twitter:image:alt'), alt);
});

test('the preview image is the declared size and within the GitHub social preview limits', () => {
  const image = png(path.join(repo, PREVIEW));
  assert.deepEqual([image.width, image.height], [Number(meta(official, 'og:image:width')), Number(meta(official, 'og:image:height'))]);
  assert.ok(image.width >= 640 && image.height >= 320, 'GitHub needs at least 640×320');
  assert.ok(image.bytes < 1000000, `GitHub accepts less than 1 MB, got ${image.bytes} bytes`);
});

test('a private edition keeps the description and the icon but names neither the official site nor its image', () => {
  assert.equal(meta(privatePage, 'description'), pkg.description);
  assert.deepEqual(tags(privatePage, 'meta').filter((m) => /^(og|twitter):/.test(m.property || m.name || '')), []);
  assert.doesNotMatch(head(privatePage), /drylay\.tech|og\.png/); // rename: keep
  assert.deepEqual(tags(privatePage, 'link'), tags(official, 'link'));
});

test('the tab icon is an inline SVG that the page draws without a request', () => {
  const links = tags(official, 'link');
  assert.deepEqual(links.map((l) => l.rel), ['icon'], 'one icon and no other linked resource in the head');
  const [{ href, type }] = links;
  assert.equal(type, 'image/svg+xml');
  assert.match(href, /^data:image\/svg\+xml,/);
  const svg = decodeURIComponent(href.slice(href.indexOf(',') + 1));
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 32 32"[^>]*>[\s\S]*<\/svg>$/);
  assert.deepEqual(svg.match(/https?:\/\/[^"']*/g), ['http://www.w3.org/2000/svg'], 'the namespace is the only address');
  assert.doesNotMatch(svg, /<script|<image|<use|href=|url\(|on\w+=/i);
});

test('the published site serves the preview image at /og.png beside the page', () => {
  const ci = fs.readFileSync(path.join(repo, '.github/workflows/ci.yml'), 'utf8');
  const step = /- name: Stage Pages\n(?: {8}.*\n)+/.exec(ci);
  assert.ok(step, 'the workflow has a Stage Pages step');
  assert.match(step[0], /cp drylay\.html site\/index\.html/);
  assert.match(step[0], new RegExp(`cp ${PREVIEW.replace('.', '\\.')} site/og\\.png`));
  assert.equal(new URL(meta(official, 'og:image')).pathname, '/og.png');
});
