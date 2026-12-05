'use strict';
// The READMEs and the case catalogs say what the code does: the output excerpts are lines the CLI prints today, every
// bundled case is listed with its simulator link, local links resolve, and the checkout commands run as written.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');
function cli(cwd, lang, args) {
  const r = spawnSync(process.execPath, [path.join(repo, 'cli.js'), ...args], { cwd, encoding: 'utf8', env: { ...process.env, DRYLAY_LANG: lang } });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}
// The fenced blocks of a Markdown file with their info string.
const blocks = (text) => [...text.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map((m) => ({ lang: m[1], body: m[2] }));
const cases = fs.readdirSync(path.join(repo, 'cases')).filter((d) => fs.existsSync(path.join(repo, 'cases', d, 'case.json'))).sort();
const SITE = 'https://drylay.tech/';

for (const [file, lang] of [['README.md', 'en'], ['README.ru.md', 'ru']]) {
  test(`${file} shows lines that case run timestamp-in-prompt prints today`, () => {
    const all = blocks(read(file)), at = all.findIndex((b) => b.lang === 'sh' && /case run timestamp-in-prompt/.test(b.body));
    assert.notEqual(at, -1, 'the quickstart command');
    const excerpt = all[at + 1];
    assert.equal(excerpt.lang, 'text', 'the output excerpt follows the command');
    const lines = excerpt.body.trimEnd().split('\n'), printed = cli(repo, lang, ['case', 'run', 'timestamp-in-prompt']).split('\n');
    assert.ok(lines.length >= 5 && lines.length <= 6, `${lines.length} lines`);
    for (const line of lines) assert.ok(printed.includes(line), `not printed: ${line}`);
  });
}

// npm still serves 0.1.0, which prints older numbers for this case (0.22 → 2.00 s). The quickstart runs the GitHub
// source the excerpt comes from and says why, between the command and the excerpt.
for (const [file, command] of [['README.md', 'npm exec --yes --package=github:sernote/drylay -- drylay case run timestamp-in-prompt'],
  ['README.ru.md', 'npm exec --yes --package=github:sernote/drylay -- drylay --lang ru case run timestamp-in-prompt']]) {
  test(`${file} runs the quickstart from the source its excerpt comes from`, () => {
    const text = read(file), fence = '```sh\n' + command + '\n```\n';
    assert.ok(text.includes(fence), 'the quickstart command');
    assert.doesNotMatch(text, /npx @ser_no\/drylay/, 'npm serves 0.1.0 with older numbers');
    const between = text.slice(text.indexOf(fence) + fence.length, text.indexOf('```text', text.indexOf(fence)));
    assert.match(between, /0\.1\.0/, 'names the version npm serves');
    assert.match(between, /0[.,]22 → 2[.,]00/, 'and the numbers it prints');
  });
}

for (const [file, query] of [['README.md', ''], ['README.ru.md', 'lang=ru&'], ['cases/README.md', ''], ['cases/README.ru.md', 'lang=ru&']]) {
  test(`${file} links every bundled case and its simulator demo`, () => {
    const text = read(file), prefix = file.startsWith('cases/') ? '' : 'cases/';
    assert.equal(cases.length, 8);
    for (const slug of cases) {
      assert.ok(text.includes(`](${prefix}${slug})`), `${slug}: case directory`);
      assert.ok(text.includes(`](${SITE}?${query}case=${slug})`), `${slug}: simulator link`);
    }
  });
}

// With the same seed, variants receive the same requests only while the traffic stays as it is. A case whose variants set
// different traffic compares two workloads, so the paragraph that counts the comparisons must name it instead of folding
// it into the cases that replay the same requests.
const traffic = (v) => ((v && v.set) || []).filter((s) => /^traffic=/.test(s)).join(',');
const trafficCases = cases.filter((c) => { const v = JSON.parse(read(`cases/${c}/case.json`)).variants; return v.b && traffic(v.a) !== traffic(v.b); });
for (const file of ['README.md', 'README.ru.md', 'cases/README.md', 'cases/README.ru.md']) {
  test(`${file} names the comparisons that change the traffic`, () => {
    assert.deepEqual(trafficCases, ['stream-speed-limit']);
    const prefix = file.startsWith('cases/') ? '' : 'cases/', intro = read(file).split('\n\n').find((p) => /Seven cases|Семь кейсов/.test(p));
    assert.ok(intro, 'the paragraph that counts the comparisons');
    for (const c of trafficCases) assert.ok(intro.includes(`](${prefix}${c})`), `${c} is named where the comparisons are counted`);
  });
}

// GitHub's anchor for a Markdown heading.
const slug = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const DOCS = ['README.md', 'README.ru.md', 'cases/README.md', 'cases/README.ru.md', 'docs/MODEL.md', 'docs/MODEL.ru.md', 'docs/ROADMAP.md', 'docs/ROADMAP.ru.md', 'docs/GLOSSARY.md', 'docs/GLOSSARY.ru.md', 'cases/timestamp-in-prompt/README.md'];
test('local links in the edited documents resolve, including heading anchors', () => {
  for (const file of DOCS) {
    for (const [, target] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/.test(target)) continue;
      const [rel, anchor] = target.split('#'), dest = rel ? path.join(repo, path.dirname(file), rel) : path.join(repo, file);
      assert.ok(fs.existsSync(dest), `${file}: ${target}`);
      if (anchor) {
        const headings = fs.readFileSync(dest, 'utf8').split('\n').filter((l) => /^#+ /.test(l)).map((l) => slug(l.replace(/^#+ /, '')));
        assert.ok(headings.includes(decodeURIComponent(anchor)), `${file}: #${anchor} in ${rel || file}`);
      }
    }
  }
});

test('the checkout commands in both READMEs run as written', (t) => {
  for (const [file, lang] of [['README.md', 'en'], ['README.ru.md', 'ru']]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-docs-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const commands = blocks(read(file)).filter((b) => b.lang === 'sh').flatMap((b) => b.body.trim().split('\n')).filter((l) => l.startsWith('node cli.js '));
    assert.equal(commands.length, 2, file);
    let last;
    for (const line of commands) {
      const args = line.slice('node cli.js '.length).match(/"[^"]*"|\S+/g).map((a) => a.replace(/^"|"$/g, ''));
      last = cli(dir, lang, args);
    }
    const answer = JSON.parse(last);
    assert.equal(answer.status, 'ok', file);
    assert.equal(answer.result.search.status, 'minimum', file);
  }
});

// The glossary describes what nodes/llm/serve.js does: maxBatchedTokens divides each step's time between prefill and
// decode while both are running (no cap when only prefill runs), and a request larger than the whole KV pool fails at
// once with kv_oom, while one that only lacks free room waits.
for (const [file, chunk, kv] of [
  ['docs/GLOSSARY.md', /^- \*\*Chunked prefill\.\*\*.*share of each step.*only prefill/m, /^- \*\*KV cache\.\*\*.*`kv_oom`.*free room waits/m],
  ['docs/GLOSSARY.ru.md', /^- \*\*Чанковый prefill.*долю каждого шага.*только prefill/m, /^- \*\*KV-память.*`kv_oom`.*свободного места.*ждёт/m],
]) {
  test(`${file} describes chunked prefill as a time share and kv_oom for a request larger than the pool`, () => {
    const text = read(file);
    assert.match(text, chunk);
    assert.doesNotMatch(text, /at most `maxBatchedTokens` tokens per step|не больше `maxBatchedTokens` токенов за шаг/, 'not a hard cap per step');
    assert.match(text, kv);
  });
}
