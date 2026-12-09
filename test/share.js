'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { template, sanitize, exportScenario } = require('../types.js');
const share = require('../ui/share.js');

test('a shared scenario round-trips in the editor, including Unicode, traces and events', async () => {
  const g = template('gateway', 'v');
  g.nodes[0].name = 'Команда Ω 🧪';
  g.nodes[0].trace = [{ t: 0, prompt: 100, out: 10, shared: 20, prefix: 'π' }];
  g.events = [{ t: 120, do: 'kill', node: 'n4' }];
  g.cfg.traceClock = 'shared';
  const snapshot = exportScenario(g);
  const fragment = await share.encode(snapshot);
  assert.match(fragment, /^#s=1[jg]\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(exportScenario(sanitize(await share.decode(fragment))), snapshot);
});

test('plain links work without compression APIs and support an empty canvas', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'CompressionStream');
  Object.defineProperty(globalThis, 'CompressionStream', { configurable: true, value: undefined });
  try {
    const graph = { nodes: [], edges: [] };
    const fragment = await share.encode(graph);
    assert.match(fragment, /^#s=1j\./);
    assert.deepEqual(await share.decode(fragment), graph);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'CompressionStream', descriptor);
    else delete globalThis.CompressionStream;
  }
});

test('unknown, invalid and oversized links fail before applying a scenario', async () => {
  assert.equal(await share.decode('#section'), null);
  await assert.rejects(share.decode('#s=2j.e30'), /version|верси/);
  for (const hash of ['#s=', '#s=1j.??', '#s=1j.e30', '#s=1g.YQ']) {
    await assert.rejects(share.decode(hash), /invalid|повреждена/);
  }
  await assert.rejects(share.encode({ nodes: [], edges: [], note: 'x'.repeat(1024 * 1024) }), /large|больш/);
});


test('graph size limits apply before creating a link or handing it to the editor', async () => {
  const graph = { nodes: Array.from({ length: 257 }, (_, n) => ({ type: 'service', id: String(n) })), edges: [] };
  await assert.rejects(share.encode(graph), /large|больш/);
  const fragment = '#s=1j.' + Buffer.from(JSON.stringify(graph)).toString('base64url');
  await assert.rejects(share.decode(fragment), /large|больш/);
});

// ---------- drylay share: the same link from the command line ----------
// The CLI writes the fragment the editor reads: ui/share.js decodes it, and refuses or accepts a scenario where the CLI
// does. The page is not part of the npm archive, so the CLI carries its own writer; these probes keep the two in step.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { privateEdition } = require('./private-node.js');

const repo = path.join(__dirname, '..');
const CLI = path.join(repo, 'cli.js');
const OFFICIAL = 'https://drylay.tech/'; // rename: keep
const temps = [];
const temp = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-share-'))); temps.push(dir); return dir; };
process.on('exit', () => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true }); });
// lang: the language from DRYLAY_LANG; flag: the language from --lang instead, with DRYLAY_LANG left out.
const cliShare = (args, { cwd = temp(), lang = 'en', flag, cli = CLI } = {}) => {
  const env = { ...process.env, DRYLAY_LANG: lang };
  if (flag) delete env.DRYLAY_LANG;
  const r = spawnSync(process.execPath, [cli, ...(flag ? ['--lang', flag] : []), 'share', ...args], { cwd, encoding: 'utf8', env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, cwd };
};
const writeJSON = (dir, name, value) => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); return file; };
// The link of a successful share: one line on stdout, the edition address, ?lang=ru when the link was made in Russian
// (an English link has no query) and the fragment the editor reads.
function link(r, base = OFFICIAL, lang = 'en') {
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\S+\n$/, 'standard output holds the link alone');
  const url = new URL(r.stdout.trim());
  assert.equal(url.origin + url.pathname, base, url.href.slice(0, 80));
  assert.equal(url.search, lang === 'ru' ? '?lang=ru' : '', url.href.slice(0, 80));
  assert.match(url.hash, /^#s=1/, url.href.slice(0, 80));
  return url.hash;
}
const loaded = (file) => exportScenario(require('../cli.js').loadScenario(file, { noTraces: true }).g);

test('share prints a link to the official editor that the editor reads back as the same scenario', async () => {
  const dir = temp(), g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8'));
  g.nodes[0].name = 'Команда Ω 🧪';
  g.events = [{ t: 120, do: 'kill', node: g.nodes[1].id }];
  const file = writeJSON(dir, 'plans/platform.json', g);
  const r = cliShare(['plans/platform.json'], { cwd: dir });
  const fragment = link(r);
  assert.match(fragment, /^#s=1g\.[A-Za-z0-9_-]+$/, 'a compressible scenario is gzip-encoded');
  const opened = await share.read(fragment);
  assert.deepEqual(exportScenario(sanitize(opened.graph)), loaded(file));
  assert.equal(r.stderr, '');
  assert.equal(cliShare([file]).stdout, r.stdout, 'the link is the same in every directory');
  // A link made in Russian opens the editor in Russian; the scenario in the fragment is the same in both languages.
  for (const options of [{ lang: 'ru' }, { flag: 'ru' }]) assert.equal(link(cliShare([file], options), OFFICIAL, 'ru'), fragment, JSON.stringify(options));
  assert.equal(link(cliShare([file], { flag: 'en' })), fragment);
});

test('a trace file stays private: the link carries its path, never its requests, and says so', async () => {
  const dir = temp(), g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'replay.json'), 'utf8'));
  const source = g.nodes.find((n) => typeof n.trace === 'string');
  source.trace = 'traces/secret.jsonl';
  const secret = 'SECRET-PROMPT-PREFIX-7f3a';
  fs.mkdirSync(path.join(dir, 'traces'));
  fs.writeFileSync(path.join(dir, 'traces/secret.jsonl'), JSON.stringify({ t: 0, prompt_tokens: 10, completion_tokens: 5, prefix: secret }) + '\n');
  const file = writeJSON(dir, 'replay.json', g);
  for (const trace of [true, false]) {
    if (!trace) fs.rmSync(path.join(dir, 'traces'), { recursive: true });
    const r = cliShare([file], { cwd: dir }), opened = await share.read(link(r));
    assert.equal(opened.text.includes(secret), false, 'no request of the file is in the link');
    assert.equal(opened.graph.nodes.find((n) => n.id === source.id).trace, 'traces/secret.jsonl');
    assert.match(r.stderr, /traces\/secret\.jsonl/);
    assert.match(r.stderr, /path/i);
  }
  const ru = cliShare([file], { cwd: dir, lang: 'ru' });
  assert.equal(ru.status, 0, ru.stderr);
  assert.match(ru.stderr, /traces\/secret\.jsonl/);
});

test('requests embedded in the scenario travel with the link, and share says how many', async () => {
  const dir = temp(), g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8'));
  g.nodes[0].trace = [{ t: 0, prompt: 100, out: 10, shared: 20, prefix: 'π' }, { t: 1, prompt: 200, out: 20, session: 's1' }];
  const file = writeJSON(dir, 'embedded.json', g), r = cliShare([file]);
  const opened = await share.read(link(r));
  assert.deepEqual(exportScenario(sanitize(opened.graph)).nodes[0].trace, loaded(file).nodes[0].trace);
  assert.match(r.stderr, /\b2\b.*embedded/);
});

// A scenario of a given size, every element valid for the loader, so the scenario the CLI encodes is the one given.
// noise gives each request a session ID of that many pseudo-random characters, which gzip cannot shorten much.
function noisy(length, seed) {
  let x = seed * 2654435761 % 4294967296, out = '';
  for (let i = 0; i < length; i++) { x = (x * 1664525 + 1013904223) % 4294967296; out += 'abcdefghijklmnopqrstuvwxyz0123456789'[x % 36]; }
  return out;
}
function sized({ nodes = 3, edges = 1, events = 0, rows = 0, session = '', noise = 0 } = {}) {
  const ids = Array.from({ length: nodes }, (_, i) => 'n' + i);
  const pairs = [];
  for (let i = 1; i < nodes && pairs.length < edges; i++) for (let j = i + 1; j < nodes && pairs.length < edges; j++) pairs.push({ from: ids[i], to: ids[j] });
  if (pairs.length < edges) throw new Error('not enough nodes for the edges');
  return { dir: 'h', basis: 'assumed', cfg: { thr: 70 },
    events: Array.from({ length: events }, (_, i) => ({ t: i, do: 'kill', node: ids[1] })),
    nodes: ids.map((id, i) => (i === 0 ? { id, type: 'source', name: 'Client', x: 0, y: 0, p: {}, trace: Array.from({ length: rows }, (_, t) => ({ t: 0, prompt: 1, out: 1, ...(session ? { session: session + t } : noise ? { session: noisy(noise, t + 1) } : {}) })) }
      : { id, type: 'service', name: 'S' + i, x: i, y: 0, p: {} })),
    edges: pairs };
}
// The editor's writer and the CLI accept and refuse the same scenarios at each limit of a link.
test('share refuses a scenario at the same limits as the editor, with a reason, and accepts the largest allowed', async () => {
  const dir = temp();
  const cases = [['nodes', { nodes: 256 }, { nodes: 257 }], ['edges', { nodes: 34, edges: 512 }, { nodes: 34, edges: 513 }],
    ['events', { events: 4096 }, { events: 4097 }], ['rows', { rows: 32768 }, { rows: 32769 }],
    ['bytes', { rows: 9000, session: 'x'.repeat(60) }, { rows: 12000, session: 'x'.repeat(80) }],
    ['chars', { rows: 1000, noise: 60 }, { rows: 3000, noise: 60 }]];
  for (const [name, fits, over] of cases) {
    for (const [shape, expected] of [[fits, true], [over, false]]) {
      const file = writeJSON(dir, `${name}-${expected}.json`, sized(shape)), graph = loaded(file);
      const editor = await share.encode(graph).then(() => true, (e) => { assert.match(e.message, /too large/); return false; });
      assert.equal(editor, expected, `the editor ${expected ? 'accepts' : 'refuses'} ${name}`);
      const r = cliShare([file]);
      assert.equal(r.status === 0, expected, `${name}: ${r.stderr}`);
      if (expected) assert.deepEqual(exportScenario(sanitize((await share.read(link(r))).graph)), graph, name);
      else {
        assert.equal(r.stdout, '');
        assert.equal(r.status, 2);
        assert.match(r.stderr, /^Error: .*too large for a link.*JSON/, name);
      }
    }
  }
});

test('a private edition links to its own address, or asks for --base when it has none', async () => {
  const base = 'https://tools.example/drylay/';
  const named = privateEdition({ args: ['--edition', 'acme', '--share-base', base] }), bare = privateEdition({ args: ['--edition', 'bare'] });
  try {
    const file = path.join(repo, 'scenarios', 'gateway.json');
    await share.read(link(cliShare([file], { cli: path.join(named.dir, 'cli.js') }), base));
    for (const lang of ['en', 'ru']) {
      const none = cliShare([file], { cli: path.join(bare.dir, 'cli.js'), lang });
      assert.deepEqual([none.status, none.stdout], [2, '']);
      assert.match(none.stderr, /bare/);
      assert.match(none.stderr, /--base/);
    }
    const own = 'http://localhost:8080/tools/drylay/';
    await share.read(link(cliShare([file, '--base', own], { cli: path.join(bare.dir, 'cli.js') }), own));
    assert.equal(link(cliShare([file, '--base', own], { cli: path.join(bare.dir, 'cli.js'), lang: 'ru' }), own, 'ru'), link(cliShare([file, '--base', own], { cli: path.join(bare.dir, 'cli.js') }), own),
      'a Russian link to another address asks for Russian and carries the same scenario');
    // The official command line takes another address too: a copy of the page served by a team.
    link(cliShare([file, '--base', own]), own);
  } finally { named.remove(); bare.remove(); }
});

test('--base takes an absolute http(s) address without credentials, query or fragment', () => {
  const file = path.join(repo, 'scenarios', 'gateway.json');
  for (const bad of ['tools.example/drylay/', 'file:///tmp/drylay.html', 'https://user:pw@tools.example/', 'https://tools.example/?x=1', 'https://tools.example/#s', 'ftp://tools.example/']) {
    const r = cliShare([file, '--base', bad]);
    assert.deepEqual([r.status, r.stdout], [2, ''], bad);
    assert.match(r.stderr, /^Error: --base needs an absolute http\(s\) address/, bad);
    // A Russian link adds its own ?lang=ru; an address with a query of its own is still refused.
    const ru = cliShare([file, '--base', bad], { lang: 'ru' });
    assert.deepEqual([ru.status, ru.stdout], [2, ''], `ru ${bad}`);
    assert.match(ru.stderr, /--base/, `ru ${bad}`);
  }
});

test('share -o writes the link to a new file and never over the scenario it reads', () => {
  const dir = temp(), file = path.join(dir, 'platform.json');
  fs.copyFileSync(path.join(repo, 'scenarios', 'gateway.json'), file);
  const before = fs.readFileSync(file);
  const r = cliShare([file, '-o', 'link.txt'], { cwd: dir });
  assert.deepEqual([r.status, r.stdout], [0, 'Wrote link.txt\n'], r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'link.txt'), 'utf8'), cliShare([file]).stdout);
  for (const out of [file, 'platform.json', './platform.json']) {
    const same = cliShare([file, '-o', out], { cwd: dir });
    assert.equal(same.status, 2, out);
    assert.match(same.stderr, /input/, out);
  }
  fs.symlinkSync(file, path.join(dir, 'alias.json'));
  assert.equal(cliShare([file, '-o', 'alias.json'], { cwd: dir }).status, 2, 'nor through a link to it');
  assert.ok(fs.readFileSync(file).equals(before), 'the scenario keeps its bytes');
});

test('share reports a missing file, a missing argument, a node type this build lacks and the agent format as errors', () => {
  const dir = temp();
  assert.match(cliShare([]).stderr, /^Error: .*share scenarios\/gateway\.json/);
  assert.match(cliShare(['nope.json']).stderr, /^Error: Could not read file nope\.json/);
  const g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8'));
  g.nodes.push({ id: 'p1', type: 'promptlimit', name: 'Limit', x: 0, y: 0, p: {} });
  const r = cliShare([writeJSON(dir, 'private.json', g)]);
  assert.deepEqual([r.status, r.stdout], [2, '']);
  assert.match(r.stderr, /promptlimit/, 'a link would drop the node, so share refuses');
  const agent = cliShare([path.join(repo, 'scenarios', 'gateway.json'), '--format', 'agent-v1']);
  assert.equal(agent.status, 2);
  assert.equal(JSON.parse(agent.stdout).error.code, 'unsupported_format');
});

// The chat warning judges the link as printed: a Russian link adds ?lang=ru, which can carry it past 8000 characters.
test('share warns about a long link by the length of the link it prints, ?lang=ru included', () => {
  const dir = temp(), g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'gateway.json'), 'utf8'));
  const CHAT = { en: 'If a chat cuts off this link, send the JSON file instead.', ru: require('../cli.ru.json')['If a chat cuts off this link, send the JSON file instead.'] };
  // Embedded rows of pseudo-random sizes lengthen the link by about ten characters each, the client's name by about one
  // per two characters up to its length limit: together they reach any English length.
  let x = 7; const next = () => (x = (x * 1103515245 + 12345) % 2147483648);
  const rows = Array.from({ length: 1000 }, (_, i) => ({ t: i / 4, prompt: 100 + next() % 5000, out: 10 + next() % 900 }));
  let pad = '', h = 'drylay';
  while (pad.length < 400) { h = require('node:crypto').createHash('sha256').update(h).digest('hex'); pad += h; }
  const at = (n, name) => { g.nodes[0].trace = rows.slice(0, n); g.nodes[0].name = 'Client ' + pad.slice(0, name); const file = writeJSON(dir, 'long.json', g); const r = cliShare([file]); return { file, r, length: r.stdout.trim().length }; };
  const target = (len) => len > 8000 - '?lang=ru'.length && len <= 8000;
  let lo = 0, hi = rows.length;   // the most rows whose English link stays under the window
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (at(mid, 0).length <= 8000 - '?lang=ru'.length) lo = mid; else hi = mid; }
  let found = null;
  for (let name = 0; name <= pad.length && !found; name++) { const p = at(lo, name); if (target(p.length)) found = p; else if (p.length > 8000) break; }
  assert.ok(found, 'a scenario whose English link has 7993 to 8000 characters');
  assert.equal(found.r.status, 0, found.r.stderr);
  assert.ok(!found.r.stderr.includes(CHAT.en), 'the English link is short enough');
  const ru = cliShare([found.file], { lang: 'ru' });
  assert.equal(ru.status, 0, ru.stderr);
  assert.ok(ru.stdout.trim().length > 8000, `Russian link of ${ru.stdout.trim().length} characters`);
  assert.ok(ru.stderr.includes(CHAT.ru), 'the Russian link is longer than 8000 characters, so it warns');
});

test('share --set and --set-b embed a backward-compatible A/B comparison without reading private trace files', async () => {
  const gw = path.join(repo, 'scenarios', 'gateway.json');
  const rSet = cliShare([gw, '--set', '@router.strategy=rr']);
  const openedSet = await share.read(link(rSet));
  assert.equal(openedSet.graph.nodes.find((n) => n.type === 'router').p.strategy, 'rr');

  const rAB = cliShare([gw, '--set-b', '@router.strategy=rr']);
  const fragAB = link(rAB);
  assert.ok(rAB.stdout.trim().length < 8000, `A/B share link stays well under 8000 chars (${rAB.stdout.trim().length})`);
  const openedAB = await share.read(fragAB);
  assert.deepEqual(openedAB.graph.ab.setB, ['@router.strategy=rr']);
  assert.ok(openedAB.graph.ab.summary && openedAB.graph.ab.summary.a && openedAB.graph.ab.summary.b, 'embeds 5-seed summary');
  assert.ok(openedAB.graph.ab.summary.a.ttft95 != null && openedAB.graph.ab.summary.b.ttft95 != null);

  const bad = cliShare([gw, '--set-b', '@llm.nope=1']);
  assert.equal(bad.status, 2, 'invalid --set-b exits with code 2');

  // Privacy: a scenario referencing an external trace file must never read it or embed a summary.
  const dir = temp(), g = JSON.parse(fs.readFileSync(path.join(repo, 'scenarios', 'replay.json'), 'utf8'));
  const file = writeJSON(dir, 'replay.json', g);
  const rPriv = cliShare([file, '--set-b', '@router.strategy=rr'], { cwd: dir });
  const openedPriv = await share.read(link(rPriv));
  assert.deepEqual(openedPriv.graph.ab.setB, ['@router.strategy=rr']);
  assert.equal(openedPriv.graph.ab.summary, undefined, 'no summary computed when trace files stay local');

  // Embedded trace with --set traffic=2 (without --set-b) preserves ab.setA so the browser applies traceRate.
  const emb = JSON.parse(fs.readFileSync(gw, 'utf8'));
  emb.nodes[0].trace = [{ t: 0, prompt: 100, out: 10 }, { t: 2, prompt: 100, out: 10 }];
  const embFile = writeJSON(dir, 'emb.json', emb);
  const rEmb = cliShare([embFile, '--set', 'traffic=2'], { cwd: dir });
  const openedEmb = await share.read(link(rEmb));
  assert.deepEqual(openedEmb.graph.ab.setA, ['traffic=2']);
});

test('share.encode and share.read round-trip browser A/B links (ab.graphB) and enforce combined limits', async () => {
  const T = require('../types.js');
  const gA = T.exportScenario(T.template('gateway', 'h'));
  const gB = T.exportScenario(T.template('gateway', 'h'));
  gB.nodes[0].name = 'Variant B client';
  const hash = await share.encode({ ...gA, ab: { graphB: gB, summary: { a: { ttft95: 0.3 }, b: { ttft95: 0.1 }, duration: 60, warmup: 0, seeds: 1 } } });
  const opened = await share.read(hash);
  assert.equal(opened.graph.ab.graphB.nodes[0].name, 'Variant B client');
  assert.equal(opened.graph.ab.summary.b.ttft95, 0.1);
  // Combined node limit across A + B (> 256) must be refused.
  const big = (n) => ({ dir: 'h', cfg: { thr: 75 }, nodes: Array.from({ length: n }, (_, i) => ({ id: 'n' + i, type: 'service', name: 'S' + i, x: 0, y: 0, p: {} })), edges: [] });
  await assert.rejects(() => share.encode({ ...big(150), ab: { graphB: big(150) } }), /too large/);
});
