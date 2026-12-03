#!/usr/bin/env node
'use strict';
// Repeatable scale measurements of two revisions on the same machine, the same Node and the same generated inputs.
//
//   node test/scale.js --base HEAD^ --candidate HEAD [--out <new-directory>] [--only <axis-or-id>,...] [--browser]
//
// Each revision is taken with git archive into its own new temporary directory; nothing of the checkout is measured.
// The inputs are generated here from a fixed seed and written once, so both revisions read the very same bytes by the
// same relative paths. From a reference point (the gateway graph, one seed, a 120 s window, no warmup) one axis at a
// time moves: graph size (nodes and edges), size of a replayed trace file, number of seeds, number of sweep variants,
// window duration.
//
// Three observations are kept apart:
//   cold     one fresh CLI process per sample, wall time from spawn to exit and the peak RSS of that process;
//   warm     one process per revision that loads sim.js and types.js once and then simulates the same graph again
//            and again: the loading time and the simulation time of a warm process;
//   browser  (--browser) intervals between frames while the graph is edited during a live run, from the browser suite
//            "scale" of test/browser.mjs on the drylay.html of each archive.
// Every configuration runs one warmup and five measured samples per revision; the samples of the two revisions
// alternate. The SHA-256 of each sample's stdout must be the same for all six samples of a revision (the run is
// deterministic) and the same in both revisions (equal numbers, units included); a difference is drift and fails the
// command, unless the candidate approves exactly that difference (below). A time or RSS verdict is "slower"/"faster"
// only when the five candidate samples lie entirely above/below the five base samples; such a configuration is measured
// again as a second batch before the report calls it confirmed.
// Spread (max - min) / median above 20 % marks a measurement noisy. Times are of this machine only.
//
// Fixed output hashes in test/scale-baseline.json protect the results even when the selected revisions are identical.
// A deliberate change of the simulated numbers is approved in the test/scale-baseline.json of the candidate itself: each
// entry of `approved` names one result (a cold configuration id, warm:<workload> or browser:<graph>/<target>), the
// SHA-256 of its base and of its candidate output and the reason. Such a result is "approved" instead of "differs";
// any other difference, a later change of an approved result included, still fails. The report lists every unapproved
// difference in that form under `drift`.
//
// --out names a new directory, claimed when the command starts: a second run into the same directory fails before it
// writes anything. It receives inputs/ (the very input bytes the runs read), scale-report.json (every sample, input
// checksum and the recipe with resolved commits, no timestamps), scale-report.md and, written last, SHA256SUMS of every
// other file in the format of sha256sum -c. A directory without SHA256SUMS is incomplete; one the command created is
// removed again when it fails with an error.
// Exit 0: measured and no unapproved drift; 1: unapproved drift or a nondeterministic result; 2: usage error.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const SAMPLES = 5;
const NOISY = 0.2;
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// ── inputs ──────────────────────────────────────────────────────────────────────────────────────────────────────────
// A small seeded generator (mulberry32): the same seed gives the same inputs on every platform.
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LLM = { maxSeqs: 32, queueMax: 64, prefillTps: 12000, decodeTps: 60, batchPenalty: 2, cacheK: 400, warmup: 30, costHour: 5, billing: 'hour', sleepAfter: 0, batchCap: 50 };
const SOURCE = { rps: 8, prompt: 3000, sharedPct: 70, prefixes: 20, out: 300, profile: 'flat', nightPct: 15, klass: 'interactive', timeout: 60, deadline: 1800 };
// The gateway graph of scenarios/gateway.json with `models` LLM nodes behind its router. trace: the relative path of a
// trace file for the client, or none.
function graph(models, trace) {
  const nodes = [
    { id: 'n1', type: 'source', name: 'Client', x: 40, y: 200, p: { ...SOURCE }, ...(trace ? { trace } : {}) },
    { id: 'n2', type: 'gateway', name: 'Gateway', x: 280, y: 200, p: { ms: 5, limit: 0, retries: 1 } },
    { id: 'n3', type: 'router', name: 'Router', x: 520, y: 200, p: { strategy: 'affinity', easyPct: 70, escalatePct: 10, spill: true, burst: true, failover: true } },
  ];
  const edges = [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n3' }];
  for (let i = 0; i < models; i++) {
    const id = `m${i + 1}`;
    nodes.push({ id, type: 'llm', name: `LLM-${i + 1}`, x: 760 + 240 * Math.floor(i / 12), y: 30 + 140 * (i % 12), p: { ...LLM } });
    edges.push({ from: 'n3', to: id });
  }
  return { dir: 'h', basis: 'assumed', cfg: { thr: 75 }, nodes, edges };
}
// The smallest graph that still simulates a model: a client at its default 8 requests per second and one LLM with
// default parameters.
const minimal = () => ({
  dir: 'h', basis: 'assumed', cfg: { thr: 75 },
  nodes: [{ id: 'n1', type: 'source', name: 'Client', x: 40, y: 200, p: { rps: 8 } }, { id: 'm1', type: 'llm', name: 'LLM', x: 280, y: 200 }],
  edges: [{ from: 'n1', to: 'm1' }],
});
// The first `rows` requests of one seeded sequence at about 8 per second, in JSONL. The same seed gives every length the
// same requests, so a shorter trace is the first part of a longer one and only the file grows. One pair of lines in
// every 14 is swapped, always at the same places, so a reader must sort.
function trace(rows, seed) {
  const next = random(seed), lines = [];
  let t = 0;
  for (let i = 0; i < rows; i++) {
    t += -Math.log(1 - next()) / 8;
    const prefix = Math.floor(next() * 20), shared = 1500 + 100 * (prefix % 7);
    lines.push(JSON.stringify({ t: Math.round(t * 1000) / 1000, prefix: `sys${prefix}`, shared, session: `c${Math.floor(next() * 400)}`,
      prompt_tokens: shared + 50 + Math.floor(next() * 1500), completion_tokens: 20 + Math.floor(next() * 600) }));
  }
  for (let i = 0; i + 1 < lines.length; i += 14) [lines[i], lines[i + 1]] = [lines[i + 1], lines[i]];
  return lines.join('\n') + '\n';
}

const GRAPHS = { 'minimal.json': minimal, 'gateway.json': () => graph(3), 'fanout-24.json': () => graph(24), 'fanout-96.json': () => graph(96) };
const TRACES = [1000, 10000, 100000];
const json = (o) => Buffer.from(JSON.stringify(o, null, 1) + '\n');
// Every input file by its relative path, in a stable order: scenarios first, then traces with their scenarios.
function inputs({ seed = 1 } = {}) {
  const files = new Map();
  for (const [name, make] of Object.entries(GRAPHS)) files.set(name, json(make()));
  for (const rows of TRACES) {
    files.set(`traces/trace-${rows}.jsonl`, Buffer.from(trace(rows, seed)));
    files.set(`replay-${rows}.json`, json(graph(3, `traces/trace-${rows}.jsonl`)));
  }
  return files;
}
// Every file lands inside dir: a relative path that leaves it, or names dir itself, is refused before anything is written.
function writeInputs(dir, files) {
  const root = path.resolve(dir);
  for (const rel of files.keys()) {
    const at = path.resolve(root, rel);
    if (path.isAbsolute(rel) || !at.startsWith(root + path.sep)) throw new Error(`input ${JSON.stringify(rel)} is not a relative path inside its folder`);
  }
  for (const [rel, bytes] of files) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), bytes);
  }
}

// ── configurations ──────────────────────────────────────────────────────────────────────────────────────────────────
const runArgv = (file, { seeds = 1, duration = 120 } = {}) => ['run', file, '--seed', '1', '--seeds', String(seeds), '--duration', String(duration), '--warmup', '0', '--json'];
// Every measured configuration: {id, axis, pairedWith, argv, shape}. shape lists what the run is given. Each axis is a
// family with its own reference, pairedWith, from which only that axis moves: graph, seeds and duration move from the
// gateway run (`reference`); trace sizes move from the smallest trace on the same graph with the same traffic model;
// sweep variants move from a sweep of one variant. A difference in a row is read against its own reference only.
function plan({ seed = 1 } = {}) {
  const files = inputs({ seed });
  const counts = (name) => { const g = JSON.parse(files.get(name)); return { nodes: g.nodes.length, edges: g.edges.length }; };
  const shape = (o) => ({ command: 'run', traffic: 'rps 8', ...counts('gateway.json'), traceRows: 0, traceBytes: 0, seeds: 1, variants: 1, duration: 120, ...o });
  const configs = [{ id: 'reference', axis: 'reference', pairedWith: 'reference', argv: runArgv('gateway.json'), shape: shape({}) }];
  for (const name of ['minimal.json', 'fanout-24.json', 'fanout-96.json']) {
    const c = counts(name);
    configs.push({ id: `graph-${c.nodes}`, axis: 'graph', pairedWith: 'reference', argv: runArgv(name), shape: shape(c) });
  }
  const traceRef = `trace-${TRACES[0]}`;
  for (const rows of TRACES) {
    configs.push({ id: `trace-${rows}`, axis: 'trace', pairedWith: traceRef, argv: runArgv(`replay-${rows}.json`),
      shape: shape({ traffic: 'trace', ...counts(`replay-${rows}.json`), traceRows: rows, traceBytes: files.get(`traces/trace-${rows}.jsonl`).length }) });
  }
  for (const seeds of [4, 16]) configs.push({ id: `seeds-${seeds}`, axis: 'seeds', pairedWith: 'reference', argv: runArgv('gateway.json', { seeds }), shape: shape({ seeds }) });
  for (const variants of [1, 8, 32]) {
    const values = Array.from({ length: variants }, (_, i) => 32 + i).join(',');
    configs.push({ id: `variants-${variants}`, axis: 'variants', pairedWith: 'variants-1', shape: shape({ command: 'sweep', variants }),
      argv: ['sweep', 'gateway.json', '--vary', `@llm.maxSeqs=${values}`, '--seed', '1', '--seeds', '1', '--duration', '120', '--warmup', '0', '--json'] });
  }
  for (const duration of [600, 2400]) configs.push({ id: `duration-${duration}`, axis: 'duration', pairedWith: 'reference', argv: runArgv('gateway.json', { duration }), shape: shape({ duration }) });
  return configs;
}

// ── statistics and verdicts ─────────────────────────────────────────────────────────────────────────────────────────
function stats(samples) {
  if (samples.length !== SAMPLES) throw new Error(`a statistic needs exactly five measured samples, got ${samples.length}`);
  const s = [...samples].sort((a, b) => a - b), median = s[2];
  return { n: SAMPLES, median, min: s[0], max: s[4], spread: median ? (s[4] - s[0]) / median : 0 };
}
// slower/faster only when the two sets of samples do not overlap.
function range(base, cand) {
  const a = stats(base), b = stats(cand);
  return { ratio: a.median ? b.median / a.median : null, verdict: b.min > a.max ? 'slower' : b.max < a.min ? 'faster' : 'within-noise', noisy: a.spread > NOISY || b.spread > NOISY };
}
const stable = (side) => [side.warmup.sha256, ...side.sha256].every((h) => h === side.warmup.sha256);
// side = {warmup: {ms, rssKb, sha256}, ms: [5], rssKb: [5], sha256: [5]}
// A side is one revision's samples: {warmup: {ms, rssKb, sha256, exit, signal}, ms: [5], rssKb: [5], sha256: [5],
// exit: [5], signal: [5]}. A warm side has no rssKb, exit or signal and gets no RSS verdict. Before any number is compared:
// a sample that ended with a signal or a nonzero exit makes the outcome exit-<side>, one without a finite wall time or
// (where RSS is kept) a finite positive peak RSS makes it unmeasured-<side>; their times are not judged.
const failed = (side) => [side.warmup.exit, ...(side.exit || [])].some((x) => x !== undefined && x !== 0)
  || [side.warmup.signal, ...(side.signal || [])].some((x) => x != null);
const unmeasured = (side) => ![side.warmup.ms, ...side.ms].every(Number.isFinite)
  || (side.rssKb !== undefined && ![...(side.warmup.rssKb !== undefined ? [side.warmup.rssKb] : []), ...side.rssKb].every((x) => Number.isFinite(x) && x > 0));
function judge(base, cand) {
  const outcome = failed(base) ? 'exit-base' : failed(cand) ? 'exit-candidate' : unmeasured(base) ? 'unmeasured-base' : unmeasured(cand) ? 'unmeasured-candidate'
    : !stable(base) ? 'unstable-base' : !stable(cand) ? 'unstable-candidate' : base.sha256[0] === cand.sha256[0] ? 'same' : 'differs';
  if (outcome.startsWith('exit-') || outcome.startsWith('unmeasured-')) return { time: null, timeRatio: null, rss: null, rssRatio: null, noisy: null, outcome };
  const time = range(base.ms, cand.ms), rss = base.rssKb && cand.rssKb ? range(base.rssKb, cand.rssKb) : { verdict: null, ratio: null };
  return { time: time.verdict, timeRatio: time.ratio, rss: rss.verdict, rssRatio: rss.ratio, noisy: time.noisy, outcome };
}

// Read the portable result hashes and exact approvals from the measured candidate.
const BASELINE = 'test/scale-baseline.json';
function baselineOf(dir) {
  const file = path.join(dir, ...BASELINE.split('/'));
  const bytes = fs.readFileSync(file), b = JSON.parse(bytes);
  const text = (x) => typeof x === 'string' && x.length > 0;
  const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (b.v !== 2 || !b.expected || !Object.values(b.expected).every(digest) ||
      !Array.isArray(b.approved) || !b.approved.every((a) => text(a.id) && digest(a.base) && digest(a.candidate) && text(a.reason))) {
    throw new Error(`${BASELINE}: expected v2 result hashes and approvals with id, base, candidate and reason`);
  }
  return { file: BASELINE, sha256: sha256(bytes), expected: b.expected, approved: b.approved };
}
// A difference becomes "approved" only when an approval names this result and both exact output hashes; otherwise it
// stays "differs" and is returned as drift {id, base, candidate}, the entry that would approve it.
function approve(verdict, id, base, candidate, approved) {
  if (verdict.outcome !== 'differs') return null;
  const a = approved.find((x) => x.id === id && x.base === base && x.candidate === candidate);
  if (!a) return { id, base, candidate };
  verdict.outcome = 'approved';
  verdict.approval = a.reason;
  return null;
}
const passes = (outcome) => outcome === 'same' || outcome === 'approved';

// Local paths a text names: each needle found in it and the home directory, the most specific of nested ones only.
function leaks(text, needles) {
  const found = [...new Set([...needles, os.homedir()])].filter((n) => n && text.includes(n));
  return found.filter((n) => !found.some((m) => m !== n && m.length > n.length && m.startsWith(n)));
}

// Findings of the cold rows, family by family: drift, and each time or RSS effect the repeat confirmed, with the
// smallest input of the family that shows it.
function findingsOf(cold) {
  const findings = [];
  const families = [...new Set(cold.map((r) => r.pairedWith))];
  for (const fam of families) {
    const rows = cold.filter((r) => r.pairedWith === fam || r.id === fam);
    const drift = rows.filter((r) => r.verdict.outcome !== 'same');  // approved differences are named too
    if (drift.length) findings.push(`${drift.map((r) => `${r.id}: ${r.verdict.outcome}`).join(', ')} (family reference ${fam}); smallest: ${smallestOf(drift)}.`);
    for (const [key, dir, what] of [['time', 'slower', 'slower wall time'], ['time', 'faster', 'faster wall time'], ['rss', 'slower', 'higher peak RSS'], ['rss', 'faster', 'lower peak RSS']]) {
      const shown = rows.filter((r) => r.confirmed && r.confirmed[key] && r.verdict[key] === dir), k = `${key}Ratio`;
      if (shown.length) findings.push(`confirmed ${what} (candidate / base median, first batch and repeat): ${shown.map((r) => `${r.id} ${ratio(r.verdict[k])}, ${ratio(r.repeat.verdict[k])}`).join('; ')} (family reference ${fam}); smallest input with the effect: ${smallestOf(shown)}.`);
    }
  }
  return findings;
}

// ── processes ───────────────────────────────────────────────────────────────────────────────────────────────────────
// A preloaded file that writes its process's peak RSS in KiB to DRYLAY_SCALE_RSS.
// The same file is loaded into the processes of both revisions.
function probe(dir) {
  const file = path.join(dir, 'rss-probe.js');
  fs.writeFileSync(file, String.raw`'use strict';
const fs = require('node:fs');
process.on('exit', () => {
  if (!process.env.DRYLAY_SCALE_RSS) return;
  let peak = process.resourceUsage().maxRSS;
  // On Linux getrusage can include the forked address space before exec. VmHWM covers this executable.
  if (process.platform === 'linux') {
    try {
      const match = /^VmHWM:\s+(\d+) kB$/m.exec(fs.readFileSync('/proc/self/status', 'utf8'));
      if (match) peak = Number(match[1]);
    } catch { /* procfs can be unavailable */ }
  }
  fs.writeFileSync(process.env.DRYLAY_SCALE_RSS, String(peak));
});
`);
  return file;
}
// The environment of every measured process: no Drylay setting of the caller (DRYLAY_LANG would change the output).
const childEnv = (extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('DRYLAY_'))), ...extra });
// One fresh process: node --require <probe> ...argv in cwd → {ms, rssKb, exit, sha256 of stdout}.
function measure({ cwd, probe: file, argv }) {
  const out = path.join(path.dirname(file), `rss-${process.pid}-${crypto.randomUUID()}`);
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, ['--require', file, ...argv], { cwd, env: childEnv({ DRYLAY_SCALE_RSS: out }), maxBuffer: 256 << 20 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.error) throw r.error;
  let rssKb = null;
  try { rssKb = Number(fs.readFileSync(out, 'utf8')); fs.rmSync(out); } catch { /* ended before its exit handler: no RSS, judge() calls it unmeasured */ }
  return { ms, rssKb, exit: r.status, signal: r.signal || null, sha256: sha256(r.stdout), resultSha256: resultHash(r.stdout), ...(r.status ? { stderr: String(r.stderr).slice(0, 2000) } : {}) };
}
// The SHA-256 of a JSON answer without its top-level `scenario`, the name of the file it read; null for other output.
// Replays of traces of different lengths name different files but must give the same numbers in a common window.
function resultHash(stdout) {
  let o;
  try { o = JSON.parse(stdout); } catch { return null; }
  if (o && typeof o === 'object' && !Array.isArray(o)) delete o.scenario;
  return sha256(JSON.stringify(o));
}
// Whether, within each revision, every sample of every trace length gave the same result hash.
function sameAcrossTraces(rows) {
  const traces = rows.filter((r) => r.axis === 'trace');
  const same = (side) => new Set(traces.flatMap((r) => r[side].resultSha256)).size === 1;
  return { base: same('base'), candidate: same('candidate') };
}

// ── readable report ─────────────────────────────────────────────────────────────────────────────────────────────────
const f1 = (x) => (x == null ? '–' : x.toFixed(1));
const mib = (kb) => (kb == null ? '–' : (kb / 1024).toFixed(1));
const ratio = (x) => (x == null ? '' : `×${x.toFixed(3)}`);
const word = (x) => (x == null ? '–' : x);
const shapeText = (s) => Object.entries(s).filter(([k, v]) => v !== 0 && k !== 'command').map(([k, v]) => `${k} ${v}`).join(', ');
function sideText(side, key, fmt) {
  const st = stats(side[key]);
  return `${fmt(st.median)} (${fmt(st.min)}–${fmt(st.max)})`;
}
function markdown(report) {
  const { revisions: rv, environment: env } = report, lines = [];
  lines.push('# Drylay scale measurements', '');
  lines.push('Command:', '', '```', report.command, '```', '');
  if (report.recipe) {
    lines.push('Recipe with the resolved commits (test/scale.js SHA-256 ' + report.recipe.scaleJsSha256 + '):', '', '```', report.recipe.command, '```', '');
    if (report.inputs.dir) lines.push(`The input files below are kept in ${report.inputs.dir}/ beside this report; SHA256SUMS lists every file of the folder.`, '');
  }
  lines.push('| Revision | Ref | Commit | git archive SHA-256 |', '|---|---|---|---|');
  for (const k of ['base', 'candidate']) lines.push(`| ${k} | ${rv[k].ref} | ${rv[k].sha} | ${rv[k].archiveSha256} |`);
  lines.push('', `Environment: Node ${env.node}, ${env.platform} ${env.release} ${env.arch}, ${env.cpu} × ${env.cpus}, ${env.memoryGiB} GiB.`,
    'Times and memory are of this machine only: compare the two revisions within one report, not across machines.', '');
  lines.push('Inputs (generator seed ' + report.inputs.generatorSeed + '):', '', '| File | Bytes | SHA-256 |', '|---|---|---|');
  for (const [rel, f] of Object.entries(report.inputs.files)) lines.push(`| ${rel} | ${f.bytes} | ${f.sha256} |`);
  lines.push('', '## Cold CLI process', '',
    'Median of five fresh processes after one warmup (min–max). Wall time includes process start and JSON output.', '',
    'Each row is read against its family reference ("Paired with"): growth is the median time of the row divided by the',
    'median time of that reference in the same revision (base / candidate).', '',
    '| Configuration | Axis | Paired with | Growth (base / candidate) | Input | Command | Base, ms | Candidate, ms | Time | RSS base, MiB | RSS candidate, MiB | RSS | Result |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  const med = (side) => stats(side.ms).median;
  for (const c of report.cold) {
    const v = c.verdict, again = c.repeat ? `; repeated: ${c.repeat.verdict.time} ${ratio(c.repeat.verdict.timeRatio)}` : '';
    const ref = report.cold.find((r) => r.id === c.pairedWith);
    const growth = ref && ref !== c ? `${ratio(med(c.base) / med(ref.base))} / ${ratio(med(c.candidate) / med(ref.candidate))}` : '–';
    lines.push(`| ${c.id} | ${c.axis} | ${c.pairedWith} | ${growth} | ${shapeText(c.shape)} | \`${c.argv.join(' ')}\` | ${sideText(c.base, 'ms', f1)} | ${sideText(c.candidate, 'ms', f1)} | ${word(v.time)} ${ratio(v.timeRatio)}${v.noisy ? ', noisy' : ''}${again} | ${sideText(c.base, 'rssKb', mib)} | ${sideText(c.candidate, 'rssKb', mib)} | ${word(v.rss)} ${ratio(v.rssRatio)} | ${v.outcome} |`);
  }
  if (report.warm && report.warm.length) {
    lines.push('', '## Warm process', '',
      'One process per revision loads sim.js and types.js once, then simulates the same graph six times (one warmup, five measured).', '',
      '| Workload | Load, ms (base / candidate) | Modules loaded (base / candidate) | Base, ms | Candidate, ms | Time | Result |', '|---|---|---|---|---|---|---|');
    for (const w of report.warm) {
      lines.push(`| ${w.id}: \`${w.input}\`, ${w.duration} s | ${f1(w.base.loadMs)} / ${f1(w.candidate.loadMs)} | ${w.base.modules} / ${w.candidate.modules} | ${sideText(w.base, 'ms', f1)} | ${sideText(w.candidate, 'ms', f1)} | ${w.verdict.time} ${ratio(w.verdict.timeRatio)}${w.verdict.noisy ? ', noisy' : ''} | ${w.verdict.outcome} |`);
    }
  }
  if (report.browser) {
    lines.push('', '## Browser frames while editing a live run', '', report.browser.note, '',
      '| Graph | Base frame interval, ms: median / p95 | Candidate frame interval, ms: median / p95 | p95 | Result |', '|---|---|---|---|---|');
    for (const b of report.browser.rows) {
      lines.push(`| ${b.id} (${b.nodes} nodes, ${b.edges} edges) | ${sideText(b.base, 'medianMs', f1)} / ${sideText(b.base, 'p95Ms', f1)} | ${sideText(b.candidate, 'medianMs', f1)} / ${sideText(b.candidate, 'p95Ms', f1)} | ${b.verdict.time} ${ratio(b.verdict.timeRatio)}${b.verdict.noisy ? ', noisy' : ''} | ${b.verdict.outcome} |`);
    }
  }
  if (report.drift && report.drift.length) {
    lines.push('', '## Unapproved drift', '',
      `Results that differ from the base and are not approved in ${BASELINE} of the candidate. A deliberate model change`,
      `approves exactly these: add each entry with its reason to \`approved\` in ${BASELINE}, in the commit of the change.`, '',
      '```json', ...report.drift.map((d) => JSON.stringify({ ...d, reason: '<why the numbers change>' }) + ','), '```');
  }
  const approvals = [...report.cold, ...(report.warm || []).map((w) => ({ ...w, id: `warm:${w.id}` })), ...(report.browser ? report.browser.rows.map((b) => ({ ...b, id: `browser:${b.id}` })) : [])]
    .filter((r) => r.verdict.outcome === 'approved');
  if (approvals.length) {
    lines.push('', '## Approved differences', '', `Approved in ${BASELINE} of the candidate (SHA-256 ${report.baseline.sha256}):`, '');
    for (const r of approvals) lines.push(`- ${r.id}: ${r.verdict.approval}`);
  }
  if (report.findings && report.findings.length) {
    lines.push('', '## Findings', '');
    for (const x of report.findings) lines.push(`- ${x}`);
  }
  lines.push('');
  return lines.join('\n');
}

// ── the comparison ─────────────────────────────────────────────────────────────────────────────────────────────────
// What the warm process prints: loading time and module count once, then six simulations of one graph with seed 1.
const WARM = `'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const [dir, file, duration] = process.argv.slice(2);
const t0 = process.hrtime.bigint();
const { Sim, STEP } = require(path.join(dir, 'sim.js'));
const T = require(path.join(dir, 'types.js'));
const loadMs = Number(process.hrtime.bigint() - t0) / 1e6, modules = Object.keys(require.cache).length;
const graph = JSON.parse(fs.readFileSync(file, 'utf8'));
const KEYS = ['arr', 'okShare', 'ttft50', 'ttft95', 'e2e50', 'e2e95', 'tpot50', 'tpot95', 'perHour', 'perReq', 'perYear', 'perMTok', 'util', 'peak', 'need', 'nLlm', 'hit', 'tokPerSec'];
const once = () => {
  const G = T.sanitize(JSON.parse(JSON.stringify(graph))), t = process.hrtime.bigint(), sim = new Sim(G, 1);
  for (let i = 0, n = Math.round(Number(duration) / STEP); i < n; i++) sim.step(STEP);
  const r = sim.summary(G.cfg.thr, true), ms = Number(process.hrtime.bigint() - t) / 1e6;
  return { ms, sha256: crypto.createHash('sha256').update(JSON.stringify(KEYS.map((k) => (r[k] === undefined ? null : r[k])))).digest('hex') };
};
const warmup = once(), runs = [1, 2, 3, 4, 5].map(once);
process.stdout.write(JSON.stringify({ loadMs, modules, warmup, ms: runs.map((x) => x.ms), sha256: runs.map((x) => x.sha256) }));
`;
// The order in which a smaller input is smaller: fewer nodes first, then edges, trace rows, seeds, variants, window.
const SIZE = ['nodes', 'edges', 'traceRows', 'seeds', 'variants', 'duration'];
const smallestOf = (rows) => {
  const r = rows.reduce((a, b) => (SIZE.map((k) => a.shape[k] - b.shape[k]).find((d) => d !== 0) > 0 ? b : a));
  return `${r.id}, \`${r.argv.join(' ')}\``;
};
const WARM_LOADS = [{ id: 'minimal-600', input: 'minimal.json', duration: 600 }, { id: 'gateway-600', input: 'gateway.json', duration: 600 }];

function usage(message) {
  console.error(`scale: ${message}\nUsage: node test/scale.js --base <commit-ish> --candidate <commit-ish> [--out <new-directory>] [--only <axis-or-id>,...] [--browser]`);
  process.exit(2);
}
function options(argv) {
  const opt = { browser: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--browser') { opt.browser = true; continue; }
    if (!['--base', '--candidate', '--out', '--only'].includes(k)) usage(`unexpected argument ${k}`);
    const v = argv[++i];
    if (v == null || v.startsWith('--')) usage(`${k} needs a value`);
    opt[k.slice(2)] = v;
  }
  if (!opt.base || !opt.candidate) usage('--base and --candidate are required');
  if (opt.out && fs.existsSync(opt.out)) usage('--out must name a directory that does not exist yet');
  return opt;
}
// Creates dir, and only it, as a new directory: the creation itself fails when anything already has that name, so two
// runs cannot share one evidence folder. Missing parents are created.
function claim(dir) {
  fs.mkdirSync(path.dirname(path.resolve(dir)), { recursive: true });
  try { fs.mkdirSync(dir); }
  catch (e) { throw e.code === 'EEXIST' ? new Error(`${dir} already exists: --out must name a new directory`) : e; }
}
// The checksum list of every file under dir except SHA256SUMS itself, sorted, as sha256sum and shasum -a 256 print it.
function checksums(dir) {
  const walk = (rel) => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? walk(r) : [r];
  });
  return walk('').filter((rel) => rel !== 'SHA256SUMS').sort().map((rel) => `${sha256(fs.readFileSync(path.join(dir, rel)))}  ${rel}\n`).join('');
}
const progress = (text) => process.stderr.write(text + '\n');

// The tree of one commit from git archive in dir; returns the SHA-256 of the archive bytes.
function extract(sha, dir, root) {
  const tar = execFileSync('git', ['-C', repo, 'archive', '--format=tar', sha], { maxBuffer: 1 << 30 });
  const file = path.join(root, `${sha}.tar`);
  fs.writeFileSync(file, tar);
  fs.mkdirSync(dir);
  execFileSync('tar', ['-xf', file, '-C', dir]);
  fs.rmSync(file);
  return sha256(tar);
}

// One warmup per revision, then five samples per revision with alternating order: b c, c b, b c, ...
function batch(sample) {
  const sides = { base: { ms: [], rssKb: [], sha256: [], resultSha256: [], exit: [], signal: [] }, candidate: { ms: [], rssKb: [], sha256: [], resultSha256: [], exit: [], signal: [] } };
  const keep = (side, r) => { for (const k of ['ms', 'rssKb', 'sha256', 'resultSha256', 'exit', 'signal']) sides[side][k].push(r[k]); if (r.stderr) sides[side].stderr = r.stderr; };
  sides.base.warmup = sample('base');
  sides.candidate.warmup = sample('candidate');
  for (let i = 0; i < SAMPLES; i++) for (const side of i % 2 ? ['candidate', 'base'] : ['base', 'candidate']) keep(side, sample(side));
  return sides;
}

function compare(opt, rawArgv) {
  const resolve = (ref) => {
    try { return execFileSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' }).trim(); }
    catch { return usage(`${ref} is not a commit of this repository`); }
  };
  const revisions = { base: { ref: opt.base, sha: resolve(opt.base) }, candidate: { ref: opt.candidate, sha: resolve(opt.candidate) } };
  const wanted = opt.only ? new Set(opt.only.split(',')) : null;
  const all = plan();
  const picked = all.filter((c) => !wanted || wanted.has(c.id) || wanted.has(c.axis));
  if (!picked.length) usage(`--only ${opt.only} names no configuration; axes: graph, trace, seeds, variants, duration; ids: ${all.map((c) => c.id).join(', ')}`);
  // A row is read against its family reference, so the reference is always measured with it.
  const configs = all.filter((c) => picked.includes(c) || picked.some((p) => p.pairedWith === c.id));

  if (opt.out) {
    try { claim(opt.out); } catch (e) { return usage(e.message); }
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-scale-')));
  let done = false;
  try {
    const dirs = { base: path.join(root, 'base'), candidate: path.join(root, 'candidate') }, inputsDir = path.join(root, 'inputs');
    for (const side of ['base', 'candidate']) revisions[side].archiveSha256 = extract(revisions[side].sha, dirs[side], root);
    const baseline = baselineOf(dirs.candidate), drift = [];
    const pass = (verdict, id, base, candidate) => {
      const expected = baseline.expected[id];
      if (!expected) throw new Error(`${BASELINE}: missing output hash for ${id}`);
      if (verdict.outcome !== 'same' && verdict.outcome !== 'differs') return;
      // Both the selected comparison revision and the fixed reference must agree or have an exact approval.
      const changed = [...new Set([base, expected])].filter((hash) => hash !== candidate);
      if (!changed.length) return;
      const checks = changed.map((prior) => {
        const check = { outcome: 'differs' };
        const difference = approve(check, id, prior, candidate, baseline.approved);
        if (difference && !drift.some((d) => d.id === id && d.base === prior && d.candidate === candidate)) drift.push(difference);
        return check;
      });
      verdict.outcome = checks.every((c) => c.outcome === 'approved') ? 'approved' : 'differs';
      if (verdict.outcome === 'approved') verdict.approval = checks.map((c) => c.approval).join(', ');
    };
    const files = inputs();
    writeInputs(inputsDir, files);
    if (opt.out) writeInputs(path.join(opt.out, 'inputs'), files);
    const file = probe(root);
    const environment = {
      node: process.version, v8: process.versions.v8, platform: process.platform, release: os.release(), arch: process.arch,
      cpu: (os.cpus()[0] || {}).model || 'unknown', cpus: os.cpus().length, memoryGiB: Math.round(os.totalmem() / 2 ** 30),
      loadAverage1m: { start: Math.round(os.loadavg()[0] * 100) / 100 },
    };

    const cold = [], findings = [];
    const coldBatch = (c) => batch((side) => measure({ cwd: inputsDir, probe: file, argv: [path.join(dirs[side], 'cli.js'), ...c.argv] }));
    configs.forEach((c, i) => {
      progress(`cold ${i + 1}/${configs.length}: ${c.id}`);
      const sides = coldBatch(c);
      const verdict = judge(sides.base, sides.candidate);
      pass(verdict, c.id, sides.base.sha256[0], sides.candidate.sha256[0]);
      cold.push({ id: c.id, axis: c.axis, pairedWith: c.pairedWith, argv: c.argv, shape: c.shape, base: sides.base, candidate: sides.candidate, verdict });
    });
    // A difference in time or memory is measured once more before the report calls it confirmed.
    for (const row of cold) {
      if (![row.verdict.time, row.verdict.rss].some((v) => v === 'slower' || v === 'faster')) continue;
      progress(`cold again: ${row.id}`);
      const sides = coldBatch(configs.find((c) => c.id === row.id)), verdict = judge(sides.base, sides.candidate);
      pass(verdict, row.id, sides.base.sha256[0], sides.candidate.sha256[0]);
      row.repeat = { base: sides.base, candidate: sides.candidate, verdict };
      const holds = (k) => (row.verdict[k] === 'slower' || row.verdict[k] === 'faster') && verdict[k] === row.verdict[k];
      row.confirmed = { time: holds('time'), rss: holds('rss') };
    }

    const warmFile = path.join(root, 'warm.js');
    fs.writeFileSync(warmFile, WARM);
    const warm = WARM_LOADS.map((w, i) => {
      progress(`warm ${i + 1}/${WARM_LOADS.length}: ${w.id}`);
      const run = (side) => {
        const r = spawnSync(process.execPath, ['--require', file, warmFile, dirs[side], path.join(inputsDir, w.input), String(w.duration)], { cwd: inputsDir, env: childEnv({}), maxBuffer: 1 << 24 });
        if (r.status !== 0) throw new Error(`warm ${w.id} on ${side} exited with ${r.status}: ${String(r.stderr).slice(0, 2000)}`);
        return JSON.parse(r.stdout);
      };
      // Alternate which revision goes first from one workload to the next.
      const order = i % 2 ? ['candidate', 'base'] : ['base', 'candidate'], out = {};
      for (const side of order) out[side] = run(side);
      const verdict = judge(out.base, out.candidate);
      pass(verdict, `warm:${w.id}`, out.base.sha256[0], out.candidate.sha256[0]);
      return { ...w, order, base: out.base, candidate: out.candidate, verdict };
    });

    let browser = null;
    if (opt.browser) {
      const rows = {};
      for (const side of ['base', 'candidate']) {
        progress(`browser: ${side}`);
        const out = path.join(root, `browser-${side}.json`);
        execFileSync(process.execPath, ['build.js'], { cwd: dirs[side], stdio: ['ignore', 2, 2] });
        const r = spawnSync(process.execPath, [path.join(repo, 'test', 'browser.mjs'), '--suite', 'scale', '--artifact', path.join(dirs[side], 'drylay.html')],
          { cwd: repo, env: childEnv({ DRYLAY_SCALE_OUT: out }), stdio: ['ignore', 2, 2] });
        if (r.status !== 0) throw new Error(`the browser suite "scale" failed on the ${side} page (exit ${r.status})`);
        rows[side] = JSON.parse(fs.readFileSync(out, 'utf8')).rows;
      }
      browser = {
        note: 'Intervals between animation frames while the diagram is renamed and dragged during a live run, Chromium headless, one warmup window and five measured windows of one second per graph and page target. The result hash is of a separate seed-1, 120 s simulation of the unedited graph in the page.',
        rows: rows.candidate.map((c) => {
          const b = rows.base.find((x) => x.id === c.id && x.target === c.target), t = range(b.p95Ms, c.p95Ms);
          const verdict = { time: t.verdict, timeRatio: t.ratio, noisy: t.noisy || range(b.medianMs, c.medianMs).noisy, outcome: b.sha256 === c.sha256 ? 'same' : 'differs' };
          pass(verdict, `browser:${c.id}/${c.target}`, b.sha256, c.sha256);
          return { id: `${c.id}/${c.target}`, nodes: c.nodes, edges: c.edges, base: b, candidate: c, verdict };
        }),
      };
    }
    environment.loadAverage1m.end = Math.round(os.loadavg()[0] * 100) / 100;

    // Findings: drift and confirmed differences, each with the smallest input of its family that shows it.
    findings.push(...findingsOf(cold));
    let traceWindow = null;
    if (cold.some((r) => r.axis === 'trace')) {
      traceWindow = sameAcrossTraces(cold);
      for (const side of ['base', 'candidate']) {
        findings.push(traceWindow[side] ? `${side}: every trace length gives the numbers of the shortest one in the common window (result hash without the scenario file name).`
          : `${side}: trace lengths give different numbers in the common window.`);
      }
    }
    for (const w of warm) if (w.verdict.outcome !== 'same') findings.push(`warm ${w.id}: ${w.verdict.outcome}.`);
    if (browser) for (const b of browser.rows) if (b.verdict.outcome !== 'same') findings.push(`browser ${b.id}: ${b.verdict.outcome}.`);

    const command = ['node', 'test/scale.js', ...rawArgv.map((a, i) => (rawArgv[i - 1] === '--out' ? '<new-directory>' : a))].join(' ');
    const resolved = rawArgv.map((a, i) => (rawArgv[i - 1] === '--base' ? revisions.base.sha : rawArgv[i - 1] === '--candidate' ? revisions.candidate.sha : a));
    const recipe = { command: ['node', 'test/scale.js', ...resolved.map((a, i) => (resolved[i - 1] === '--out' ? '<new-directory>' : a))].join(' '), scaleJsSha256: sha256(fs.readFileSync(__filename)) };
    const report = {
      v: 1, command, recipe, revisions, environment,
      protocol: { warmups: 1, samples: SAMPLES, order: 'base and candidate alternate sample by sample', noisyAbove: NOISY, verdict: 'slower/faster only when the five samples of the two revisions do not overlap; repeated once before it is called confirmed' },
      inputs: { generatorSeed: 1, ...(opt.out ? { dir: 'inputs' } : {}), files: Object.fromEntries([...files].map(([rel, bytes]) => [rel, { bytes: bytes.length, sha256: sha256(bytes) }])) },
      baseline: { file: baseline.file, sha256: baseline.sha256 }, drift,
      cold, traceWindow, warm, browser, findings,
    };
    const text = JSON.stringify(report, null, 1) + '\n', md = markdown(report);
    const leaked = leaks(text + md, [root, os.tmpdir(), fs.realpathSync(os.tmpdir()), repo, fs.realpathSync(repo)]);
    if (leaked.length) throw new Error(`the report would name local paths: ${leaked.length}`);
    if (opt.out) {
      fs.writeFileSync(path.join(opt.out, 'scale-report.json'), text);
      fs.writeFileSync(path.join(opt.out, 'scale-report.md'), md);
      fs.writeFileSync(path.join(opt.out, 'SHA256SUMS'), checksums(opt.out));
    }
    done = true;
    process.stdout.write(md);
    const broken = (traceWindow && !(traceWindow.base && traceWindow.candidate)) || cold.some((r) => !passes(r.verdict.outcome) || (r.repeat && !passes(r.repeat.verdict.outcome))) || warm.some((w) => !passes(w.verdict.outcome)) || (browser && browser.rows.some((b) => !passes(b.verdict.outcome)));
    return broken ? 1 : 0;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (opt.out && !done) fs.rmSync(opt.out, { recursive: true, force: true });
  }
}

module.exports = { SAMPLES, NOISY, random, graph, minimal, trace, inputs, writeInputs, claim, checksums, plan, stats, range, judge, approve, baselineOf, leaks, probe, measure, resultHash, sameAcrossTraces, findings: findingsOf, markdown };

if (require.main === module) process.exitCode = compare(options(process.argv.slice(2)), process.argv.slice(2));
