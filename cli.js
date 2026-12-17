#!/usr/bin/env node
/* drylay CLI — тот же движок, что в браузере, но без окна: для агентов и скриптов. Зависимостей нет. */
'use strict';
// The executable selects its locale before loading localized node and metric tables.
const LANGUAGE = '--lang';
const hasLanguageOption = require.main === module && process.argv[2] === LANGUAGE;
if (hasLanguageOption) {
  const lang = process.argv[3];
  if (!['en', 'ru'].includes(lang)) {
    const text = process.env.DRYLAY_LANG === 'ru' ? `Для ${LANGUAGE} укажите en или ru.` : `Expected en or ru after ${LANGUAGE}.`;
    console.error(text);
    const agentFormat = require('./cli/agent-format.js'), rest = process.argv.slice(4);
    if (agentFormat.requested(rest)) require('fs').writeSync(1, JSON.stringify(agentFormat.formatError(rest[0] === undefined || rest[0].startsWith('-') ? null : rest[0], { code: 'invalid_language', field: LANGUAGE }, text), null, rest[0] === 'review' ? 0 : 1) + '\n');
    process.exit(2);
  }
  process.env.DRYLAY_LANG = lang;
}
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Sim, kindOf } = require('./sim.js');
const T = require('./types.js');
const R = require('./replicas.js');
const { METRICS, getMetric, toDisplay } = require('./metrics/catalog.js');
const V = require('./experiments/variants.js');
const { SOURCE_KEYS, parseDuration, plan, runSeeds, resolveSlo, metricValue, violations, aggregate } = require('./experiments/run.js');
const X = { compare: require('./experiments/compare.js'), sweep: require('./experiments/sweep.js'), capacity: require('./experiments/capacity.js') };
const { linfit, fitNode, calibrationProof } = require('./evidence/calibration.js');
const { isGuideReport } = require('./evidence/guidellm.js');
const { isPrometheus } = require('./evidence/vllm.js');
const { basisOf, fromUser, backtestGraph, proposeMark } = require('./evidence/backtest.js');
const { GOLD, CLAIM_AGGREGATION, evaluateCase } = require('./experiments/cases.js');

const locale = require('./i18n.js');
const { msg, Fail, die } = require('./cli/message.js');
const { loadScenario, loadMeasured, checkScenario, readJSON, track } = require('./cli/load-scenario.js');
const { caseDirectory, caseDirectories, loadCase: readCase, bundledCases, bundledNames } = require('./cli/case-files.js');
const { replaceDocument, publishReport, createDirectory, createDocument } = require('./cli/file-actions.js');
const { OPERATIONS, GLOBAL } = require('./cli/operations.js');
const { describe, near } = require('./cli/schema.js');
const agentFormat = require('./cli/agent-format.js');
const { makeRecipe } = require('./cli/recipe.js');
const { renderHelp, renderReviewHelp } = require('./cli/help.js');
const { fixed, pair, change, short } = require('./cli/format.js');
const { documentName } = require('./cli/program.js');
const shareLink = require('./cli/share.js');
function currentEdition() {
  if (fs.existsSync(path.join(__dirname, 'build.js'))) return require('./build.js').sourceEdition(__dirname);
  return require('./edition.js');
}
const VERSION = require('./package.json').version;
let exitCode = 0;                             // 1 — кейс не держится: для CI

/* ---------- аргументы ---------- */
// Команды, их флаги, форматы и запись — в cli/operations.js: по той же таблице проверяются аргументы, строится справка
// и отвечает schema --json
const ALL = [...OPERATIONS.flatMap((o) => o.flags), ...GLOBAL];
const BOOL = new Set(ALL.filter((f) => f.kind === 'bool').map((f) => f.key));
const MULTI = new Set(ALL.filter((f) => f.kind === 'multi').map((f) => f.key));
const FLAGS = Object.fromEntries(OPERATIONS.map((o) => [o.name, o.flags.map((f) => f.key)]));   // команда → её флаги; -o и -h есть у всех
const KNOWN = new Set(Object.values(FLAGS).flat());
const ANY = GLOBAL.map((f) => f.key);         // -o/--out и -h/--help есть у всех команд
const ALIAS = new Map(GLOBAL.map((f) => [f.alias, f.key]));
const OUT = GLOBAL.find((f) => f.key === 'out'), HELP_FLAG = GLOBAL.find((f) => f.key === 'help');
const flagList = (ks) => ks.map((k) => '--' + k).concat(OUT.alias).join(', ');
const isFlag = (a) => /^-(?![\d.])/.test(a);   // «-1» и «-.5» — значения, а не флаги
// extra — ключи флагов, которые команда принимает только с --format agent-v1 (cli/operations.js, agent.flags)
function parseArgs(argv, cmd, extra = []) {
  const pos = [], opt = {}, seen = [], where = [];   // where — индексы позиционных аргументов в argv
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!isFlag(a)) { pos.push(a); where.push(i); continue; }
    const k = ALIAS.has(a) ? ALIAS.get(a) : a.slice(2);
    if (!(ALIAS.has(a) || (a.startsWith('--') && (KNOWN.has(k) || ANY.includes(k) || extra.includes(k))))) die(msg("Unknown flag {0}.", a) + (FLAGS[cmd] ? msg(" Flags for {0}: {1}.", cmd, flagList(FLAGS[cmd])) : msg(" See node cli.js help for all flags.")), { code: 'unknown_flag', field: a });
    if (cmd === 'review' && seen.includes(k) && !MULTI.has(k)) die(msg("Use --{0} only once.", k), { code: 'duplicate_flag', field: '--' + k });
    seen.push(k);
    if (BOOL.has(k)) { opt[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined) die(msg("Missing value for {0}", a), { code: 'missing_value', field: a });
    if (isFlag(v)) die(msg("Missing value for {0} before the next flag {1}", a, v), { code: 'missing_value', field: a });
    if (MULTI.has(k)) (opt[k] = opt[k] || []).push(v); else opt[k] = v;
  }
  return { pos, opt, seen, where };
}
function checkFlags(name, seen, extra = []) { // флаг, которого у команды нет, — ошибка, а не молча проигнорированная правка
  const own = FLAGS[name]; if (!own) return;   // неизвестную подкоманду case разбирает cmdCase
  for (const k of seen) {
    if (own.includes(k) || ANY.includes(k) || extra.includes(k)) continue;
    die(msg("Flag --{0} does not apply to {1}. Supported commands: {2}", k, name, Object.keys(FLAGS).filter((c) => FLAGS[c].includes(k)).join(', ')), { code: 'flag_not_applicable', field: '--' + k });
  }
}
const invalidDuration = (s) => msg("Invalid duration \"{0}\". Examples: 600, 10m, 1h, 1d (one compressed day is 48 minutes of simulation time)", s);
function dur(s, field = '--duration') {
  const v = parseDuration(s); if (v === undefined) die(invalidDuration(s), { code: 'invalid_duration', field });
  return v;
}
const int = (s, name, def) => { if (s == null) return def; const v = parseInt(s, 10); if (!(v >= 0)) die(msg("--{0} must be a nonnegative number", name), { code: 'invalid_number', field: '--' + name }); return v; };

/* ---------- сценарий ---------- */
const dumpScenario = (g) => JSON.stringify(T.exportScenario(g), null, 1);

/* ---------- выбор узлов и правки ---------- */
// Выбор узлов и правки живут в experiments/variants.js. Ошибку правки он отдаёт кодом, текст на языке вывода — здесь.
const find = V.selectNodes;
const { serialCallers } = require('./experiments/review-replicas.js');
const quote = (text) => locale.t(`"${text}"`, `«${text}»`);
const names = (g) => g.nodes.map((n) => quote(n.name)).join(', ');
const nameList = (list) => list.map(quote).join(', ');
const INPUT = {
  pool_not_found: (d) => msg("pool: node \"{0}\" was not found. Available: {1}", d.selector, nameList(d.available)),
  pool_size: () => msg("Pool size must be a whole number of at least 1"),
  pool_too_large: (d) => msg("pool: resizing \"{0}\" to {1} would create {2} nodes and {3} edges (limit: {4} nodes, {5} edges)", d.selector, d.size, d.nodes, d.edges, d.maxNodes, d.maxEdges),
  override_syntax: (d) => msg("Invalid override \"{0}\". Use \"node.parameter=value\"", d.spec),
  traffic_factor: () => msg("traffic must be a multiplier greater than zero"),
  expected_number: (d) => msg("{0}: expected a number", d.target),
  override_range: (d) => msg("Set {0} between {1} and {2}.", d.target, d.min, d.max),
  override_target: (d) => msg("Invalid override \"{0}\". Use \"node.parameter=value\", \"traffic=1.5\", \"pool:@llm=6\" or \"cfg.thr=80\"", d.spec),
  node_not_found: (d) => msg("Node \"{0}\" was not found. Available: {1}. You can also select by type, e.g. @llm, @source or @router", d.selector, nameList(d.available)),
  ambiguous_node: (d) => msg("{0}: {1} nodes are named \"{2}\". Use one of their IDs: {3}", d.target, d.ids.length, d.name, d.ids.join(', ')),
  unknown_parameter: (d) => (d.type === 'cfg' ? msg("The only supported cfg override is cfg.thr.") : msg("Node \"{0}\" ({1}) has no parameter {2}. Available: {3}", d.node, d.type, d.key, d.available.join(', '))),
  expected_boolean: (d) => msg("{0}: expected true or false", d.target),
  allowed_values: (d) => msg("{0}: allowed values are {1}", d.target, d.allowed.join(' | ')),
  too_many_runs: (d) => msg("Too many runs: {0} combinations × {1} seeds. Reduce the combinations or --seeds", d.combinations, d.seeds),
  decode_points: () => msg("decode requires {concurrency, tpot_ms} or {concurrency, tok_per_sec} measurements"),
  decode_intercept: () => msg("decode fit produced a nonpositive time per token for a single request. Check the measurements"),
  prefill_points: () => msg("prefill needs at least two {uncached_tokens, ttft_ms} measurements at different prompt lengths"),
  prefill_slope: () => msg("prefill: TTFT does not increase with prompt length. Check that uncached_tokens only counts tokens that missed cache"),
  guidellm_points: () => msg("GuideLLM calibration needs successful streaming inter-token latency at multiple measured concurrency levels or in a serial run, or serial TTFT rows with known cache misses at different prompt lengths."),
  guidellm_version: (d) => msg("Unsupported GuideLLM report schema version {0}. Supported versions are 1 and 2.", d.version),
  guidellm_range: (d) => msg("The GuideLLM fit gives {0} = {1}, outside the simulator's supported range.", d.key, d.value),
  invalid_duration: (d) => invalidDuration(d.value),
  replica_duration: (d) => msg("Measurement duration {0} ({1} s) differs from the combined replica windows: {2} × {3} = {4} s", d.source === 'observations' ? msg("in the observations") : msg("in --duration"), d.duration, d.windows, d.interval, d.total),
  vllm_samples: (d) => msg("Expected at least two raw counter samples for {0}.", d.series),
  vllm_counter: (d) => msg("Invalid counter sample in {0}.", d.series),
  vllm_timestamps: (d) => msg("Expected strictly increasing Unix timestamps in {0}.", d.series),
  vllm_reset: (d) => msg("Counter reset in {0}. Select a window within one process lifetime.", d.series),
  vllm_alignment: (d) => msg("The timestamps of {0} differ from the other selected series.", d.series),
  vllm_bound: (d) => msg("Invalid histogram bucket boundary in {0}.", d.series),
  vllm_buckets: (d) => msg("Histogram {0} needs a finite bucket and a +Inf bucket.", d.series),
  vllm_cumulative: (d) => msg("Histogram counts in {0} must be cumulative across bucket boundaries.", d.series),
  vllm_unbounded: (d) => msg("The percentile falls in the unbounded bucket of {0}. Export larger finite buckets.", d.series),
  vllm_response: () => msg("Expected a successful Prometheus query response."),
  vllm_matrix: () => msg("Expected a Prometheus matrix of raw vLLM series."),
  vllm_warnings: () => msg("Prometheus returned query warnings. Resolve them before importing the window."),
  vllm_population: () => msg("Select one vLLM target, model and engine with matching labels."),
  vllm_duplicate: (d) => msg("Duplicate series for {0}.", d.series),
  vllm_empty: () => msg("No supported vLLM measurements in this window."),
  vllm_duration: (d) => msg("The requested duration must match the vLLM window of {0} seconds.", d.series),
  vllm_cache: () => msg("Cache measurements need both prefix cache counters, with hits at most equal to queries."),
  unknown_source: (d) => (d.available.length ? msg("Unknown source \"{0}\" in --slo. Available sources: {1}", d.source, nameList(d.available)) : msg("Unknown source \"{0}\" in --slo: the scenario has no sources.", d.source)),
  ambiguous_source: (d) => msg("More than one source is named \"{0}\"; use its node ID in --slo instead ({1}).", d.source, d.ids.join(', ')),
  no_known_metrics: () => msg("The observations contain no known metrics. Supported: {0}", KEYS.join(', ')),
};
// Ошибка входа из операции становится ошибкой CLI с прежним текстом; ошибки окон реплик уже написаны на языке вывода.
// field — флаг или часть входа, к которой относится ошибка в ответе agent-v1; функция вычисляет его только при ошибке
const inputText = (e) => (e instanceof R.ReplicaInputError ? e.message : e instanceof V.InputError && INPUT[e.code] ? INPUT[e.code](e.details) : null);
function local(f, field = null) {
  try { return f(); } catch (e) {
    const text = inputText(e); if (text == null) throw e;
    die(text, { code: e instanceof V.InputError ? e.code : 'invalid_observations', field: typeof field === 'function' ? field() : field });
  }
}
const overrideWarningText = (w) => (w.key === 'rps'
  ? msg("Override \"{0}\" has no effect on \"{1}\" because it replays a traffic trace. Use \"traffic=2\" to scale replay speed.", w.spec, w.node)
  : msg("Override \"{0}\" has no effect on \"{1}\" because it replays a traffic trace.", w.spec, w.node));
const applySet = (g, spec) => local(() => V.applySet(g, spec), '--set');
const withSets = (g, sets, field = '--set', options = {}) => {
  const raw = options.warnings ? [] : null;
  const out = local(() => V.withSets(g, sets, raw ? { ...options, warnings: raw } : options), field);
  if (raw && raw.length) {
    const prefix = options.prefix || '';
    options.warnings.push(...unique(raw.map((w) => prefix + overrideWarningText(w))));
  }
  return out;
};
const isPlainObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const sentence = (text) => text + (/[.!?…]$/.test(text) ? '' : '.');
const basisLine = (g) => { const b = basisOf(g); return msg("Evidence: {0}. {1}.", T.BASIS[b], T.BASIS_HINT[b]) + (g.lowered && g.basis !== 'assumed' ? msg(" The file specified \"{0}\", but this run modified the scenario.", T.BASIS[g.basis]) : '') + (g.basisNote && !g.lowered ? ' ' + sentence(g.basisNote) : ''); };
const today = () => new Date().toISOString().slice(0, 10);
// --event targets on the graphs a command evaluates, added one graph at a time so no command holds them all. A node
// that none of them has stops the command; a node that only some of them have, and an event that changes nothing on its
// node, are warnings, each given once. partial(e, lacking) words the first case, lacking being the indices of the graphs
// without the node; noops: false leaves out the second. missing(e, list) words the error, list being the node names of
// available or else of every added graph. → { add(g), warnings() }
const notFound = (e, list) => msg("Event at {0} s: node \"{1}\" was not found. Available: {2}", e.t, e.node, list);
function eventCheck(events, { partial = null, noops = true, available = null, missing = notFound } = {}) {
  const lacking = (events || []).map(() => []), issues = (events || []).map(() => []), seen = new Set(), all = [];
  let count = 0;
  return {
    add(g) {
      const i = count++;
      for (const n of g.nodes) if (!seen.has(n.name)) { seen.add(n.name); all.push(n.name); }
      (events || []).forEach((e, j) => { const x = T.eventIssue(g, e); if (x && x.code === 'missing_node') lacking[j].push(i); else if (x) issues[j].push(x.message + '.'); });
    },
    warnings() {
      const out = [], add = (x) => { if (x != null && !out.includes(x)) out.push(x); };
      (events || []).forEach((e, j) => {
        if (count && lacking[j].length === count) die(missing(e, available ? names(available) : nameList(all)), { code: 'invalid_event', field: '--event' });
        if (lacking[j].length && partial) add(partial(e, lacking[j]));
        if (noops) issues[j].forEach(add);
      });
      return out;
    },
  };
}
function inspectEvents(graphs, events, options) {
  const check = eventCheck(events, options); for (const g of graphs) check.add(g);
  return check.warnings();
}
const sized = (base, sel, n) => local(() => { const g = V.cloneGraph(base); V.setPool(g, sel, n); return g; });
// capacity: a pool search builds sizes of the pool sel. A node that exists at one size exists at every larger one, so
// before the search the smallest and the largest feasible size of its range show whether a target is missing from all
// of them, and whether an event changes nothing; the error lists the nodes of the pool at its current size within the range.
function capacityEvents(base, events, pool) {
  if (!events || !events.length) return [];
  if (!pool) return inspectEvents([base], events);
  const hi = Math.min(pool.hi, Math.max(pool.lo, V.maxPoolSize(base, pool.sel)));
  const at = Math.min(hi, Math.max(pool.lo, find(base, pool.sel).length));
  return inspectEvents([sized(base, pool.sel, pool.lo), sized(base, pool.sel, hi)], events, { available: sized(base, pool.sel, at) });
}
const sizeSpans = (sizes) => sizes.reduce((out, n) => { const last = out[out.length - 1]; if (last && last[1] === n - 1) last[1] = n; else out.push([n, n]); return out; }, [])
  .map(([a, b]) => (a === b ? String(a) : `${a}–${b}`)).join(', ');
// After a pool search: the pool sizes it ran. A target that none of them has was never applied, which stops the command;
// one that only the larger ones have is a warning naming the sizes that ran without it.
function testedEvents(base, events, sel, tested) {
  const sizes = [...new Set(tested)].sort((a, b) => a - b);
  if (!events || !events.length || !sizes.length) return [];
  const check = eventCheck(events, { noops: false,
    partial: (e, lacking) => msg("Event at {0} s: node \"{1}\" is missing from the checked pool sizes {2}. They ran without this event.", e.t, e.node, sizeSpans(lacking.map((i) => sizes[i]))),
    missing: (e, list) => msg("Event at {0} s: node \"{1}\" is missing from every pool size the search ran ({2}), so no run applied the event. Available in those pools: {3}", e.t, e.node, sizeSpans(sizes), list) });
  for (const n of sizes) check.add(sized(base, sel, n));
  return check.warnings();
}
const quoted = (warn) => warn.map((w) => '> ' + w);
const unique = (...lists) => [...new Set(lists.flat())];
function serialWarning(g, side = '') {
  const callers = serialCallers(g);
  if (!callers.length) return [];
  const message = side + msg("Multiple LLMs are called in sequence. To split traffic, use a router.");
  return [{ callers, message }];
}
// capacity --find nodes grows a pool with copies of its first node and shrinks it to its first nodes in scenario order.
// Nodes of the pool that differ from the first in type or parameters, names and positions aside → a warning, or none
const canonical = (p) => JSON.stringify(Object.keys(p).sort().map((k) => [k, p[k]]));
function mixedPool(g, sel) {
  const [first, ...rest] = find(g, sel), differ = rest.filter((n) => n.type !== first.type || canonical(n.p) !== canonical(first.p));
  const warn = [];
  if (first && serialCallers(g, first).length)
    warn.push(msg("Growing pool {0} copies connections. The caller will invoke LLMs in sequence. Use a router to split traffic.", sel));
  if (differ.length) warn.push(msg("Pool {0} mixes nodes with different types or parameters. Differing from {2}: {1}. Growing the pool adds copies of {2}; shrinking it keeps the first nodes in scenario order.", sel, nameList(differ.map((n) => n.name)), quote(first.name)));
  return warn;
}
function parseEvents(list, { strict = false } = {}) {                  // --event "120:kill:LLM-2" или "60:spike:Клиент:30"
  return (list || []).map((s) => {
    const bad = { code: 'invalid_event', field: '--event' };
    const p = s.split(':');
    if (p.length < 3 || (strict && (p.length > 4 || (p.length === 4 && (p[1] !== 'spike' || !/^\d+(\.\d+)?$/.test(p[3])))))) die(msg("Invalid event \"{0}\". Use \"second:action:node[:seconds]\". Actions: {1}", s, Object.keys(T.EVENTS).join(', ')), bad);
    if (!T.EVENTS[p[1]]) die(msg("Unknown action \"{0}\". Available: {1}", p[1], Object.keys(T.EVENTS).join(', ')), bad);
    // Digits alone can still overflow to Infinity, which no run reaches
    if (!/^\d+(\.\d+)?$/.test(p[0].trim()) || !Number.isFinite(+p[0])) die(msg("Event \"{0}\": time \"{1}\" must be a number of seconds", s, p[0]), bad);
    if (p[3] && !(+p[3] > 0 && Number.isFinite(+p[3]))) die(msg("Event \"{0}\": duration \"{1}\" must be a positive number of seconds", s, p[3]), bad);
    return { t: +p[0], do: p[1], node: p[2], ...(p[3] ? { sec: +p[3] } : {}) };
  });
}

/* ---------- прогон ---------- */
// Окно, прогрев, seed и свёртка по seed — в experiments/run.js.
// Подпись и число знаков для показа в CLI. Порядок, единицы, множитель показа и направление — в metrics/catalog.js
const M = {                                   // ключ → [подпись, знаков]
  arr: [msg("Requests"), 0], okShare: [msg("Successful, %"), 2],
  ttft50: [msg("TTFT p50, s"), 3], ttft95: [msg("TTFT p95, s"), 3], e2e50: [msg("End-to-end p50, s"), 2], e2e95: [msg("End-to-end p95, s"), 2],
  tpot50: [msg("TPOT p50, ms per token"), 2], tpot95: [msg("TPOT p95, ms per token"), 2],
  perHour: [msg("$ per hour"), 2], perReq: [msg("$ per successful request"), 6], perYear: [msg("$ per year"), 0], perMTok: [msg("$ per million output tokens"), 3],
  util: [msg("Paid-hour utilization, %"), 1], peak: [msg("Peak one-minute pool load, %"), 1], need: [msg("Nodes needed at target utilization"), 0], nLlm: [msg("LLM nodes"), 0],
  hit: [msg("Prompt served from cache, %"), 1], tokPerSec: [msg("Output tokens per second"), 0],
  bOk: [msg("Batch requests completed"), 0], bFail: [msg("Batch requests missed deadline"), 0],
};
const KEYS = METRICS.map((m) => m.key);
// Порог или факт для доли можно написать в процентах (99.5) или долей (0.995): больше 1 — значит проценты (evidence/backtest.js)
const TPOT = msg("for each successful interactive response, compute the average generation time per token after the first, then take a percentile across responses. For an LLM node this is (last token time − first token time) / (token count − 1), including pauses such as warming up after restore. An external API records its first-token timestamp before emitting its output, so divide the time after that timestamp by all output tokens. An agent counts only model generation in the final answer. Calls before the agent and intermediate steps are excluded, and a final step without a model has no TPOT. Downstream service latency, failed attempts, batch requests, cache and classifier shortcuts, and one-token responses are excluded. The analogous vLLM metric is vllm:request_time_per_output_token_seconds. Stream gaps use a different metric, vllm:inter_token_latency_seconds. For a healthy LLM node on pure decode (maxBatchedTokens 0 or no prefill running), a full batch sets an upper bound of 1000 × (1 + batchPenalty/100 × (maxSeqs − 1)) / decodeTps ms. With maxBatchedTokens > 0, running prefill slows decode further and TPOT can exceed that bound. Check TTFT and success rate for saturation beyond that point. setSlow triples the bound, a pause during generation adds its duration, and an external API uses its configured tps regardless of batch size");
const NOTE = {                                // пояснения к метрикам для схемы и под таблицей прогона
  tpot50: TPOT, tpot95: TPOT,
  perReq: msg("total cost during the measurement window divided by successful completions in that window. Cost includes work on failed requests and on requests that started before or finished after the window. Short windows with long requests can skew the result"),
};
// Nodes needed is a whole number per seed; its mean over seeds can fall between two and keeps a decimal
const digits = (k, d) => (k === 'need' && !Number.isInteger(d) ? 1 : M[k][1]);
const fmt = (k, v) => { const d = toDisplay(k, v); return d == null ? '—' : fixed(d, digits(k, d)); };
const fmtR = (r, k, v) => (k === 'need' && r.needAtLeast && v != null ? '≥ ' : '') + fmt(k, v);   // упёршийся пул: известна только нижняя граница
// A and B of one metric in a table row: the same decimals on both sides, enough for the printed change to agree with them
function abCells(k, a, b) {
  const A = toDisplay(k, a.mean[k]), B = toDisplay(k, b.mean[k]);
  if (A == null || B == null) return [fmtR(a, k, a.mean[k]), fmtR(b, k, b.mean[k])];
  const at = (r) => (k === 'need' && r.needAtLeast ? '≥ ' : ''), [sa, sb] = pair(A, B, Math.max(digits(k, A), digits(k, B)));
  return [at(a) + sa, at(b) + sb];
}
const changeNote = (column) => msg("{0} is the relative change of the means over seeds, (B − A) / A. For a metric in %, it is not a difference in percentage points. {1} is the mean over seeds of the smallest whole number of nodes that keeps the peak one-minute load at or below the sizing target, so it can be fractional.", column, quote(M.need[0]));
// A claim value or threshold: a share in % (a or b) or in percentage points (diff), anything else as a plain number
const claimNum = (q, v) => (v == null ? '—' : q.on === 'ratio' || getMetric(q.metric).unit !== 'share' ? short(v, 4) : short(v * 100, 2) + (q.on === 'diff' ? ' ' + msg("pp") : ' %'));
// The requirement of a claim as printed. need in --json keeps the stored units
const claimNeed = (q) => [q.min != null ? '≥ ' + claimNum(q, q.min) : null, q.max != null ? '≤ ' + claimNum(q, q.max) : null].filter(Boolean).join(msg(" and "));
const needNote = (r, file, set) => (r.needAtLeast ? msg("Nodes needed is a lower bound. The pool reached {0} % peak load and rejected work or timed out queued requests. Utilization omits unmet demand. To size for an SLO, run node cli.js capacity {1} --find nodes --pool \"@llm\" --slo \"okShare>=99\"{2}", fmt('peak', r.mean.peak), file, (set || []).map((x) => (/^traffic=/.test(x) ? ` --traffic ${x.slice(8)}` : ` --set "${x}"`)).join('')) + '.' : null);
// The bottleneck most seeds report, a tie going to the one an earlier seed reported; null when no seed reports one
// Requests larger than one node's whole KV pool fail on any pool size: the remedy is the pool's cacheK or the prompts
const kvNote = () => msg("Requests whose prompt and answer exceed one node's KV cache (cacheK) fail with kv_oom. Adding or removing nodes will not make them fit: increase cacheK or shorten prompts.");
// The sizing notes of one result: the lower-bound note of a saturated pool and the KV note when requests did not fit.
// A run can show both, and neither hides the other.
const sizeNote = (r, file, set) => [r.saturated || !r.kvUnfit ? needNote(r, file, set) : null, r.kvUnfit ? kvNote() : null].filter(Boolean).join(' ');
function modeBind(binds) {
  const count = new Map();
  for (const b of binds) if (b != null) count.set(b, (count.get(b) || 0) + 1);
  let best = null;   // Map keeps first-seen order, so a later bottleneck must have strictly more seeds to win
  for (const [b, n] of count) if (best === null || n > count.get(best)) best = b;
  return best;
}
function nodeMeans(runs) {
  return runs[0].nodes.map((n, i) => {
    const m = { ...n };
    for (const k of ['rps', 'errShare', 'cost', 'load', 'slot', 'prefill', 'hit', 'awake']) { const v = runs.map((r) => r.nodes[i][k]).filter((x) => x != null); m[k] = v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; }
    m.bind = modeBind(runs.map((r) => r.nodes[i].bind));
    return m;
  });
}
// Break-even against the external API averaged over the seeds, its name and API count from the first seed; null when
// a seed has none (no external API, no calls on own nodes or zero prices)
function evenMeans(runs) {
  const e = runs.map((r) => r.s.even); if (!e.every(Boolean)) return null;
  const mean = (k) => e.reduce((a, x) => a + x[k], 0) / e.length;
  return { u: mean('u'), apiCall: mean('apiCall'), ownCall: mean('ownCall'), apiName: e[0].apiName, nApi: e[0].nApi };
}
const usd = (v) => '$' + short(v, 5);
const evenLine = (e) => (e.u <= 1
  ? msg("Break-even, mean over seeds: the LLM pool costs less than \"{0}\" above {1} % utilization. A call costs {2} on the pool and {3} through the API.", e.apiName, (e.u * 100).toFixed(1), usd(e.ownCall), usd(e.apiCall))
  : msg("Break-even, mean over seeds: at these prices the LLM pool costs more than \"{0}\" even at full utilization. A call costs {1} on the pool and {2} through the API.", e.apiName, usd(e.ownCall), usd(e.apiCall)));
// The primary / standby routers with each destination node's received requests averaged over the seeds; null when
// there are none.
function standbyMeans(runs) {
  if (!runs[0].standby) return null;
  const mean = (xs) => Math.round(xs.reduce((a, b) => a + b, 0) / xs.length * 100) / 100;
  return runs[0].standby.map((r, i) => ({ ...r, exits: r.exits.map((e, j) => ({ ...e, received: mean(runs.map((x) => x.standby[i].exits[j].received)) })) }));
}
const ROLE = { primary: msg("primary"), standby: msg("standby"), unused: msg("unused") };
const standbyTable = (standby) => [msg("## Primary / standby destinations"), '', msg("Requests received counts every request the node received in the window, from all its callers."), '',
  table([msg("Node"), 'ID', msg("Role"), msg("Requests received")], standby.flatMap((r) => r.exits.map((e) => [e.name, e.node, msg("{0} of \"{1}\"", ROLE[e.role], r.name), e.received])))];
const common = (opt) => ({ duration: dur(opt.duration), warmup: opt.warmup != null ? dur(opt.warmup, '--warmup') : null, seed: int(opt.seed, 'seed', 7), seeds: Math.max(1, int(opt.seeds, 'seeds', 5)), events: parseEvents(opt.event) });
const table = (head, rows) => ['| ' + head.join(' | ') + ' |', '|' + head.map(() => '---').join('|') + '|', ...rows.map((r) => '| ' + r.join(' | ') + ' |')].join('\n');
const ERRN = { 429: msg("gateway rate limit (429)"), api_429: msg("external API rate limit (429)"), queue_full: msg("queue full"), kv_oom: msg("KV cache full"), timeout: msg("timeout"), down: msg("node down"), blocked: 'guardrails', no_upstream: msg("no upstream") };
const errLine = (errs) => { const e = Object.entries(errs); return e.length ? msg("Errors across seeds: ") + e.sort((a, b) => b[1] - a[1]).map(([k, n]) => `${ERRN[k] || k} — ${n}`).join(', ') + '.' : msg("No errors."); };
const head = (file, r, o) => msg("Measurement duration {0} s", r.duration) + (r.warmup ? msg(" after {0} s of warmup", r.warmup) : '') + (o.seeds > 1 ? msg(". Seeds {0}–{1} ({2} runs).", o.seed, o.seed + o.seeds - 1, o.seeds) : msg(". Seed {0}.", o.seed))
  + (o.events && o.events.length ? msg(" Events: ") + o.events.map((e) => msg("{0} s — {1} \"{2}\"", e.t, e.do, e.node)).join(', ') + '.' : '');

/* ---------- SLO ---------- */
function parseSlo(s) {
  if (!s) return [];
  return s.split(',').map((x) => {
    const m = /^\s*(?:source:(.+?)\.)?(\w+)\s*(<=|>=|<|>)\s*([\d.]+)\s*%?\s*$/.exec(x);
    const src = m && m[1] != null ? m[1].trim() : null;
    if (!m || (m[1] != null && !src)) die(msg("Invalid condition \"{0}\". Example: --slo \"ttft95<=1.5,okShare>=99.5\". Metrics: {1}", x, KEYS.join(', ')), { code: 'invalid_condition', field: '--slo' });
    if (src != null) {
      if (!SOURCE_KEYS.includes(m[2])) die(msg("Invalid condition \"{0}\". Source conditions support: {1}.", x, SOURCE_KEYS.join(', ')), { code: 'invalid_condition', field: '--slo' });
      const v = +m[4]; return { source: src, k: m[2], op: m[3], v: Number.isFinite(v) ? fromUser(m[2], v) : v };
    }
    if (!getMetric(m[2])?.slo) die(msg("Invalid condition \"{0}\". Example: --slo \"ttft95<=1.5,okShare>=99.5\". Metrics: {1}", x, KEYS.join(', ')), { code: 'invalid_condition', field: '--slo' });
    // Как в v0.1: «..» или «1.2.3» дают NaN — условие не выполняется, порог печатается прочерком; слишком длинное число — Infinity
    const v = +m[4]; return { k: m[2], op: m[3], v: Number.isFinite(v) ? fromUser(m[2], v) : v };
  });
}
// Нарушение условия из операции → строка отчёта
const violationText = (x) => (x.source
  ? msg("{0} ({1}): {2} (requires {3} {4})", M[x.k][0], x.source, fmt(x.k, x.value), x.op, fmt(x.k, x.v))
  : msg("{0}: {1} (requires {2} {3})", M[x.k][0], fmt(x.k, x.value), x.op, fmt(x.k, x.v)));
const violationTexts = (list) => list.map(violationText);

/* ---------- ответ agent-v1 ---------- */
// Команда с третьим аргументом agent возвращает исход для cli/agent-format.js вместо текста:
// {status, basis, result, warnings, error?, detail, recipe}. detail — полный след для --report-file (тот же объект, что
// отдаёт --json), recipe — части рецепта, которые знает только команда (окна, seed, правки, условия)
const missing = (field) => ({ code: 'missing_argument', field });
const unitOf = (k) => getMetric(k).unit;
const orNull = (v) => (v === undefined ? null : v);
const metricTable = (keys, r) => Object.fromEntries(keys.map((k) => [k, { unit: unitOf(k), mean: orNull(r.mean[k]), min: orNull(r.min[k]), max: orNull(r.max[k]) }]));
const windowOf = (r) => ({ duration: r.duration, warmup: r.warmup, unit: 's' });
const planned = (r) => ({ duration: r.duration, warmup: r.warmup });
const seedsOf = (o) => ({ first: o.seed, count: o.seeds });
const conditionOf = (c) => ({ ...(c.source || c.sourceName ? { source: c.sourceName || c.source } : {}), ...(c.src != null ? { sourceId: c.src } : {}), metric: c.k, op: c.op, threshold: c.v, unit: unitOf(c.k) });
const sourcesOf = (g) => g.nodes.filter((n) => kindOf(n.type) === 'source');
const multiSource = (g) => sourcesOf(g).length >= 2;
const summaryOut = (s, g) => { if (!s || multiSource(g)) return s; const { bySource: _, ...rest } = s; return rest; };
function bySourceDoc(g, r) {
  if (!multiSource(g) || !r || !r.bySource) return null;
  const out = {};
  for (const n of sourcesOf(g)) {
    const s = r.bySource[n.id]; if (!s) continue;
    out[n.id] = { id: n.id, name: n.name, klass: n.p.klass, mean: s.mean, min: s.min, max: s.max, errs: s.errs };
  }
  return out;
}
function agentBySource(g, r) {
  if (!multiSource(g) || !r || !r.bySource) return null;
  const out = {};
  for (const n of sourcesOf(g)) {
    const s = r.bySource[n.id]; if (!s) continue;
    out[n.id] = {
      id: n.id, name: n.name, klass: n.p.klass, metrics: metricTable(SOURCE_KEYS, s),
      cost: { unit: 'USD', mean: orNull(s.mean.cost), min: orNull(s.min.cost), max: orNull(s.max.cost) },
      ok: orNull(s.mean.ok), fail: orNull(s.mean.fail), errors: s.errs,
    };
  }
  return out;
}
const fmtUsd = (v) => (v == null ? '—' : fixed(v, 4));
const mdCell = (s) => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
function byClientTable(g, r) {
  const srcs = sourcesOf(g);
  if (srcs.length < 2 || !r || !r.bySource) return [];
  return [msg("## By client"), '', table(
    [msg("Client"), msg("Requests"), msg("Successful, %"), msg("TTFT p95, s"), msg("E2E p95, s"), msg("Spend, $"), msg("$/task")],
    srcs.map((n) => {
      const m = (r.bySource[n.id] && r.bySource[n.id].mean) || {};
      return [mdCell(n.name), fmt('arr', m.arr), fmt('okShare', m.okShare), fmt('ttft95', m.ttft95), fmt('e2e95', m.e2e95), fmtUsd(m.cost), fmt('perReq', m.perReq)];
    }),
  )];
}

// Validated evidence holds for the scenario as measured: a failure injected with --event takes the run out of it
const withEvents = (g, events) => { if (events.length && g.basis === 'validated') g.lowered = true; return g; };
// A capacity answer rests on every run of its search: validated holds only when each ran the measured pool (cur nodes)
// at 1× traffic. A copy of base, lowered when a run left that scenario
const searched = (base, events, traffic, values, cur) => withEvents({ ...base, lowered: base.lowered || (base.basis === 'validated' && (traffic !== 1 || values.some((v) => v !== cur))) }, events);

/* ---------- команды ---------- */
function cmdRun(pos, opt, agent) {
  if (!pos[0]) die(msg("Supply a scenario file, e.g. node cli.js run scenarios/gateway.json"), missing('scenario'));
  const { g: g0, warn } = loadMeasured(pos[0]), o = common(opt), g = withEvents(withSets(g0, opt.set, '--set', { ...(agent ? { strict: true } : {}), warnings: warn }), o.events);
  warn.push(...inspectEvents([g], o.events), ...standbyProblems(g).map((x) => x.message), ...serialWarning(g).map((x) => x.message));
  const r = runSeeds(g, o), nodes = nodeMeans(r.runs), standby = standbyMeans(r.runs), even = evenMeans(r.runs);
  const bySrc = bySourceDoc(g, r), agentBySrc = agentBySource(g, r), runs = r.runs.map((x) => summaryOut(x.s, g));
  const doc = () => ({ command: 'run', scenario: pos[0], set: opt.set || [], duration: r.duration, warmup: r.warmup, seeds: o.seeds, basis: basisOf(g), warnings: warn, needAtLeast: r.needAtLeast, ...(r.kvUnfit ? { kvUnfit: true } : {}), mean: r.mean, min: r.min, max: r.max, errors: r.errs, ...(bySrc ? { bySource: bySrc } : {}), nodes, ...(standby ? { standby } : {}), runs });
  if (agent) return { status: 'ok', basis: basisOf(g), warnings: warn, detail: doc(),
    result: { window: windowOf(r), seeds: seedsOf(o), metrics: metricTable(KEYS, r), needAtLeast: r.needAtLeast, errors: r.errs,
      nodes: nodes.map((n) => ({ id: n.id, name: n.name, type: n.type, load: orNull(n.load), bind: orNull(n.bind) })), even, ...(agentBySrc ? { bySource: agentBySrc } : {}) },
    recipe: { seed: o.seed, seeds: o.seeds, windows: { run: planned(r) }, scenarios: { run: path.resolve(pos[0]) }, overrides: { run: opt.set || [] }, events: { run: o.events }, metrics: KEYS } };
  if (opt.json) return JSON.stringify(doc(), null, 1);
  const keys = KEYS.filter((k) => r.mean[k] != null && !((k === 'bOk' || k === 'bFail') && !r.runs[0].s.bArr));
  const pc = (v) => (v == null ? '—' : (v * 100).toFixed(1));
  return [msg("# Run: {0}", pos[0]), '', basisLine(g), head(pos[0], r, o) + (opt.set ? msg(" Overrides: ") + opt.set.join('; ') + '.' : ''), ...warn.map((w) => '> ' + w), '',
    table([msg("Metric"), msg("Mean"), msg("Min"), msg("Max")], keys.map((k) => [M[k][0], fmtR(r, k, r.mean[k]), fmtR(r, k, r.min[k]), fmtR(r, k, r.max[k])])), '', ...(keys.includes('perReq') ? [`${quote(M.perReq[0])} — ${NOTE.perReq}.`, ''] : []), ...(r.needAtLeast || r.kvUnfit ? [sizeNote(r, pos[0], opt.set), ''] : []), ...(even ? [evenLine(even), ''] : []), errLine(r.errs), '',
    ...byClientTable(g, r), ...(bySrc ? [''] : []),
    table([msg("Node"), msg("Type"), msg("Input, rps"), msg("Errors, %"), msg("Utilization, %"), msg("Bottleneck"), msg("From cache, %"), msg("Awake, %"), msg("$ per run")],
      nodes.map((n) => [n.name, n.type, n.rps.toFixed(2), pc(n.errShare), pc(n.load), n.bind ? (n.bind === 'kv' ? msg("KV cache") : n.bind === 'pre' ? 'prefill' : msg("slots")) : '—', pc(n.hit), n.awake != null && n.awake < 0.9995 ? pc(n.awake) : '—', n.cost ? n.cost.toFixed(4) : '—'])),
    ...(standby ? ['', ...standbyTable(standby)] : []),
  ].join('\n');
}

// B completes under 99 % of its requests and fewer than A: lower spend then comes from lost work, not a saving, as the
// board says too.
const lostRequests = (a, b) => b.mean.okShare != null && b.mean.okShare < 0.99 && (a.mean.okShare == null || b.mean.okShare < a.mean.okShare - 0.005);
const num = (x) => x != null && isFinite(x);
// A против B по одной метрике: числа считает experiments/compare.js, вердикт и направление словами — здесь
function wordComparison(m) {
  const out = { a: m.a, b: m.b, delta: m.delta, sameSign: m.sameSign, pairs: m.pairs };
  const verdict = m.status === 'no data' ? msg("no data") : m.status === 'partial' ? msg("partial data, {0}/{1} comparable pairs out of {2}", m.sameSign, m.pairs, m.seeds)
    : m.status === 'unchanged' ? msg("unchanged") : m.status === 'unconfirmed' ? msg("unconfirmed, {0}/{1}", m.sameSign, m.seeds) : m.status === 'consistent' ? msg("consistent, {0}/{1}", m.sameSign, m.seeds) : msg("mixed, {0}/{1}", m.sameSign, m.seeds);
  return { ...out, verdict, direction: m.direction === 'better' ? msg("better") : m.direction === 'worse' ? msg("worse") : '', ...('aAtLeast' in m ? { aAtLeast: m.aAtLeast, bAtLeast: m.bAtLeast } : {}) };
}
const compareMetric = (k, a, b, seeds) => wordComparison(X.compare.compareMetric(k, a, b, seeds));
const csvField = (x) => { const v = String(x); return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const csvLine = (row) => row.map(csvField).join(',');
function cmdCompare(pos, opt, agent) {
  if (!pos[0]) die(msg("Supply two scenarios (node cli.js compare base.json new.json), or one file and overrides in --set-b"), missing('a'));
  if (!pos[1] && !opt['set-b']) die(msg("Supply a second scenario or overrides for variant B, e.g. --set-b \"@router.strategy=least\""), missing('b'));
  const A0 = loadMeasured(pos[0], pos[1] ? { input: { variant: 'a' } } : {}), B0 = pos[1] ? loadMeasured(pos[1], { input: { variant: 'b' } }) : A0, o = common(opt);
  const setsB = (opt.set || []).concat(opt['set-b'] || []);
  const setOpt = agent ? { strict: true } : {}, setWarn = [], twoFiles = !!pos[1];
  const gA = withEvents(withSets(A0.g, opt.set, '--set', { ...setOpt, warnings: setWarn, prefix: twoFiles ? 'A · ' : '' }), o.events), gB = withEvents(withSets(B0.g, setsB, () => { try { V.withSets(B0.g, opt.set, setOpt); return '--set-b'; } catch (e) { return '--set'; } }, { ...setOpt, warnings: setWarn, prefix: twoFiles ? 'B · ' : '' }), o.events);
  const sideless = (e, lacking) => { const [no, yes] = lacking[0] === 0 ? ['A', 'B'] : ['B', 'A']; return msg("Variant {0} has no node \"{1}\", so the event at {2} s applies only to variant {3}.", no, e.node, e.t, yes); };
  const evWarn = unique(A0.warn, B0.warn, setWarn, inspectEvents([gA, gB], o.events, { partial: sideless }));
  evWarn.push(...[...serialWarning(gA, 'A · '), ...serialWarning(gB, 'B · ')].map((x) => x.message));
  const rawSlo = parseSlo(opt.slo);
  const slo = local(() => resolveSlo(rawSlo, gA), '--slo'); local(() => resolveSlo(rawSlo, gB), '--slo');
  const res = local(() => X.compare.compare(gA, gB, o, rawSlo), '--slo'), { a, b } = res;
  for (const e of o.events) {
    const inA = e.t < a.duration, inB = e.t < b.duration;
    if (inA && !inB) evWarn.push(msg("Event at {0} s falls after variant B ends ({1} s) and only runs in A.", e.t, b.duration));
    else if (inB && !inA) evWarn.push(msg("Event at {0} s falls after variant A ends ({1} s) and only runs in B.", e.t, a.duration));
    else if (!inA && !inB) evWarn.push(msg("Event at {0} s falls after both variants end (A: {1} s, B: {2} s) and does not run.", e.t, a.duration, b.duration));
  }
  const rows = [], out = {};
  for (const [k, c] of Object.entries(res.metrics)) {
    const m = wordComparison(c), d = m.delta;
    out[k] = m;
    rows.push([M[k][0], ...abCells(k, a, b), change(d), m.direction || '—', m.verdict]);
  }
  const { mean: effMean, min: effMin, max: effMax } = res.annualEffect, volume = res.volumeDiffers;
  const sloA = res.slo ? violationTexts(res.slo.a) : [], sloB = res.slo ? violationTexts(res.slo.b) : [];
  const basis = basisOf(gB) === basisOf(gA) ? basisOf(gA) : 'assumed';
  const ownWindows = a.duration !== b.duration || a.warmup !== b.warmup;   // no --duration and B planned to another window
  const multi = multiSource(gA) || multiSource(gB), bySrc = multi ? { a: bySourceDoc(gA, a), b: bySourceDoc(gB, b) } : null;
  const agentBySrc = multi ? { a: agentBySource(gA, a), b: agentBySource(gB, b) } : null;
  const doc = () => ({ command: 'compare', a: pos[0], b: pos[1] || pos[0], set: opt.set || [], setB: opt['set-b'] || [], basis, duration: a.duration, warmup: a.warmup, ...(ownWindows ? { windows: { a: planned(a), b: planned(b) } } : {}), seeds: o.seeds, metrics: out, ...(bySrc ? { bySource: bySrc } : {}),
    annualEffect: { mean: effMean, min: effMin, max: effMax }, volumeDiffers: volume, slo: slo.length ? { a: sloA, b: sloB } : null, errors: { a: a.errs, b: b.errs }, ...(a.kvUnfit || b.kvUnfit ? { kvUnfit: { a: a.kvUnfit, b: b.kvUnfit } } : {}), ...(evWarn.length ? { warnings: evWarn } : {}) });
  if (agent) return compareOutcome(pos, opt, o, slo, res, { basis, setsB, sloA, sloB, bySrc: agentBySrc, detail: doc(), warnings: evWarn });
  if (opt.json) return JSON.stringify(doc(), null, 1);
  const cmpClients = () => {
    if (!multi) return [];
    const sA = sourcesOf(gA), sB = sourcesOf(gB);
    if (sA.length === sB.length && sA.every((n, i) => n.id === sB[i].id && n.name === sB[i].name)) {
      return ['', msg("## By client"), '', table(
        [msg("Client"), 'A: ' + msg("$/task"), 'B: ' + msg("$/task"), 'A: ' + msg("Successful, %"), 'B: ' + msg("Successful, %"), 'A: ' + msg("TTFT p95, s"), 'B: ' + msg("TTFT p95, s")],
        sA.map((n) => {
          const ma = (a.bySource && a.bySource[n.id] && a.bySource[n.id].mean) || {}, mb = (b.bySource && b.bySource[n.id] && b.bySource[n.id].mean) || {};
          return [mdCell(n.name), fmt('perReq', ma.perReq), fmt('perReq', mb.perReq), fmt('okShare', ma.okShare), fmt('okShare', mb.okShare), fmt('ttft95', ma.ttft95), fmt('ttft95', mb.ttft95)];
        }),
      )];
    }
    return [...(multiSource(gA) ? ['', '### A', ...byClientTable(gA, a)] : []), ...(multiSource(gB) ? ['', '### B', ...byClientTable(gB, b)] : [])];
  };
  const lines = [msg("# Before and after"), '', msg("A (baseline): {0}", pos[0]) + (opt.set ? ' + ' + opt.set.join('; ') : ''), `B: ${pos[1] || pos[0]}` + (opt['set-b'] ? ' + ' + opt['set-b'].join('; ') : ''), basisLine(basis === basisOf(gA) ? gA : { ...gB, basis: 'assumed', lowered: true, basisNote: undefined }), head(pos[0], a, o),
    ...(ownWindows ? [msg("Each variant ran in its own window: A {0} s after {1} s of warmup, B {2} s after {3} s of warmup.", a.duration, a.warmup, b.duration, b.warmup)] : []), ...quoted(evWarn), '',
    table([msg("Metric"), 'A', 'B', 'Δ', msg("Direction"), msg("Consistency")], rows), '', changeNote('Δ'), ...cmpClients(), '',
    Math.abs(effMean) < 1 ? msg("Spending stayed the same.")
      : effMean > 0 && lostRequests(a, b) ? msg("Hourly spend is ${0}/year lower at this load, but the success rate dropped from {1} % to {2} % (not a valid saving).", effMean.toFixed(0), fmt('okShare', a.mean.okShare), fmt('okShare', b.mean.okShare))
        : msg("Annual effect at this load: {0} of ${1} (across seeds, {2} to {3}, positive means savings).", effMean > 0 ? msg("savings") : msg("a cost increase"), Math.abs(effMean).toFixed(0), effMin.toFixed(0), effMax.toFixed(0))];
  if (volume) lines.push(msg("Arrival counts differ. Traffic volume explains part of the cost difference."));
  if (slo.length) lines.push('', msg("SLO conditions compare the seed means."), msg("SLO for A: {0}.", sloA.length ? msg("failed — ") + sloA.join('; ') : msg("met")), msg("SLO for B: {0}.", sloB.length ? msg("failed — ") + sloB.join('; ') : msg("met")));
  for (const [x, nm] of [[a, 'A'], [b, 'B']]) if (x.needAtLeast || x.kvUnfit) lines.push('', nm + ': ' + sizeNote(x, pos[0], nm === 'A' ? opt.set : (opt.set || []).concat(opt['set-b'] || [])));
  lines.push('', 'A. ' + errLine(a.errs), 'B. ' + errLine(b.errs));
  return lines.join('\n');
}

// Сравнение для agent-v1: числа обеих сторон с единицами, согласованность пар по seed и условия каждой стороны.
// Невыполненное условие — предметный исход 'failed'; код выхода остаётся кодом compare
function compareOutcome(pos, opt, o, slo, res, x) {
  const { a, b } = res, stats = (r, k) => ({ mean: orNull(r.mean[k]), min: orNull(r.min[k]), max: orNull(r.max[k]) });
  const metrics = Object.fromEntries(Object.entries(res.metrics).map(([k, c]) => [k, { unit: unitOf(k), a: stats(a, k), b: stats(b, k), delta: c.delta, direction: c.direction,
    consistency: { status: c.status, sameSign: c.sameSign, pairs: c.pairs, seeds: c.seeds }, ...('aAtLeast' in c ? { atLeast: { a: c.aAtLeast, b: c.bAtLeast } } : {}) }]));
  const side = (list) => ({ met: !list.length, violations: list.map((v) => ({ code: 'slo_violated', ...conditionOf(v), value: orNull(v.value) })) });
  const conditions = slo.length ? slo.map(conditionOf) : null, failed = res.slo && (res.slo.a.length || res.slo.b.length);
  const met = (list) => (list.length ? msg("failed — ") + list.join('; ') : msg("met"));
  return { status: failed ? 'failed' : 'ok', basis: x.basis, warnings: x.warnings, detail: x.detail,
    ...(failed ? { error: { code: 'slo_violated', field: '--slo', message: [msg("SLO for A: {0}.", met(x.sloA)), msg("SLO for B: {0}.", met(x.sloB))].join(' ') } } : {}),
    result: { window: windowOf(res), seeds: seedsOf(o), metrics, ...(x.bySrc ? { bySource: x.bySrc } : {}), annualEffect: { unit: 'USD/year', ...res.annualEffect }, volumeDiffers: res.volumeDiffers,
      slo: conditions ? { conditions, a: side(res.slo.a), b: side(res.slo.b) } : null },
    recipe: { seed: o.seed, seeds: o.seeds, windows: { a: planned(a), b: planned(b) }, scenarios: { a: path.resolve(pos[0]), b: path.resolve(pos[1] || pos[0]) },
      overrides: { a: opt.set || [], b: x.setsB }, events: { a: o.events, b: o.events }, conditions, metrics: Object.keys(metrics) } };
}

function parseVary(list) {
  return (list || []).map((s) => {
    const eq = s.indexOf('='); if (eq < 1) die(msg("Invalid --vary value \"{0}\". Examples: --vary \"@llm.maxSeqs=16,32,64\" or --vary \"traffic=1:2:0.25\"", s));
    const lhs = s.slice(0, eq), rhs = s.slice(eq + 1), m = /^([\d.]+):([\d.]+):([\d.]+)$/.exec(rhs);
    let values;
    if (m) { values = []; const st = +m[3]; if (!(st > 0)) die(msg("Range step must be greater than zero")); for (let v = +m[1]; v <= +m[2] + 1e-9; v += st) values.push(String(+v.toFixed(6))); }
    else values = rhs.split(',').map((x) => x.trim()).filter(Boolean);
    if (!values.length) die(msg("--vary \"{0}\": no values supplied", s));
    return { lhs, values };
  });
}
function cmdSweep(pos, opt) {
  if (!pos[0]) die(msg("Supply a scenario file"));
  const vary = parseVary(opt.vary); if (!vary.length) die(msg("Supply at least one --vary, e.g. --vary \"traffic=1,1.5,2\" --vary \"pool:@llm=3,4,5\""));
  const { g: g0, warn: loaded } = loadMeasured(pos[0]), o = common(opt), base = withEvents(withSets(g0, opt.set, '--set', { warnings: loaded }), o.events), slo = local(() => resolveSlo(parseSlo(opt.slo), base), '--slo');
  const size = local(() => X.sweep.checkSweepSize(vary, o.seeds));   // предел числа прогонов по размерам — до проверки метрик, как раньше
  const keys = (opt.metrics ? opt.metrics.split(',').map((x) => x.trim()) : ['okShare', 'ttft95', 'e2e95', 'perReq', 'perHour', 'util', 'peak', 'need']);
  for (const k of keys) if (!getMetric(k)) die(msg("Unknown metric {0}. Available: {1}", k, KEYS.join(', ')));
  const [bestKey, ...suffix] = (opt.best || 'perReq').split(':'), bestDir = suffix.join(':'); if (!getMetric(bestKey)) die(msg("--best: unknown metric {0}", bestKey));
  if (suffix.length && !['high', 'low'].includes(bestDir)) die(msg("--best: invalid direction \"{0}\". Use :high or :low.", bestDir));
  const better = bestDir || getMetric(bestKey).better;
  if (!['high', 'low'].includes(better)) die(msg("--best: {0} has no better direction. Add :high or :low, e.g. --best {0}:high", bestKey));
  // Every combination as sweep builds it, one at a time, so an --event node is checked before any run
  const check = eventCheck(o.events, { partial: (e, lacking) => msg("Event at {0} s: node \"{1}\" is missing from {2} of {3} combinations. They run without this event.", e.t, e.node, lacking.length, size) });
  if (o.events.length) local(() => { for (const c of X.sweep.combinations(vary)) { const g = V.cloneGraph(base); c.forEach((v, i) => V.applySet(g, vary[i].lhs + '=' + v)); check.add(g); } });
  const varyWarn = [];
  local(() => { const g = V.cloneGraph(base); for (const v of vary) V.applySet(g, v.lhs + '=' + v.values[0], { warnings: varyWarn }); });
  const warn = unique(loaded, varyWarn.map(overrideWarningText), check.warnings());
  const res = local(() => X.sweep.sweep(base, vary, o, slo, bestKey, better)), best = res.best;
  const judged = { ...base, lowered: base.lowered || res.rows.some((r) => r.lowered) };   // the basis of every row
  // Without a condition the cheapest row may be an overloaded one that drops requests: say so next to the pick
  const dropped = !slo.length && best && best.mean.okShare != null && best.mean.okShare < 0.99
    ? msg("Warning: this variant completes only {0} % of requests. Add --slo \"okShare>=99\" to exclude overloaded variants.", fmt('okShare', best.mean.okShare)) : null;
  const rows = res.rows.map((r) => ({ values: r.values, mean: r.mean, min: r.min, max: r.max, needAtLeast: r.needAtLeast, ...(r.kvUnfit ? { kvUnfit: true } : {}), slo: r.slo, violations: violationTexts(r.violations).map((t) => msg("Seed {0}: {1}", r.violationSeed, t)) }));
  if (opt.json) return JSON.stringify({ command: 'sweep', scenario: pos[0], basis: basisOf(judged), vary, seeds: o.seeds, rows, best: best ? best.values : null, bestBy: bestKey, ...(warn.length || dropped ? { warnings: dropped ? warn.concat(dropped) : warn } : {}) }, null, 1);
  const hd = vary.map((v) => v.lhs).concat(keys.map((k) => M[k][0]), slo.length ? ['SLO'] : []);
  const body = rows.map((r) => r.values.concat(keys.map((k) => fmtR(r, k, r.mean[k])), slo.length ? [r.slo ? msg("yes") : msg("no")] : []));
  if (opt.csv) {
    // For a spreadsheet: need as the raw mean, and whether it is only a lower bound in a last column of its own
    const need = keys.includes('need'), cells = (r) => r.values.concat(keys.map((k) => (k === 'need' ? (r.mean.need == null ? '' : String(r.mean.need)) : fmtR(r, k, r.mean[k]))),
      slo.length ? [r.slo ? msg("yes") : msg("no")] : [], need ? [r.needAtLeast ? 'true' : 'false'] : []);
    for (const w of dropped ? warn.concat(dropped) : warn) console.error(w);
    return [hd.concat(need ? ['need_lower_bound'] : []), ...rows.map(cells)].map(csvLine).join('\n');
  }
  const failing = rows.filter((r) => r.violations.length).map((r) => `- ${vary.map((v, i) => v.lhs + '=' + r.values[i]).join(', ')} — ${r.violations.join('; ')}`);
  return [msg("# Parameter sweep: {0}", pos[0]), '', basisLine(judged), msg("{0} combinations, {1} seeds each. The table shows means.", rows.length, o.seeds), ...(slo.length ? [msg("Conditions are checked on every seed.")] : []), ...quoted(warn), '', table(hd, body), '',
    ...(failing.length ? [...failing, ''] : []),
    ...(keys.includes('need') && rows.some((r) => r.needAtLeast) ? [msg("A ≥ in the node count column marks a saturated pool. It gives a lower bound. Use capacity --find nodes for SLO-based sizing."), ''] : []),
    ...(rows.some((r) => r.kvUnfit) ? [kvNote(), ''] : []),
    best ? msg("Best by {0}{1}: {2}.", M[bestKey][0], slo.length ? msg(" among variants meeting the SLO") : '', vary.map((v, i) => v.lhs + '=' + best.values[i]).join(', ')) : msg("No variant meets the SLO."), ...(dropped ? [dropped] : [])].join('\n');
}

function cmdCapacity(pos, opt, agent) {
  if (agent) return capacityOutcome(pos, opt);
  if (!pos[0]) die(msg("Supply a scenario file"));
  const rawSlo = parseSlo(opt.slo); if (!rawSlo.length) die(msg("Supply a condition, e.g. --slo \"ttft95<=1.5,okShare>=99.5\""));
  if (opt['node-range'] != null && opt.find !== 'nodes') die(msg("--{0} applies only to --find nodes.", 'node-range'));
  const range = nodeRange(opt);
  const { g: g0, warn: loaded } = loadMeasured(pos[0]), o = { ...common(opt), seeds: Math.max(1, int(opt.seeds, 'seeds', 3)) }, base = withSets(g0, opt.set, '--set', { warnings: loaded });
  const slo = local(() => resolveSlo(rawSlo, base), '--slo');
  const mode = opt.find || 'traffic', keys = ['okShare', 'ttft95', 'e2e95', 'perHour', 'perReq', 'util', 'peak'];
  for (const c of slo) if (!c.source && !keys.includes(c.k)) keys.splice(3, 0, c.k);   // метрика из условия видна в таблице на пределе
  const show = (r) => [table([msg("Metric"), msg("Value")], keys.map((k) => [M[k][0], fmt(k, r.mean[k])])), ...byClientTable(base, r)].filter(Boolean).join('\n\n');
  if (mode !== 'traffic' && mode !== 'nodes') die(msg("--find accepts traffic (traffic limit) or nodes (minimum node count)"));
  if (mode === 'traffic' && (opt.pool != null || opt.traffic != null)) die(msg("--pool and --traffic apply only to --find nodes. With --find traffic the multiplier is the result"));
  const warned = (warn) => (warn.length ? { warnings: warn } : {}), after = (text, warn) => [text, ...quoted(warn)].join('\n');
  const atOut = (r) => (!r ? null : multiSource(base) ? { ...r.mean, bySource: bySourceDoc(base, r) } : r.mean);
  if (mode === 'traffic') {
    const warn = unique(loaded, capacityEvents(base, o.events, null));
    const res = local(() => X.capacity.capacity(base, { find: 'traffic' }, o, slo)), lo = res.maxFactor, hi = res.failsAt, rps = res.baseRps;
    const rLo = res.atLimit, bad = violationTexts(res.firstViolation), judged = searched(base, o.events, 1, res.probes.map((p) => p.value), 1);
    if (opt.json) return JSON.stringify({ command: 'capacity', find: 'traffic', scenario: pos[0], basis: basisOf(judged), slo: opt.slo, seeds: o.seeds, maxFactor: lo, failsAt: hi, baseRps: rps, atLimit: atOut(rLo), firstViolation: bad, ...warned(warn) }, null, 1);
    if (lo == null) return after(msg("# Traffic headroom: {0}\n\nThe SLO fails even at 1/64 of current traffic: {1}.", pos[0], bad.join('; ')), warn);
    return [msg("# Traffic headroom: {0}", pos[0]), '', basisLine(judged), msg("Condition: {0}. Each of the {1} seeds must pass.", opt.slo, o.seeds), ...quoted(warn), '',
      hi == null ? msg("No limit found through {0}× current traffic.", lo) : msg("Limit: {0}× current traffic", lo.toFixed(2)) + (rps ? msg(" ({0} rps across clients{1})", (rps * lo).toFixed(1), base.nodes.some((n) => n.p.profile === 'day') ? msg(" at peak") : '') : '') + '.',
      hi != null ? msg("At {0}× the following condition fails: {1}.", hi.toFixed(2), bad.join('; ')) : null, '', msg("At the limit:"), '', show(rLo)].filter((x) => x !== null).join('\n');
  }
  const sel = opt.pool || '@llm', f = opt.traffic ? +opt.traffic : 1, cur = find(base, sel).length;
  if (!cur) die(msg("--pool: node \"{0}\" was not found. Available: {1}", sel, names(base)));
  // The legacy bisection doubles the pool from its current size while it fails and hi < 256, then halves toward one node
  let top = cur * 2; while (top < 256) top *= 2;
  const warn = unique(loaded, mixedPool(base, sel), capacityEvents(base, o.events, { sel, lo: range ? range.min : 1, hi: range ? range.max : top }));
  if (range) return capacityRange(pos[0], opt, { base, sel, f, cur, o, slo, range, show, warn, atOut });
  const res = local(() => X.capacity.capacity(base, { find: 'nodes', pool: sel, traffic: f }, o, slo)), hi = res.minNodes, rHi = res.atMin;
  warn.push(...testedEvents(base, o.events, sel, res.probes.map((p) => p.value)));
  const lo = res.below ? res.below.nodes : null, below = res.below ? violationTexts(res.below.violations) : [], judged = searched(base, o.events, f, res.probes.map((p) => p.value), cur);
  if (opt.json) return JSON.stringify({ command: 'capacity', find: 'nodes', scenario: pos[0], basis: basisOf(judged), slo: opt.slo, pool: sel, traffic: f, seeds: o.seeds, current: cur, minNodes: hi, atMin: atOut(rHi), belowViolation: below, ...warned(warn) }, null, 1);
  if (hi == null) return after(msg("# Minimum nodes: {0}\n\nEven {1} nodes are insufficient at {2}× traffic: {3}. The bottleneck may be elsewhere.", pos[0], lo, f, below.join('; ')), warn);
  return [msg("# Minimum nodes: {0}", pos[0]), '', basisLine(judged), msg("Pool: {0}, traffic {1}×. Condition: {2} on each of {3} seeds.", sel, f, opt.slo, o.seeds), ...quoted(warn), '',
    msg("Nodes needed: {0}. Nodes in the scenario: {1}.", hi, cur) + (hi < cur ? msg(" Spare nodes: {0}.", cur - hi) : hi > cur ? msg(" Additional nodes needed: {0}.", hi - cur) : msg(" The current pool is exactly this size.")),
    res.below ? msg("With {0} {1}, the following condition fails: {2}.", lo, lo === 1 ? msg("node") : msg("nodes"), below.join('; ')) : null, '', msg("With {0} {1}:", hi, hi === 1 ? msg("node") : msg("nodes")), '', show(rHi)].filter((x) => x !== null).join('\n');
}

// capacity --find nodes --node-range without the agent format: every size from MIN upward until one meets the conditions
// on every seed, within the bounds of experiments/capacity.js. The words and JSON fields are those of the bisection
// search, with the range and the status of the search added.
function capacityRange(file, opt, { base, sel, f, cur, o, slo, range, show, warn, atOut }) {
  const res = local(() => X.capacity.searchNodes(base, { pool: sel, traffic: f, range }, o, slo)), min = res.minimum;
  warn.push(...testedEvents(base, o.events, sel, res.observations.map((x) => x.nodes)));
  const at = (n) => res.observations.filter((x) => x.nodes === n), failed = (n) => at(n).find((x) => !x.ok);
  const meanAt = (n) => aggregate(at(n).map((x) => ({ s: x.summary })));
  const lastBad = min != null ? (min > range.min ? min - 1 : null) : res.status === 'infeasible' ? range.max : null;
  const below = lastBad != null ? violationTexts(failed(lastBad).violations) : [], rMin = min != null ? meanAt(min) : null;
  const judged = searched(base, o.events, f, res.observations.map((x) => x.nodes), cur);
  if (opt.json) return JSON.stringify({ command: 'capacity', find: 'nodes', scenario: file, basis: basisOf(judged), slo: opt.slo, pool: sel, traffic: f, seeds: o.seeds, current: cur,
    range: res.range, status: res.status, minNodes: min, atMin: atOut(rMin), belowViolation: below, ...(warn.length ? { warnings: warn } : {}) }, null, 1);
  const nodesWord = (n) => (n === 1 ? msg("node") : msg("nodes"));
  const L = [msg("# Minimum nodes: {0}", file), '', basisLine(judged), msg("Pool: {0}, traffic {1}×. Condition: {2} on each of {3} seeds.", sel, f, opt.slo, o.seeds), ...quoted(warn), ''];
  if (min == null) {
    L.push(res.status === 'infeasible' ? msg("Every pool size from {0} to {1} violates a condition on at least one seed.", range.min, range.max)
      : msg("No checked pool size met the conditions on every seed, and some sizes from {0} to {1} were not checked.", range.min, range.max) + stopText(res));
    if (lastBad != null) L.push(msg("With {0} {1}, the following condition fails: {2}.", lastBad, nodesWord(lastBad), below.join('; ')));
    return L.join('\n');
  }
  // The lower bound of the range passed, but sizes below it were never run: it is only an upper bound on the nodes needed
  if (min === range.min && min > X.capacity.LIMITS.minNodes) L.push(msg("The smallest size in the range, {0}, meets the conditions on every seed. Sizes below {0} were not checked, so fewer nodes may be enough.", min)
    + ' ' + msg("Nodes in the scenario: {0}.", cur) + (min < cur ? msg(" Spare nodes: at least {0}.", cur - min) : min > cur ? msg(" Additional nodes needed: at most {0}.", min - cur) : msg(" The current pool is this size.")));
  else L.push(msg("Nodes needed: {0}. Nodes in the scenario: {1}.", min, cur) + (min < cur ? msg(" Spare nodes: {0}.", cur - min) : min > cur ? msg(" Additional nodes needed: {0}.", min - cur) : msg(" The current pool is exactly this size.")));
  if (lastBad != null) L.push(msg("Every pool size from {0} to {1} violates a condition on at least one seed.", range.min, lastBad), msg("With {0} {1}, the following condition fails: {2}.", lastBad, nodesWord(lastBad), below.join('; ')));
  L.push('', msg("With {0} {1}:", min, nodesWord(min)), '', show(rMin));
  return L.join('\n');
}

// capacity для agent-v1: ограниченный поиск, ответ которого говорит, что проверено. Все объявленные параметры проверяются
// до чтения сценария, размеры пулов — до копирования и изменения графа; каждый прогон поиск резервирует в пределах
// experiments/capacity.js. В ответе — по строке на проверенный размер или множитель с кратким свидетельством, в отчёте —
// все метрики каждого прогона
// --node-range MIN:MAX → {min, max}, or null without the flag
function nodeRange(opt) {
  if (opt['node-range'] == null) return null;
  const L = X.capacity.LIMITS, m = /^(\d+):(\d+)$/.exec(opt['node-range']), lo = m ? +m[1] : NaN, hi = m ? +m[2] : NaN;
  if (!(lo >= L.minNodes && hi <= L.maxNodes && lo <= hi)) die(msg("--node-range expects MIN:MAX, whole numbers from {0} to {1} with MIN no greater than MAX, got \"{2}\".", L.minNodes, L.maxNodes, opt['node-range']), { code: 'invalid_node_range', field: '--node-range' });
  return { min: lo, max: hi };
}
// Why a bounded search stopped early, as a sentence after its result, or ''
const stopText = (res) => (!res.stopped ? '' : ' ' + (res.stopped.code === 'pairs' ? msg("The search stopped before its next run, which would exceed the limit of {0} size/seed runs.", res.stopped.limit) : msg("The search stopped before its next run, which would exceed the limit of {0} engine steps.", res.stopped.limit)));
function capacityOutcome(pos, opt) {
  const L = X.capacity.LIMITS, nodes = opt.find === 'nodes';
  if (!pos[0]) die(msg("Supply a scenario file"), missing('scenario'));
  const rawSlo = parseSlo(opt.slo); if (!rawSlo.length) die(msg("Supply a condition, e.g. --slo \"ttft95<=1.5,okShare>=99.5\""), missing('--slo'));
  if (opt.find != null && !nodes && opt.find !== 'traffic') die(msg("--find accepts traffic (traffic limit) or nodes (minimum node count)"), { code: 'allowed_values', field: '--find' });
  const only = nodes ? null : ['pool', 'traffic', 'node-range'].find((k) => opt[k] != null);
  if (only) die(msg("--{0} applies only to --find nodes.", only), { code: 'flag_not_applicable', field: '--' + only });
  const range = nodeRange(opt);
  // Seed и число seed — как написаны: только десятичные цифры, без округления и без подмены нуля единицей. Последний seed
  // проверяется вычитанием из предела, где округления нет
  const digits = (k, def) => (opt[k] == null ? def : /^\d+$/.test(opt[k]) ? +opt[k] : NaN);
  const inexact = (k) => die(msg("--{0} expects a whole number that a run can name exactly, got \"{1}\".", k, opt[k]), { code: 'invalid_number', field: '--' + k });
  const first = digits('seed', 7), count = digits('seeds', 3);
  if (!Number.isSafeInteger(first)) inexact('seed');
  if (count > L.pairs) die(msg("--seeds may be at most {0} with --format agent-v1, got {1}.", L.pairs, opt.seeds), { code: 'too_many_seeds', field: '--seeds' });
  if (!(count >= 1)) inexact('seeds');
  if (count - 1 > Number.MAX_SAFE_INTEGER - first) die(msg("Seeds {0} to {0} + {1} − 1 go past {2}, the last seed a run can name exactly.", first, count, Number.MAX_SAFE_INTEGER), { code: 'invalid_number', field: '--seeds' });
  const o = { ...common(opt), seed: first, seeds: count };
  const f = opt.traffic != null ? +opt.traffic : 1;
  if (!(Number.isFinite(f) && f > 0)) die(msg("traffic must be a multiplier greater than zero"), { code: 'traffic_factor', field: '--traffic' });
  // Размер в каждой правке pool: — по её тексту, раньше любой копии графа: следующая правка не отменяет предыдущую
  for (const spec of opt.set || []) {
    const eq = spec.indexOf('='), lhs = spec.slice(0, eq).trim(), raw = spec.slice(eq + 1).trim();
    if (eq > 0 && lhs.startsWith('pool:') && !(/^\d+$/.test(raw) && +raw >= L.minNodes && +raw <= L.maxNodes)) die(msg("{0}: capacity changes a pool to a whole number of nodes from {1} to {2}.", spec, L.minNodes, L.maxNodes), { code: 'pool_size_limit', field: '--set' });
  }
  const { g: g0, warn } = loadMeasured(pos[0]), sel = opt.pool || '@llm';
  const tooLarge = (pool, n, field) => die(msg("The pool {0} has {1} nodes. capacity searches pools of {2} to {3} nodes.", pool, n, L.minNodes, L.maxNodes), { code: 'pool_size_limit', field });
  if (nodes && find(g0, sel).length > L.maxNodes) tooLarge(sel, find(g0, sel).length, '--pool');
  // Пул, который меняет каждая правка pool:, и искомый пул после всех правок — по узлам, какими их оставят правки, до
  // копии графа
  const projected = V.projectPools(g0, opt.set, (pool, n) => { if (n > L.maxNodes) tooLarge(pool, n, '--set'); });
  if (nodes && find(projected, sel).length > L.maxNodes) tooLarge(sel, find(projected, sel).length, '--pool');
  const base = withSets(g0, opt.set, '--set', { strict: true, warnings: warn }), slo = local(() => resolveSlo(rawSlo, base), '--slo'), cur = nodes ? find(base, sel).length : null;
  if (nodes && !cur) die(msg("--pool: node \"{0}\" was not found. Available: {1}", sel, names(base)), { code: 'pool_not_found', field: '--pool' });
  if (nodes && cur > L.maxNodes) tooLarge(sel, cur, '--pool');
  if (nodes) warn.push(...mixedPool(base, sel));
  warn.push(...capacityEvents(base, o.events, nodes ? { sel, lo: range ? range.min : L.minNodes, hi: range ? range.max : L.maxNodes } : null));
  const res = local(() => (nodes ? X.capacity.searchNodes(base, { pool: sel, traffic: f, range }, o, slo) : X.capacity.searchTraffic(base, o, slo)));
  if (nodes) warn.push(...testedEvents(base, o.events, sel, res.observations.map((x) => x.nodes)));
  const judged = nodes ? searched(base, o.events, f, res.observations.map((x) => x.nodes), cur) : searched(base, o.events, 1, res.observations.map((x) => x.factor), 1);

  // Одна строка на проверенный размер или множитель, условия — по номеру в result.conditions. Отказ — один нарушивший
  // seed с нарушенными условиями. Иначе — сводка по каждому условию с худшим значением и первые L.samples seed поштучно;
  // все прогоны — в отчёте
  const key = nodes ? 'nodes' : 'factor', conditions = slo.map(conditionOf), groups = new Map();
  for (const x of res.observations) { if (!groups.has(x[key])) groups.set(x[key], []); groups.get(x[key]).push(x); }
  const valueOf = (x, c) => orNull(metricValue(x.summary, c)), meets = (x, c) => !violations([c], x.summary).length;
  const spans = (list) => list.reduce((out, n) => { const last = out[out.length - 1]; if (last && last[1] === n - 1) last[1] = n; else out.push([n, n]); return out; }, []);
  const worstOf = (xs, c) => xs.reduce((w, x) => { const v = valueOf(x, c); return w && (w.value === null || (v !== null && ((c.op[0] === '<') ? v <= w.value : v >= w.value))) ? w : { seed: x.seed, value: v }; }, null);
  const tested = [...groups].map(([at, xs]) => {
    const bad = xs.find((x) => !x.ok), row = { [key]: at, outcome: bad ? 'fail' : xs.length === o.seeds ? 'pass' : 'partial', window: windowOf(xs[0].window),
      seeds: { checked: xs.length, passed: xs.filter((x) => x.ok).length, ranges: spans(xs.map((x) => x.seed).sort((a, b) => a - b)) } };
    if (bad) return { ...row, violation: { seed: bad.seed, conditions: slo.flatMap((c, i) => (meets(bad, c) ? [] : [{ condition: i, value: valueOf(bad, c) }])) } };
    const numbers = (c) => xs.map((x) => valueOf(x, c)).filter((v) => v !== null);
    const samples = xs.slice(0, L.samples).map((x) => ({ seed: x.seed, values: slo.map((c) => valueOf(x, c)) }));
    return { ...row, conditions: slo.map((c, i) => { const v = numbers(c); return { condition: i, met: xs.filter((x) => meets(x, c)).length, min: v.length ? Math.min(...v) : null, max: v.length ? Math.max(...v) : null, worst: worstOf(xs, c) }; }),
      samples, omitted: xs.length - samples.length };
  });
  const search = nodes ? { method: res.method, range: res.range, status: res.status, minimum: res.minimum, smallestPassing: res.smallestPassing, passing: res.passing, refuted: res.refuted, unknown: res.unknown, stopped: res.stopped }
    : { method: res.method, range: res.range, status: res.status, highestPassing: res.highestPassing, lowestFailing: res.lowestFailing, width: res.width, stopped: res.stopped };
  const budget = { pairs: { limit: res.budget.pairs, used: res.used.pairs }, steps: { limit: res.budget.steps, used: res.used.steps } };
  const head = nodes ? { find: 'nodes', pool: sel, traffic: f, current: cur } : { find: 'traffic', baseRps: res.baseRps };
  // Без проходящей точки исход — 'failed' с конкретной причиной; сведения о полноте поиска остаются в result
  let error = null;
  if (nodes ? res.smallestPassing == null : res.highestPassing == null) {
    const stop = stopText(res);
    if (res.status === 'infeasible') error = { code: 'no_passing_size', field: '--slo', message: msg("Every pool size from {0} to {1} violates a condition on at least one seed.", res.range.min, res.range.max) };
    else if (res.status === 'no_pass_observed') error = { code: 'no_passing_multiplier', field: '--slo', message: msg("Every tested traffic multiplier violates a condition on at least one seed, down to {0}× the current traffic.", res.lowestFailing) };
    else error = { code: 'search_incomplete', field: nodes ? '--node-range' : null, message: (nodes ? msg("No checked pool size met the conditions on every seed, and some sizes from {0} to {1} were not checked.", res.range.min, res.range.max) : msg("No tested traffic multiplier met the conditions on every seed.")) + stop };
  }
  const detail = { command: 'capacity', scenario: pos[0], basis: basisOf(judged), slo: opt.slo, set: opt.set || [], seed: o.seed, seeds: o.seeds, ...head, search, budget,
    observations: res.observations.map((x) => ({ [key]: x[key], seed: x.seed, ok: x.ok, window: windowOf(x.window), violations: x.violations.map((v) => ({ ...conditionOf(v), value: orNull(v.value) })), metrics: summaryOut(x.summary, base) })) };
  return { status: error ? 'failed' : 'ok', basis: basisOf(judged), warnings: unique(warn), detail, ...(error ? { error } : {}),
    result: { ...head, seeds: seedsOf(o), conditions, search, budget, tested },
    recipe: { seed: o.seed, seeds: o.seeds, windows: { search: planned(plan(base, o)) }, scenarios: { search: path.resolve(pos[0]) }, overrides: { search: opt.set || [] }, events: { search: o.events },
      conditions, metrics: [...new Set(slo.map((c) => c.k))], budget: { pairs: res.budget.pairs, steps: res.budget.steps } } };
}

/* ---------- замеры: калибровка и сверка с фактом ---------- */
// Подгонку, сверку и решение о метке делает evidence/; здесь — файлы, слова и запись.
const FIT = {                                  // диагностика подгонки → строка отчёта
  decode_baseline: (d) => msg("Single-request decode speed: {0} tokens/s. Measure additional concurrency levels to fit the batch slowdown.", d.decodeTps),
  decode_fit: (d) => msg("Decode measurements: {0}. Single-request speed: {1} tokens/s. Slowdown per additional request in the batch: {2} %.", d.points, d.decodeTps, d.batchPenalty) + (d.r2 != null ? ` R² = ${d.r2.toFixed(3)}.` : ''),
  decode_few_points: () => msg("> Fewer than three decode measurements. Measure time per token at 3–4 concurrency levels to estimate batch slowdown."),
  decode_poor_fit: () => msg("> R² is below 0.9. The linear slowdown model fits the data poorly, so predictions at high concurrency are approximate."),
  prefill_fit: (d) => msg("Prefill measurements: {0}. Speed: {1} tokens/s.", d.points, d.prefillTps) + (d.r2 != null ? ` R² = ${d.r2.toFixed(3)}.` : ''),
  fixed_ttft: (d) => msg("Fixed TTFT component: {0} ms. The node does not model it. If material, include it in the gateway's latency (ms parameter).", d.ms),
  prefill_poor_fit: () => msg("> R² is below 0.9. The prefill measurements may include background load. Repeat with one request in flight."),
};
function cmdCalibrate(pos, opt) {
  if (!opt.obs) die(msg("Supply measurements, e.g. node cli.js calibrate --obs examples/observed-node.json [--apply scenario.json --node \"@llm\" -o out.json]"));
  const obs = readEvidence(opt, isGuideReport);
  const { fitted, sets, diagnostics } = local(() => fitNode(obs)), lines = [msg("# Calibrate an LLM node from measurements"), '', ...diagnostics.map((d) => FIT[d.code](d))];
  if (!sets.length) die(msg("The file contains neither decode nor prefill observations. See examples/observed-node.json for the format"));
  const sel = opt.node || '@llm';
  lines.push('', msg("Scenario overrides:"), '', ...sets.map(([k, v]) => `    --set "${sel}.${k}=${v}"`));
  if (opt.apply) {
    const { g } = loadMeasured(opt.apply, { noTraces: true }); for (const [k, v] of sets) applySet(g, `${sel}.${k}=${v}`);
    const proof = calibrationProof(g, sel, sets);
    if (proof.length) die(PROOF[proof[0].code](proof[0]));
    g.lowered = false; g.basis = 'calibrated'; g.basisNote = msg("Calibrated on {0} using {1}", today(), path.basename(opt.obs));
    const out = opt.out || opt.apply; writeOutput(out, dumpScenario(g), opt.protectedObservations); opt.out = null;
    lines.push('', msg("Wrote {0}, covering {2} nodes: {1}. Evidence is now calibrated.", out, sel, find(g, sel).length),
      msg("If the pool has different node types, calibrate each group against its own measurements."));
  }
  if (opt.json) return JSON.stringify({ command: 'calibrate', obs: opt.obs, node: sel, fitted }, null, 1);
  return lines.join('\n');
}

const [LIM_OK, LIM_WARN] = R.LIMITS;
const LEVEL = { ok: msg("matches"), caution: msg("use caution"), mismatch: msg("mismatch") };
// Сверка агрегатов → строки таблицы и поля JSON
const factRows = (metrics) => Object.entries(metrics).map(([k, x]) => [M[k][0], fmt(k, x.fact), fmt(k, x.model), x.error == null ? '—' : (x.error > 0 ? '+' : '') + (x.error * 100).toFixed(1) + ' %', LEVEL[x.level]]);
const factJSON = (metrics) => Object.fromEntries(Object.entries(metrics).map(([k, x]) => [k, { fact: x.fact, model: x.model, error: x.error, verdict: LEVEL[x.level] }]));
const backtestVerdict = (worst, idle) => (idle
  ? msg("In the {0}–{1} s window, the observed replicas were idle while simulated replicas were busy. A percentage error is undefined. Investigate this mismatch before forecasting.", idle.start, idle.end)
  : worst <= LIM_OK ? msg("Model and observations agree within 15 %. The forecast is usable under the measured conditions.")
    : worst <= LIM_WARN ? msg("Discrepancy is at most 30 %. Compare variants, but treat absolute values as approximate.")
      : msg("Discrepancy exceeds 30 %. Investigate before using the model for forecasts."));
const windowVerdict = (w) => (w.idle ? msg("observed idle, model busy") : w.error == null ? msg("both idle")
  : w.score <= LIM_OK ? msg("matches") : w.score <= LIM_WARN ? msg("use caution") : msg("mismatch"));
const cell = (x) => String(x).replace(/\|/g, '\\|');
const signed = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2);
function replicaText(names, rep, windows) {
  const rows = windows.flatMap((w) => w.rows.map((x) => [msg("{0}–{1} s", w.start, w.end), cell(`${x.id} (${names.get(x.id)})`), x.fact.toFixed(2), x.model.toFixed(2), signed(x.diff)]));
  return [msg("## Replica load: mean in-flight requests per window"), '', msg("{1} windows of {0} s after warmup. Difference is simulated minus observed load, in requests.", rep.intervalSeconds, windows.length), '',
    table([msg("Window"), msg("Replica"), msg("Observed"), msg("Model"), msg("Difference")], rows), '',
    ...windows.map((w) => msg("- {0}–{1} s: {2}. {3}. Largest deviations: {4}.", w.start, w.end, w.error == null ? msg("observed total is zero, so deviations are in requests") : msg("window error ") + (w.error * 100).toFixed(1) + ' %', windowVerdict(w), w.worst.map(cell).join(', ')))];
}
const replicaJSON = (names, rep, windows) => ({ intervalSeconds: rep.intervalSeconds, worstError: R.worstScore(windows),
  windows: windows.map((w) => ({ index: w.index, start: w.start, end: w.end, rows: w.rows.map((x) => ({ ...x, name: names.get(x.id) })), worst: w.worst, error: w.error, ok: w.ok, verdict: windowVerdict(w) })) });
const MARK = {                                 // причина не ставить «сверено» → строка
  overrides: () => msg("Validation skipped: the run used --set overrides absent from the file."),
  events: () => msg("Validation skipped: the run injected --event failures absent from the file."),
  idle: (p) => msg("Validation skipped: observations were idle during {0}–{1} s, while the simulated replicas were busy.", p.window.start, p.window.end),
  error: (p) => msg("Validation skipped: error exceeds 15 %") + (p.replicas ? msg(" in replica load or aggregate metrics.") : '.'),
  assumed: () => msg("Validation skipped: calibrate the node with calibrate --apply first. An uncalibrated match may be coincidental."),
  no_measurements: () => msg("Validation skipped: the observations have neither known metrics nor replica windows."),
};
function cmdBacktest(pos, opt) {
  if (!pos[0] || !opt.obs) die(msg("Usage: node cli.js backtest scenario.json --obs examples/observed-window.json [--mark]"));
  const obs = readEvidence(opt, isPrometheus, pos[0]); const { g: g0, warn: loaded } = loadMeasured(pos[0]);
  if (!isPlainObj(obs)) die(msg("{0}: expected an object with metrics and/or replicas", opt.obs));
  const o = common(opt), g = withEvents(withSets(g0, opt.set, '--set', { warnings: loaded }), o.events), warn = unique(loaded, inspectEvents([g], o.events));
  const res = local(() => backtestGraph(g, obs, o)), { run: r, metrics, replicas: rep, windows, worst, idle } = res, rows = factRows(metrics);
  const verdict = backtestVerdict(worst, idle), names = new Map(g.nodes.map((n) => [n.id, n.name]));
  let mark = '';
  if (opt.mark) {
    const p = proposeMark(g0, res, opt.set, o.events);
    if (!p.allowed) mark = MARK[p.reason](p);
    else { const { g: w } = loadMeasured(pos[0], { noTraces: true }); w.basis = 'validated'; w.basisNote = msg("Validated on {0} against {1}, worst error {2} %", today(), path.basename(opt.obs), (p.worst * 100).toFixed(0)); writeOutput(pos[0], dumpScenario(w), opt.protectedObservations); mark = msg("Evidence in {0} is now validated.", pos[0]); }
  }
  if (opt.json) return JSON.stringify({ command: 'backtest', scenario: pos[0], obs: opt.obs, basis: basisOf(g), duration: r.duration, seeds: o.seeds, metrics: factJSON(metrics), worstError: worst, verdict, mark,
    ...(rep ? { replicas: replicaJSON(names, rep, windows) } : {}), ...(warn.length ? { warnings: warn } : {}) }, null, 1);
  return [msg("# Backtest against observations: {0}", pos[0]), '', head(pos[0], r, o), ...quoted(warn), ...(rows.length || !rep ? ['', table([msg("Metric"), msg("Observed"), msg("Model"), msg("Error"), msg("Verdict")], rows)] : []),
    ...(rep ? ['', ...replicaText(names, rep, windows)] : []), '', verdict,
    msg("The 15 % and 30 % thresholds are practical guidelines."), ...(mark ? ['', mark] : [])].join('\n');
}

/* ---------- кейсы: сценарий + вопрос + ожидаемые числа ---------- */
// Файлы кейса читает cli/case-files.js, числа и доказательство считает experiments/cases.js, слова — здесь.
const loadCase = (dir) => readCase(dir, { duration: dur, events: parseEvents });
const PROOF = {                                // причина неподтверждённого основания → строка
  no_calibration: (p) => msg("The scenario specifies “") + T.BASIS[p.basis] + msg("” but has no calibration.obs file with node measurements."),
  calibration_unfitted: () => msg("The calibration file has no decode or prefill measurements to fit model fields. Calibration is unconfirmed."),
  calibration_overflow: (p) => msg("Measurements give {0} = {1}, which is not a finite number. Calibration is unconfirmed.", p.key, p.fitted),
  calibration_no_nodes: (p) => msg("Calibration selector {0} matches no nodes. Calibration is unconfirmed.", p.node),
  calibration_missing: (p) => msg("{0}.{1} is missing, but measurements give {2}. Calibration is unconfirmed.", p.node, p.key, p.fitted),
  calibration_mismatch: (p) => msg("{0}.{1} = {2}, but measurements give {3}. Calibration is unconfirmed.", p.node, p.key, p.value, p.fitted),
  no_observed: () => msg("The scenario claims validated evidence, but the observed file is missing."),
  no_observed_metrics: () => msg("The observed file has neither known metrics nor replica windows to compare with the model."),
  observations_unreadable: (p) => msg("Could not read observations: ") + inputText(p.error),
  replica_window: (p) => msg("Validation failed in the {0}–{1} s window: {2}.", p.start, p.end, p.idle ? msg("observations were idle while simulated replicas were busy") : msg("replica load error {0} % exceeds 15 %", (p.error * 100).toFixed(0))),
  replica_metrics: () => msg("Validation failed: aggregate metric error exceeds 15 %."),
  metrics_error: (p) => msg("Validation failed: worst error {0} % exceeds 15 %.", (p.worst * 100).toFixed(0)),
};
// Прогон кейса: результат операции со словами вместо кодов, как в отчёте и JSON
// codes хранит исходные расхождения с эталоном и причины основания для agent-v1
function runCase(k) {
  const r = local(() => evaluateCase({ case: k.c, graph: k.g, run: k.o, a: k.a, b: k.b, calibration: k.calibration, observed: k.observed }), 'variants');
  const need = (q) => [q.min != null ? '≥ ' + q.min : null, q.max != null ? '≤ ' + q.max : null].filter(Boolean).join(msg(" and "));
  return { ...r, k, codes: { gold: r.gold, proof: r.proof }, claims: r.claims.map((q) => ({ ...q, need: need(q) })),
    gold: r.gold.map((x) => msg("{0}, {1}: expected {2}, got {3}", x.side.toUpperCase(), M[x.metric][0], fmt(x.metric, x.want), fmt(x.metric, x.got))),
    proof: r.proof.map((p) => PROOF[p.code](p)), fact: r.fact && { ...r.fact, rows: factRows(r.fact.metrics) } };
}
// The scenario's own note on its evidence speaks for the scenario as written: only for a proven case whose variants keep
// the declared evidence
const caseNote = (k, r) => (r.proven && r.basis === k.g.basis && r.basis !== 'assumed' && k.g.basisNote ? k.g.basisNote : null);
// A claimed basis the case files do not prove keeps its name, marked unconfirmed, without the promise of its hint
const evidenceLine = (r) => (r.basis !== 'assumed' && !r.proven ? msg("Evidence: {0} (UNCONFIRMED — see the evidence check below).", T.BASIS[r.basis])
  : msg("Evidence: {0}. {1}.", T.BASIS[r.basis], T.BASIS_HINT[r.basis]));
function caseText(r) {
  const { k, a, b } = r, note = caseNote(k, r);
  const keys = [...new Set([...GOLD, ...r.claims.map((q) => q.metric), 'need'])].filter((m) => a.mean[m] != null || (b && b.mean[m] != null));   // claimed metrics too
  const rel = (m) => change(b && a.mean[m] && num(b.mean[m]) ? b.mean[m] / a.mean[m] - 1 : null);
  const L = [msg("# Case: {0}", k.c.title), '', msg("Question: {0}", k.c.question), ...(k.c.answer ? [msg("Author’s answer: {0}", k.c.answer)] : []), '',
    evidenceLine(r) + (note ? ' ' + sentence(note) : ''), head(k.file, { duration: r.duration, warmup: r.warmup }, { ...k.o, events: [] }), ...k.warn.map((w) => '> ' + w), '',
    b ? table([msg("Metric"), 'A: ' + k.a.label, 'B: ' + k.b.label, msg("B vs. A")], keys.map((m) => [M[m][0], ...abCells(m, a, b), rel(m)])) : table([msg("Metric"), msg("Value")], keys.map((m) => [M[m][0], fmtR(a, m, a.mean[m])])), '', ...(b ? [changeNote(msg("B vs. A")), ''] : [])];
  if (r.claims.length) L.push(msg("Claims:"), ...r.claims.map((q) => msg("- {0}: {1} ({2} = {3}, requires {4})", q.ok ? msg("pass") : msg("FAILED"), q.text || q.metric, q.on === 'ratio' ? 'B/A' : q.on === 'diff' ? 'B − A' : q.on.toUpperCase(), claimNum(q, q.value), claimNeed(q))), '');
  else L.push(msg("This case has no claims to check."), '');
  L.push(r.goldOk == null ? msg("No baseline recorded. Record one with node cli.js case record ") + k.dir : r.goldOk ? msg("Baseline matches within {0} % tolerance.", ((k.c.golden.tolerance != null ? k.c.golden.tolerance : 0.1) * 100).toFixed(0)) : msg("Baseline mismatch:\n") + r.gold.map((x) => '- ' + x).join('\n'));
  // What the observations checked: the aggregate metrics in the table, the replica-window loads, or both. They are
  // compared with variant A, which a case with variant B says
  if (r.fact && r.fact.rows.length) L.push('', table([msg("Metric"), msg("Observed"), msg("Model"), msg("Error"), msg("Verdict")], r.fact.rows), '',
    (b ? msg("Only the aggregate metrics listed in this table, for variant A, were checked against observations.") : msg("Only the aggregate metrics listed in this table were checked against observations."))
      + (r.fact.replicas ? ' ' + (b ? msg("Replica-window loads of variant A were checked as well.") : msg("Replica-window loads were checked as well.")) : ''));
  else if (r.fact && r.fact.replicas) L.push('', b ? msg("Replica-window loads of variant A were checked against observations. No aggregate metrics were compared.") : msg("Replica-window loads were checked against observations. No aggregate metrics were compared."));
  if (r.proof.length) L.push('', msg("Evidence check failed:"), ...r.proof.map((x) => '- ' + x));
  L.push('', r.ok ? msg("Result: case passed.") : msg("Result: case FAILED."));
  return L.join('\n');
}
// Кейс для agent-v1: утверждения со значениями, эталон, исход проверки основания тем же evaluateCase, что и в X3,
// и причины. Непрошедший кейс — исход 'failed' с кодом выхода 1, как у case run
// What the observations of a validated case compared: the aggregate metrics of variant A in order, the variant they were
// compared with, whether replica windows were compared, and the scenario note when it applies
const evidenceScope = (k, r) => { const note = caseNote(k, r); return { compared: Object.keys(r.fact.metrics), comparedVariant: 'a', ...(r.fact.replicas ? { comparedReplicas: true } : {}), ...(note ? { note } : {}) }; };
function caseOutcome(k, r, detail) {
  const claims = r.claims.map((q) => ({ metric: q.metric, on: q.on, min: orNull(q.min), max: orNull(q.max), value: orNull(q.value), unit: q.on === 'ratio' ? 'ratio' : unitOf(q.metric), aggregation: CLAIM_AGGREGATION, ok: q.ok, text: orNull(q.text) }));
  const reasons = r.codes.proof.map(({ error: unread, ...p }, i) => ({ ...p, message: r.proof[i] }));
  const failedClaims = r.claims.filter((q) => !q.ok);
  const error = !r.proven ? { code: 'evidence_unconfirmed', field: 'basis', message: r.proof.join(' ') }
    : failedClaims.length ? { code: 'claim_failed', field: 'claims', message: failedClaims.map((q) => msg("Claim failed: {0} (got {1}, requires {2}).", q.text || q.metric, claimNum(q, q.value), claimNeed(q))).join(' ') }
      : r.goldOk === false ? { code: 'golden_mismatch', field: 'golden', message: r.gold.join('; ') } : null;
  const variant = (v, x) => ({ label: v.label, metrics: metricTable(KEYS, x) }), scenario = path.resolve(k.dir, k.c.scenario || 'scenario.json');
  const sides = r.b ? ['a', 'b'] : ['a'], each = (f) => Object.fromEntries(sides.map((id) => [id, f(k[id])]));
  return { status: r.ok ? 'ok' : 'failed', basis: r.basis, warnings: k.warn, detail, ...(error ? { error } : {}),
    result: { title: k.c.title, question: k.c.question, ok: r.ok, window: windowOf(r), seeds: seedsOf(k.o),
      variants: { a: variant(k.a, r.a), b: r.b ? variant(k.b, r.b) : null }, claims,
      golden: { ok: r.goldOk, mismatches: r.codes.gold.map((x) => ({ ...x, unit: unitOf(x.metric) })) },
      evidence: { claimed: k.g.basis, proven: r.proven, reasons, ...(r.fact ? evidenceScope(k, r) : {}) } },
    recipe: { seed: k.o.seed, seeds: k.o.seeds, windows: each(() => planned(r)), scenarios: each(() => scenario), overrides: each((v) => v.set), events: each((v) => v.events),
      conditions: claims.map((q) => ({ metric: q.metric, on: q.on, min: q.min, max: q.max })), metrics: [...new Set(claims.map((q) => q.metric))] } };
}
function cmdCase(pos, opt, agent) {
  const sub = pos[0], dir = pos[1];
  if (sub === 'list') {
    if (dir != null) die(msg("case list takes no directory: it lists the bundled cases. To check the cases of a directory, run node cli.js case check {0}", dir));
    const list = bundledCases();
    if (opt.json) return JSON.stringify({ command: 'case list', cases: list.map((c) => ({ case: c.slug, title: c.title, question: c.question, basis: c.basis })) }, null, 1);
    const example = list.some((c) => c.slug === 'timestamp-in-prompt') ? 'timestamp-in-prompt' : list[0].slug;
    return [msg("# Bundled cases"), '', table([msg("Case"), msg("Evidence"), msg("Title")], list.map((c) => [c.slug, T.BASIS[c.basis], c.title])), '',
      msg("Run a case by its name, e.g. node cli.js case run {0}. case list --json adds the question of each case.", example)].join('\n');
  }
  if (sub === 'run' || sub === 'record') {
    if (!dir) die(msg("Supply a case, e.g. node cli.js case {0} cases/agent-session-affinity", sub), missing('case'));
    if (sub === 'run' && !fs.existsSync(caseDirectory(dir)) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(dir)) die(msg("No case directory or bundled case named {0}. Bundled cases: {1}. Run node cli.js case list for their titles.", dir, bundledNames().join(', ')));
    const k = loadCase(sub === 'run' ? caseDirectory(dir) : dir); let r = runCase(k);
    if (sub === 'record') {
      const pickG = (x) => (x ? { ...Object.fromEntries(GOLD.filter((m) => x.mean[m] != null).map((m) => [m, +x.mean[m].toPrecision(6)])), ...(x.needAtLeast ? { needAtLeast: true } : {}) } : undefined);
      const c = readJSON(k.file); c.golden = { tolerance: (c.golden && c.golden.tolerance) || 0.1, recorded: today(), a: pickG(r.a), ...(r.b ? { b: pickG(r.b) } : {}) };
      replaceDocument(k.file, JSON.stringify(c, null, 1) + '\n'); r = runCase(loadCase(dir));
    }
    if (!r.ok) exitCode = 1;
    const doc = () => ({ command: 'case', case: dir, title: k.c.title, basis: r.basis, ok: r.ok, a: r.a.mean, b: r.b ? r.b.mean : null, claims: r.claims, goldenOk: r.goldOk, goldenDiff: r.gold, proof: r.proof });
    if (agent) return caseOutcome(k, r, doc());
    if (opt.json) return JSON.stringify(doc(), null, 1);
    return (sub === 'record' ? msg("Baseline recorded in {0}.\n\n", k.file) : '') + caseText(r);
  }
  if (sub === 'check') {
    const res = caseDirectories(dir).map((d) => runCase(loadCase(d))); if (res.some((r) => !r.ok)) exitCode = 1;
    if (opt.json) return JSON.stringify({ command: 'case check', ok: res.every((r) => r.ok), cases: res.map((r) => ({ case: r.k.dir, basis: r.basis, ok: r.ok, claims: r.claims.map((q) => ({ text: q.text, ok: q.ok, value: q.value })), goldenOk: r.goldOk, goldenDiff: r.gold, proof: r.proof })) }, null, 1);
    const bad = res.filter((r) => !r.ok);
    return [msg("# Case checks"), '', table([msg("Case"), msg("Evidence"), msg("Claims"), msg("Baseline"), msg("Result")], res.map((r) => [path.basename(r.k.dir), T.BASIS[r.basis], msg("{0} of {1}", r.claims.filter((q) => q.ok).length, r.claims.length), r.goldOk == null ? msg("no") : r.goldOk ? msg("match") : msg("differs"), r.ok ? msg("pass") : msg("failed")])),
      ...bad.flatMap((r) => ['', `## ${path.basename(r.k.dir)}`, ...r.claims.filter((q) => !q.ok).map((q) => msg("- claim failed: {0} (got {1}, requires {2})", q.text || q.metric, claimNum(q, q.value), claimNeed(q))), ...r.gold.map((x) => msg("- baseline: ") + x), ...r.proof.map((x) => msg("- evidence: ") + x)]),
      '', bad.length ? msg("{0} of {1} cases failed. If you changed the model intentionally, record the new baseline (case record) and explain the changes in the same PR.", bad.length, res.length) : msg("All {0} cases passed.", res.length)].join('\n');
  }
  if (sub === 'new') {
    if (!dir) die(msg("Supply a directory, e.g. node cli.js case new cases/my-case --from scenarios/gateway.json"));
    if (fs.existsSync(dir)) die(msg("Directory {0} already exists", dir));
    const { g } = loadMeasured(opt.from || path.join(__dirname, 'scenarios', 'gateway.json'), { noTraces: true });
    const files = [['scenario.json', dumpScenario(g) + '\n'],
      ['README.md', msg("# Case title\n\n**Question.** …\n\n**Comparison.** A — …, B — …\n\n**Result.** …\n\n**Model limitations.** …\n\nRun: `{0} case run ", documentName()) + dir + '`\n'],
      ['case.json', JSON.stringify({ title: msg("Case title"), question: msg("What question does the case answer?"), answer: msg("Summarize the answer in one or two sentences."), scenario: 'scenario.json',
        run: { duration: '600', seeds: 5 }, variants: { a: { label: msg("baseline"), set: [] }, b: { label: msg("with the change"), set: ['@router.strategy=rr'] } },
        claims: [{ metric: 'ttft95', on: 'ratio', max: 1.0, text: msg("TTFT p95 for B is no higher than for A") }] }, null, 1) + '\n']];
    if (!createDirectory(dir, files)) die(msg("Directory {0} already exists", dir));
    return msg("Created {0} with scenario.json, case.json and README.md. Edit the question, variants and claims. Then run case run and case record.", dir);
  }
  die(msg("Commands: case list, case run <directory or bundled slug>, case record <directory>, case check [cases], case new <directory> --from <scenario>"));
}

// share: the link the editor of this edition opens. stdout holds the link alone; what it does not carry, or carries
// for anyone who has it, goes to stderr. The link is written to -o only if that is not the scenario.
const TOO_LARGE = {
  nodes: (n) => msg("more than {0} nodes", n), edges: (n) => msg("more than {0} edges", n), events: (n) => msg("more than {0} events", n),
  rows: (n) => msg("more than {0} embedded trace requests", n), bytes: (n) => msg("more than {0} bytes of JSON", n), chars: (n) => msg("the link would be longer than {0} characters", n),
};
const SHARE_SUMMARY_KEYS = ['ttft95', 'hit', 'perHour', 'perReq', 'peak', 'okShare', 'need', 'tpot95'];
function cmdShare(pos, opt) {
  if (!pos[0]) die(msg("Supply a scenario file, e.g. node cli.js share scenarios/gateway.json"), missing('scenario'));
  let base = null;
  if (opt.base != null) {
    base = shareLink.checkBase(opt.base);
    if (base == null) die(msg("--base needs an absolute http(s) address without credentials, query or fragment, e.g. https://tools.example/drylay/. Got \"{0}\".", opt.base));
  }
  const { g, warn } = loadMeasured(pos[0], { noTraces: true });
  if (opt.out) opt.protectedReportInputs = [{ file: pos[0], id: identity(pos[0]) }];
  if (base == null) {
    const edition = currentEdition();
    if (!edition.offlineShareBase) die(msg("The edition {0} has no web address for links. Name the address of its editor page with --base, e.g. --base https://tools.example/drylay/, or send the scenario file.", edition.editionId));
    base = edition.offlineShareBase;
  }
  const setA = opt.set || [], setB = opt['set-b'] || [];
  const gA = setA.length ? withSets(g, setA, '--set', { warnings: warn }) : g;
  const gB = setB.length ? withSets(g, setA.concat(setB), () => { try { V.withSets(g, setA); return '--set-b'; } catch (e) { return '--set'; } }, { warnings: warn }) : null;
  const hasTraceRateA = gA.nodes.some((n) => n.traceRate != null);
  const doc = T.exportScenario(hasTraceRateA ? g : gA);
  if (setB.length || hasTraceRateA) {
    const ab = {};
    if (hasTraceRateA && setA.length) ab.setA = setA;
    if (setB.length) ab.setB = setB;
    const hasTraceFiles = g.nodes.some((n) => typeof n.traceFile === 'string' || typeof n.trace === 'string');
    if (setB.length && !hasTraceFiles) {
      const pl = plan(gA, {}), o = { duration: pl.duration, warmup: pl.warmup, seed: 7, seeds: 5 };
      const rA = runSeeds(gA, o), rB = runSeeds(gB, o);
      const pick = (r) => ({ ...Object.fromEntries(SHARE_SUMMARY_KEYS.filter((k) => r.mean[k] != null).map((k) => [k, +r.mean[k].toPrecision(5)])), ...(r.needAtLeast ? { needAtLeast: true } : {}) });
      ab.summary = { a: pick(rA), b: pick(rB), duration: pl.duration, warmup: pl.warmup, seeds: o.seeds };
    }
    doc.ab = ab;
  }
  let made;
  try { made = shareLink.link(doc, base); } catch (e) {
    if (!(e instanceof shareLink.ShareError)) throw e;
    die(msg("{0} is too large for a link: {1}. Send the JSON file instead.", pos[0], TOO_LARGE[e.reason](e.limit)));
  }
  const notes = unique(warn);
  for (const t of made.traceFiles) notes.push(msg("Client \"{0}\" replays the trace file {1}. The link carries only its path, so the browser cannot replay it. To share the requests, embed them in the scenario as a trace array.", t.node.name, t.path));
  if (made.embedded) notes.push(msg("The link carries {0} embedded trace requests. Anyone with the link can read them.", made.embedded));
  // A link made in Russian opens the editor in Russian; English is the default and needs no query. --base has none.
  const url = new URL(made.href);
  if (locale.lang === 'ru') url.searchParams.set('lang', 'ru');
  if (url.href.length > 8000) notes.push(msg("If a chat cuts off this link, send the JSON file instead."));
  for (const n of notes) console.error(n);
  return url.href;
}

function bundledSkillInfo() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const name = String(pkg.name).replace(/^@[^/]+\//, '');
  return { name, version: pkg.version, src: path.join(__dirname, '.claude', 'skills', name, 'SKILL.md') };
}
function cmdSkill(pos, opt) {
  if (pos[0] !== 'install') die(msg("Commands: skill install [--force]"));
  const { name, src } = bundledSkillInfo();
  const bytes = fs.readFileSync(src);
  const targets = [
    path.join('.claude', 'skills', name, 'SKILL.md'),
    path.join('.agents', 'skills', name, 'SKILL.md'),
  ];
  const plan = [];
  for (const rel of targets) {
    const parts = rel.split(path.sep);
    for (let i = 1; i < parts.length; i++) {
      const dirRel = parts.slice(0, i).join(path.sep), dirAbs = path.resolve(dirRel);
      let dstat = null;
      try { dstat = fs.lstatSync(dirAbs); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (dstat && (!dstat.isDirectory() || dstat.isSymbolicLink())) die(msg("{0} is not a regular file. Remove it first, then run skill install again.", dirRel));
    }
    const abs = path.resolve(rel);
    let stat = null;
    try { stat = fs.lstatSync(abs); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!stat) { plan.push({ rel, abs, action: 'create' }); continue; }
    if (!stat.isFile()) die(msg("{0} is not a regular file. Remove it first, then run skill install again.", rel));
    if (fs.readFileSync(abs).equals(bytes)) { plan.push({ rel, abs, action: 'skip' }); continue; }
    if (!opt.force) die(msg("{0} already exists and differs from this package. Pass --force to overwrite it.", rel));
    plan.push({ rel, abs, action: 'replace' });
  }
  const written = [];
  for (const item of plan) {
    if (item.action === 'skip') continue;
    fs.mkdirSync(path.dirname(item.abs), { recursive: true });
    if (item.action === 'create') {
      if (!createDocument(item.abs, bytes)) die(msg("{0} already exists and differs from this package. Pass --force to overwrite it.", item.rel));
    } else replaceDocument(item.abs, bytes);
    written.push(item.rel);
  }
  if (!written.length) return msg("Agent skill ({0}) is already up to date: {1}", name, targets.join(', '));
  return msg("Installed agent skill ({0}): {1}", name, written.join(', '));
}

// What each event action does, for the scenario format; the node types it changes come from the catalog (eventTypes)
const EVENT_DOES = {
  kill: msg("takes the node down, and the requests it is serving fail. A client stops sending new requests; requests it already sent may still finish"),
  restore: msg("brings a killed node back. An LLM node loads its model again for its warmup time"),
  slow: msg("runs the node at one-third speed"),
  unslow: msg("returns a slowed node to normal speed"),
  flush: msg("clears the node's prompt cache"),
  spike: msg("triples the client's request rate for `sec` seconds, 30 by default. A client that replays a traffic trace is unaffected"),
  bust: msg("puts a timestamp at the start of every prompt of the client, so its requests get no prompt-cache hits on LLM nodes or external APIs"),
  unbust: msg("removes the timestamp that bust added"),
  bloat: msg("adds 20,000 shared tokens to every prompt of the client, as if every scenario were pasted into it"),
  unbloat: msg("removes the tokens that bloat added"),
};
const eventTypes = (k) => (T.EVENT_ACTION[k] ? Object.keys(T.TYPES).filter((t) => T.TYPES[t].actions.includes(T.EVENT_ACTION[k])).map((t) => '`' + t + '`').join(', ') : msg("any node"));
function bundledSkill() {
  const { version, src } = bundledSkillInfo();
  if (!fs.existsSync(src)) return null;
  return { version, sha256: crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex') };
}
// Каталог для schema --json: те же таблицы команд, нод и метрик, по которым CLI проверяет ввод, с подписями на языке вывода
const catalog = () => ({
  operations: OPERATIONS, types: T.TYPES, skill: bundledSkill(),
  metrics: METRICS.map((m) => ({ ...m, label: M[m.key][0], ...(NOTE[m.key] ? { note: NOTE[m.key] } : {}) })),
  conditions: { syntax: 'metric<=value,metric>=value', operators: ['<=', '>=', '<', '>'], metrics: METRICS.filter((m) => m.slo).map((m) => m.key),
    notes: {
      every_seed: msg("Each condition must hold on every seed. Write a percentage metric in percent (99.5) or as a share (0.995): a value above 1 is read as percent"),
      mean: msg("Each condition checks the mean over seeds for each variant. Write a percentage metric in percent (99.5) or as a share (0.995): a value above 1 is read as percent"),
      every_seed_required_load: msg("Each condition must hold on every seed of variant B at every required load. Write a percentage metric in percent (99.5) or as a share (0.995): a value above 1 is read as percent"),
    } },
  messages: { out: OUT.description, unknown: (topic) => msg("Unknown topic \"{0}\".", topic),
    hint: msg("Ask for one of the close topics, or run schema --json for every topic: command.<id>, node.<type> or metric.<key>.") },
});
function cmdSchema(pos, opt) {
  if (opt.topic != null && !opt.json) die(msg("--topic needs --json, e.g. node cli.js schema --json --topic node.llm"));
  if (opt.json) {
    const answer = describe(opt.topic, catalog(), currentEdition());
    if (answer.error) throw new Fail(answer.error.message + ' ' + answer.error.hint, JSON.stringify(answer, null, 1));
    return JSON.stringify(answer, null, 1);
  }
  const L = [msg("# drylay scenario format"), '', msg("A scenario is a JSON object with `{ dir, cfg, events?, nodes, edges }`. Both the browser JSON export and the CLI use this format."), '',
    msg("- `dir`: `h` for left-to-right flow, `v` for top-to-bottom flow. Nodes call their targets in y order for `h`, x order for `v`."),
    msg("- `basis`: evidence behind the numbers, either `assumed`, `calibrated` or `validated`. Use `calibrate --apply` and `backtest --mark` for the latter two."),
    msg("- `cfg.thr`: target peak utilization for sizing, in percent."),
    msg("- `cfg.traceClock`: time origin for file-backed traffic traces. With `shared`, traces share a clock. The earliest timestamp across all files becomes zero, preserving offsets between clients. With `per-file` or no setting, each file starts at its own first request. Default duration extends to the final request on the selected timeline. The `traffic` multiplier scales that timeline."),
    msg("- `nodes[]`: `{ id, type, name, x, y, p }`. A source can specify a `trace` file path (CLI) or an embedded array of requests (CLI and browser)."),
    msg("- `edges[]`: `{ from, to }`, using node IDs. The loader drops cycles, calls to sources, and calls from LLM nodes or external APIs."),
    msg("- `events[]`: `{ t, do, node, sec? }`. Schedule failures with `t` in seconds from the start of measurement and `node` as a name or ID. An action on a node type outside its list changes nothing and is reported as a warning. Actions:"),
    ...Object.keys(T.EVENTS).map((k) => `  - \`${k}\` (${eventTypes(k)}): ${EVENT_DOES[k]}.`), '',
    msg("## Traffic traces"), '', msg("Embedded rows use `{ t, prompt, out, prefix?, shared?, session? }`. The time `t` is seconds from scenario start. Use positive input/output token counts, a nonnegative shared-token count, and string or numeric IDs. Requests are replayed in time order, preserving the order of ties. An empty array produces no requests. An invalid row prevents the scenario from loading."), '', msg("File-backed traces accept JSONL or a JSON array. The CLI reports and skips invalid data rows if other rows can be replayed. Invalid JSON or a file containing only invalid rows fails to load."), msg("One request per line. Supply `t` in seconds or `ts`/`timestamp` in ISO or epoch format, and token counts in `prompt_tokens` and `completion_tokens`."),
    msg("Optional: `prefix` (system prompt ID), `shared` (number of leading prompt tokens common to requests with this prefix, regardless of cache hits) and `session` (conversation ID for cached session context). The [replica-prefix-cache case](../cases/replica-prefix-cache/README.md) shows how changing the number of replicas affects cache hits."), '', msg("## Node types"), ''];
  for (const [t, d] of Object.entries(T.TYPES)) {
    L.push(`### ${t} — ${d.label}`, '', table([msg("Parameter"), msg("Description"), msg("Default"), msg("Allowed values")],
      d.fields.map((f) => ['`' + f.k + '`', f.label, f.ref !== undefined ? msg("none") : String(f.def), f.ref !== undefined ? msg("ID of a node this one calls") : f.bool ? 'true | false' : f.options ? f.options.map((o) => '`' + o[0] + '` — ' + o[1]).join('; ') : msg("min {0}", f.min != null ? f.min : 0) + (f.max != null ? msg(" max {0}", f.max) : '')])), '');
  }
  L.push(msg("## Cases"), '', msg("Each `cases/<name>/` directory contains `scenario.json`, `README.md` and `case.json`:"), '',
    msg("- `title`, `question`, `answer`: the question under test and the author's conclusion."),
    msg("- `translations`: optional per-language dictionaries mapping authored display strings to translations for case titles, questions, answers, variant labels and claims."),
    '- `run`: `{ duration, seeds, warmup, seed }`.',
    msg("- `variants`: `{ a: { label, set[], events[] }, b: { ... } }`. Use the same syntax as `--set` and `--event`. Variant B is optional."),
    msg("- `claims[]`: `{ metric, on, min?, max?, text }`. Set `on` to `a`, `b`, `ratio` (B/A) or `diff` (B − A). Use fractions for shares, e.g. 0.99 for 99 %."),
    msg("- `reviewSlo` sets the initial A/B targets in the editor and in `review --demo`. It is optional outside the demo. Use `--slo` syntax, e.g. `hit>=70,okShare>=99`. A case can reproduce a failure and pass its `claims` while B misses these targets."),
    msg("- `golden`: reference values and tolerances, generated by `case record`."),
    msg("- `calibration`: `{ obs, node }` and `observed` point to files in the case directory that substantiate `calibrated` and `validated` evidence."), '');
  L.push(msg("## Backtest observations"), '', msg("JSON object: `{ duration?, metrics?, replicas? }`. See `examples/observed-replicas.json`."), '',
    msg("- `metrics`: aggregate metrics for the measurement window. See the Metrics section for keys. Shares can be expressed as percentages."),
    msg("- `replicas`: `{ intervalSeconds, windows }` for LLM replica load across consecutive equal windows after warmup. Each `windows[]` maps LLM node IDs to average in-flight requests: occupied slot-seconds divided by the full window duration. Idle, sleeping and unavailable time counts in the denominator. Queued requests do not occupy slots. Only listed nodes are compared."),
    msg("- `intervalSeconds` must be a positive multiple of the 0.01 s simulation step. Windows must be nonempty, loads nonnegative, and IDs must refer to LLM nodes. Windows set the total measurement duration. Any `duration` or `--duration` must match that total."),
    msg("- Windows run consecutively once per seed, preserving queues, caches and timers. Average simulated load across seeds before comparing with observations. Window error is the sum of absolute deviations divided by total observed load. When observed load is zero, deviations are in requests. The window passes only if simulated replicas are also idle."),
    msg("- The 15 % and 30 % thresholds apply to the worst window and aggregate metrics. `--mark` sets validated evidence after calibration only if all windows and metrics agree. `case check` verifies `validated` against the same windows in the `observed` file."), '');
  L.push(msg("## Early spillover with affinity routing"), '', msg("An `affinity` router keeps each prefix or session on the same node to reuse cached prompt tokens. Ordinary `spill` redirects work when that node is saturated. Early spillover redirects it sooner if its load is sufficiently higher than a peer's. Enable it with `spill` set to true and both thresholds above zero. The defaults `spillGap` = 0 and `spillRatio` = 0 preserve routing and random-number sequences in existing scenarios."), '',
    msg("- `spillGap`, in requests: minimum difference between the assigned node and its peer."),
    msg("- `spillRatio`: minimum ratio of assigned-node load to peer load. If peer load is zero, its load times the ratio is zero, leaving the gap threshold to decide."),
    msg("- Load counts active, queued interactive and in-transit requests, as in the `least` strategy. It excludes the batch queue."),
    msg("- The peer is the least-loaded ready LLM node with the same `maxSeqs`. Unavailable, sleeping or warming nodes, nodes with different slot counts, and external APIs are excluded. With no eligible peer, the assigned node keeps the request."),
    msg("- Both thresholds must be strictly exceeded. With thresholds of 4 and 1.2, loads of 7/2 trigger spillover, while 6/2 and 30/25 keep the request on the assigned node. Ordinary `spill` still handles saturation."), '',
    msg("Spillover can reduce queueing and TTFT on the busy node at the cost of a cache miss on the peer. Compare both effects on the same traffic and seeds:"), '',
    '```bash', documentName() + ' compare scenarios/gateway.json --set-b "@router.spillGap=4" --set-b "@router.spillRatio=1.2"', '```', '',
    msg("Compare TTFT p95 and the share of prompt tokens served from cache."), '');
  L.push(msg("## Metrics"), '', table([msg("Key"), msg("Description")], KEYS.map((k) => ['`' + k + '`', M[k][0] + (NOTE[k] ? ': ' + NOTE[k] : '')])), '',
    msg("Break-even is available per seed in `run --json` as `runs[].even` = `{ u, apiCall, ownCall, apiName, nApi }`. It is a pool-wide estimate. `u` is the utilization above which the LLM pool is cheaper than the external API. `ownCall` estimates cost per call on your pool and `apiCall` prices those tokens on the API. The first external API in `nodes[]` supplies prices. Its name is `apiName`, and `nApi` counts the APIs on the graph. The estimate assumes the provider would cache the same fraction of the prompt and charge `priceCached` for those tokens. Missing external API, no calls on your nodes, zero prices, or active `priceCacheWrite` (`priceCacheWrite > 0` with `cacheTtl > 0`) give `even` = null. `run --format agent-v1` gives the mean over seeds as `result.even`, null when a seed has none, and the `run` report prints it in one line. No SLO or `--metrics` selector is available for break-even."), '',
    msg("## Command-line overrides"), '', msg("- `--set \"node.parameter=value\"`: select a node by name, ID, wildcard (`LLM-*`) or type (`@llm`, `@source`, `@router`)."),
    msg("- `--set \"traffic=1.5\"`: scale traffic from all sources."), msg("- `--set \"pool:@llm=6\"`: resize the pool to six nodes by cloning the first node or removing extra nodes."), msg("- `--set \"cfg.thr=80\"`: set the target peak utilization for sizing."));
  return L.join('\n');
}
// init writes a new file with -o and replaces one only with --force: a repeated init keeps an edited scenario.
function cmdInit(pos, opt) {
  const name = pos[0]; if (!['platform', 'gateway', 'rag', 'agent', 'day'].includes(name)) die(msg("Templates: platform, gateway, rag, agent, day. Example: node cli.js init platform -o my.json"));
  if (opt.force && !opt.out) die(msg("--force replaces the file named by -o. Add -o <file>, or drop --force to print the template."));
  if (opt.out && !opt.force) opt.newFile = msg("{0} already exists. Choose another file name, or add --force to replace it with the template.", opt.out);
  return dumpScenario(T.template(name, 'h'));
}
// Problems of each primary / standby router, for check and run: a role unset, a role that names no destination of the
// router, both roles on one node, destinations that get no traffic. → [{node, message}]
function standbyProblems(g) {
  const out = [];
  for (const n of g.nodes) {
    if (kindOf(n.type) !== 'router' || n.p.strategy !== 'standby') continue;
    const add = (message) => out.push({ node: n, message });
    const dest = g.edges.filter((e) => e.from === n.id).map((e) => e.to), byId = (id) => g.nodes.find((m) => m.id === id);
    for (const [k, role] of [['primary', msg("primary")], ['standby', msg("standby")]]) {
      const v = n.p[k];
      if (v === '') add(msg("Router \"{0}\" has no {1} destination. Select one of its destinations.", n.name, role));
      else if (!dest.includes(v)) add(msg("Router \"{0}\": the {1} destination \"{2}\" is not a destination of this router. Requests will not go there.", n.name, role, byId(v) ? byId(v).name : v));
    }
    if (n.p.primary !== '' && n.p.primary === n.p.standby) add(msg("Router \"{0}\" names the same node as primary and standby. Nothing takes over when it goes down.", n.name));
    const unused = dest.filter((id) => id !== n.p.primary && id !== n.p.standby);
    if (unused.length) add(msg("Router \"{0}\": {1} get no traffic with primary / standby routing.", n.name, unused.map((id) => quote(byId(id).name)).join(', ')));
  }
  return out;
}
// found — замечания проверки с кодом для agent-v1, в том же порядке, что и строки отчёта
function cmdCheck(pos, opt, agent) {
  if (!pos[0]) die(msg("Supply a scenario file"), missing('scenario'));
  const { g, warn, diagnostics } = checkScenario(pos[0]); const out = [msg("# Check: {0}", pos[0]), '', msg("Nodes: {0}. Edges: {1}. Events: {2}.", g.nodes.length, g.edges.length, (g.events || []).length)];
  const found = [], note = (code, message, nodes) => { warn.push(message); found.push({ code, ...(nodes ? { nodeIds: nodes.map((n) => n.id) } : {}), message }); };
  const src = g.nodes.filter((n) => kindOf(n.type) === 'source'); if (!src.length) note('no-clients', msg("No clients. The scenario will generate no requests."));
  const seen = new Set(src.map((n) => n.id)), st = [...seen];
  while (st.length) { const c = st.pop(); for (const e of g.edges) if (e.from === c && !seen.has(e.to)) { seen.add(e.to); st.push(e.to); } }
  const dead = g.nodes.filter((n) => !seen.has(n.id)); if (dead.length) note('unreachable', msg("Traffic cannot reach these nodes: ") + dead.map((n) => quote(n.name)).join(', ') + '.', dead);
  for (const n of g.nodes) if (!T.TERMINAL(n.type) && kindOf(n.type) !== 'source' && kindOf(n.type) !== 'service' && !g.edges.some((e) => e.from === n.id)) note('no-upstream', msg("Node \"{0}\" has no outgoing calls.", n.name) + (n.type === 'cache' || n.type === 'classifier' ? msg(" A miss will fail with no upstream.") : msg(" Requests will fail with no upstream.")), [n]);
  for (const n of g.nodes) { const out = g.edges.filter((e) => e.from === n.id); if (kindOf(n.type) === 'agent' && out.length && out.every((e) => { const x = g.nodes.find((m) => m.id === e.to); return !!x && !!T.TYPES[x.type] && T.TYPES[x.type].role === 'tool'; })) note('agent-without-model', msg("Agent \"{0}\" calls only tools and has no model to call. Requests will fail with no upstream.", n.name), [n]); }
  for (const n of src) if (!g.edges.some((e) => e.from === n.id)) note('client-unconnected', msg("Client \"{0}\" has no connections.", n.name), [n]);
  for (const n of g.nodes) {                  // каскад зовёт только крайние выходы по порядку на схеме; средние — запас на случай падения крайних
    if (kindOf(n.type) !== 'router' || n.p.strategy !== 'cascade') continue;
    const sim = new Sim(g), ks = sim.kids(n.id).map((e) => sim.node(e.to)); if (ks.length <= 2) continue;
    const mid = ks.slice(1, -1).map((x) => quote(x.name)).join(', ');
    note('cascade-middle', msg("Cascade \"{0}\" has {1} outputs. The small model is \"{2}\" and the large model is \"{3}\" in diagram order ({4}). The middle outputs ({5}) only receive traffic when an endpoint goes down. Keep two outputs or attach the middle nodes to another router.", n.name, ks.length, ks[0].name, ks[ks.length - 1].name, g.dir === 'v' ? msg("left to right") : msg("top to bottom"), mid), [n]);
  }
  for (const x of standbyProblems(g)) note('standby-roles', x.message, [x.node]);
  for (const x of serialWarning(g)) note('serial-llm', x.message, x.callers);
  for (const n of src) if (Array.isArray(n.trace)) {
    const label = n.traceFile || msg("embedded trace");
    if (n.trace.length) out.push(msg("Client \"{0}\": {1}, requests: {2}, last arrival: {3} s.", n.name, label, n.trace.length, n.trace[n.trace.length - 1].t));
    else out.push(msg("Client \"{0}\": {1} contains no requests.", n.name, label));
  }
  out.push('', warn.length ? warn.map((w) => '- ' + w).join('\n') : msg("No issues found."));
  if (agent) {
    const traces = src.filter((n) => Array.isArray(n.trace)).map((n) => ({ node: n.id, source: n.traceFile ? 'file' : 'embedded', requests: n.trace.length, lastArrival: n.trace.length ? n.trace[n.trace.length - 1].t : null }));
    const document = diagnostics.map(({ severity, ...d }) => d);
    return { status: 'ok', basis: basisOf(g), warnings: warn, detail: { report: out.join('\n') },
      result: { nodes: g.nodes.length, edges: g.edges.length, events: (g.events || []).length, diagnostics: [...document, ...found], traces }, recipe: {} };
  }
  return out.join('\n');
}

const help = () => renderHelp(OPERATIONS, GLOBAL, LANGUAGE);

function cmdReview(pos, opt, agent) {
  const helpers = {
    dur, edition: currentEdition(),
    parseEvents: (list) => parseEvents(list, { strict: true }),
    withSets: (g, sets, field, warnings) => withSets(g, sets, field, { strict: true, warnings }),
  };
  const result = local(() => require('./cli/review.js').command(pos, opt, agent, helpers), '--slo');
  exitCode = result.exit;
  return result.out;
}

const CMDS = { case: cmdCase, skill: cmdSkill, run: cmdRun, compare: cmdCompare, sweep: cmdSweep, capacity: cmdCapacity, review: cmdReview, calibrate: cmdCalibrate, backtest: cmdBacktest, share: cmdShare, schema: cmdSchema, init: cmdInit, check: cmdCheck };

/* ---------- --format agent-v1 ---------- */
// Явная пара --format agent-v1 включает ответ одним JSON и для ошибок. Сначала без чтения файлов отказываем командам,
// которые пишут или не отвечают в этом формате, -o и другим форматам; затем команда считает, а ответ получает рецепт
// с отпечатками прочитанных байтов. Отчёт пишется только по --report-file и никогда поверх входа, в том числе по
// символической или жёсткой ссылке на него
// Флаги, которые принимает только agent-v1, — у всех команд; каждая команда принимает лишь свои из них
const agentFlags = (o) => (o.agent && o.agent.flags ? o.agent.flags.map((f) => f.key) : []);
const AGENT_KEYS = [...new Set(OPERATIONS.flatMap(agentFlags))];
const identity = (file) => { try { const st = fs.statSync(file); return { dev: st.dev, ino: st.ino }; } catch (e) { return null; } };
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
// The names a path stands for: as written and after its links, a missing last part within its real directory
function placesOf(file) {
  const abs = path.resolve(file); let real;
  try { real = fs.realpathSync(abs); } catch (e) { try { real = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch (_) { real = abs; } }
  return [abs, real];
}
// files = [{file, id?}]: an input path stays reserved even when an editor has since saved a new file under it, and so
// does every link to the bytes that were read (id) or to the file there now. place is the report path or the destination
// a write resolved it to, target the identity of the file there
function collidesWithInput(files, place, target = identity(place)) {
  const places = new Set(placesOf(place));
  return files.some((f) => placesOf(f.file).some((p) => places.has(p)) || (target && (sameFile(target, f.id) || sameFile(target, identity(f.file)))));
}
function refuseCollision(report, files, place = report, target = identity(place)) {
  if (collidesWithInput(files, place, target))
    die(msg("The report file {0} is an input of this call. Name a new file.", report), { code: 'report_collision', field: '--report-file' });
}

function checkEvidenceOutput(file, inputs, place = file, stat = identity(place)) {
  if (collidesWithInput(inputs, place, stat))
    die(msg("The output {0} is also an input file. Choose another output path.", file));
}

// Reserve native observations for the entire command. A backtest report must also stay separate
// from the scenario it describes. Check both destinations before allowing an in-place mark.
function readEvidence(opt, isNative, backtestScenario) {
  if (!opt.apply && !opt.mark && !opt.out) return readJSON(opt.obs);
  const measurement = { file: opt.obs };
  const doc = readJSON(opt.obs, { role: 'input' }, (id) => { measurement.id = id; });
  if (!isNative(doc)) return doc;
  opt.protectedObservations = [measurement];
  opt.protectedReportInputs = backtestScenario
    ? [measurement, { file: backtestScenario, id: identity(backtestScenario) }] : [measurement];
  if (opt.out) checkEvidenceOutput(opt.out, opt.protectedReportInputs);
  if (opt.mark) checkEvidenceOutput(backtestScenario, opt.protectedObservations);
  if (opt.apply && !opt.out) checkEvidenceOutput(opt.apply, opt.protectedObservations);
  return doc;
}

// Recheck the resolved destination at publication, including the inode of a hard-linked target.
function writeOutput(file, bytes, inputs) {
  if (!inputs) return replaceDocument(file, bytes);
  publishReport(file, bytes, (place, stat) => checkEvidenceOutput(file, inputs, place, stat));
}
function agentMain(argv) {
  let operation = argv[0] === undefined || isFlag(argv[0]) ? null : argv[0];
  const inputs = [];
  track(inputs);
  try {
    if (operation == null) die(msg("Name a command before --format agent-v1."), { code: 'missing_command', field: 'command' });
    const cmd = operation, names = OPERATIONS.map((o) => o.name);
    const unknown = (name) => die(msg("Unknown command \"{0}\".", name), { code: 'unknown_command', field: 'command', near: near(name, names) });
    if (!CMDS[cmd] && cmd !== 'help') unknown(cmd);
    const { pos, opt, seen, where } = parseArgs(argv.slice(1), cmd, AGENT_KEYS);
    const name = cmd === 'case' || cmd === 'skill' ? (pos[0] == null ? cmd : cmd + ' ' + pos[0]) : cmd, op = OPERATIONS.find((o) => o.name === name);
    if (!op) { operation = name; unknown(name); }
    operation = op.id;
    const writer = op.writes.some((w) => w.always) ? op.name : (['apply', 'mark'].find((k) => seen.includes(k)) || '').replace(/^(?=.)/, '--');
    if (writer) die(msg("--format agent-v1 never changes files, and {0} writes them.", writer), { code: 'write_refused', field: writer === op.name ? 'command' : writer });
    if (seen.includes('out')) die(msg("--format agent-v1 answers on standard output and does not take -o."), { code: 'output_conflict', field: '-o' });
    const other = ['json', 'csv'].find((k) => seen.includes(k));
    if (other) die(msg("--format agent-v1 cannot be combined with --{0}.", other), { code: 'format_conflict', field: '--' + other });
    const format = argv.find((a, i) => i > 0 && argv[i - 1] === '--format' && a !== agentFormat.FORMAT);
    if (format !== undefined) die(msg("--format accepts only agent-v1, got \"{0}\".", format), { code: 'format_conflict', field: '--format' });
    if (seen.includes('help')) die(msg("--format agent-v1 does not answer --help. Run node cli.js schema --json."), { code: 'unsupported_format', field: '--help' });
    if (!op.agent) die(msg("{0} does not answer in agent-v1.", op.name), { code: 'unsupported_format', field: '--format' });
    if (op.agent.available === false) die(msg("{0} does not answer in agent-v1 yet.", op.name) + ' ' + op.agent.reason, { code: 'unsupported_format', field: '--format' });
    const own = agentFlags(op), stray = seen.find((k) => AGENT_KEYS.includes(k) && !own.includes(k));
    if (stray) die(msg("Flag --{0} does not apply to {1}. Supported commands: {2}", stray, name, OPERATIONS.filter((o) => agentFlags(o).includes(stray)).map((o) => o.name).join(', ')), { code: 'flag_not_applicable', field: '--' + stray });
    checkFlags(name, seen, own);
    const report = opt['report-file'];
    // Аргументы, которые называют входы: файлы сценариев, а у case run — каталог кейса (в том числе поставляемый)
    const named = cmd === 'case' ? [[where[1], caseDirectory(pos[1] || '')]] : pos.map((f, i) => [where[i], f]);
    if (cmd === 'review' && opt.spec != null) named.push([argv.indexOf('--spec'), opt.spec]);
    const files = new Map(named.filter(([i, f]) => i != null && f).map(([i, f]) => [i + 1, path.resolve(f)]));
    if (report != null) refuseCollision(report, [...files.values()].map((file) => ({ file })));
    const outcome = CMDS[cmd](pos, opt, true);
    const reports = new Set(argv.flatMap((a, i) => (i > 0 && argv[i - 1] === '--report-file' ? [i] : [])));
    const recipe = makeRecipe({ ...outcome.recipe, operation, argv, files, reports, inputs, edition: currentEdition(), version: VERSION, basis: outcome.basis });
    const answer = agentFormat.formatOutcome(operation, outcome, recipe);
    if (report != null) {
      // The check is of the destination the write resolved, so a link changed meanwhile cannot lead it to an input
      try { publishReport(report, JSON.stringify({ ...answer, detail: outcome.detail }, null, 1) + '\n', (place, stat) => refuseCollision(report, inputs, place, stat)); } catch (e) {
        if (e instanceof Fail) throw e;
        die(msg("Could not write the report {0}: {1}", report, e.code || e.message), { code: 'report_unwritable', field: '--report-file' });
      }
    }
    return JSON.stringify(answer, null, operation === 'review' ? 0 : 1);
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
    throw new Fail(e.message, JSON.stringify(agentFormat.formatError(operation, e.info, e.message), null, operation === 'review' ? 0 : 1), e.info);
  } finally { track(null); }
}

const VERSION_FLAGS = ['--version', '-v'];
function main(argv) {
  if (agentFormat.requested(argv)) return agentMain(argv);
  if (argv.length === 1 && VERSION_FLAGS.includes(argv[0])) return VERSION;
  const asked = ['help', HELP_FLAG.flag, HELP_FLAG.alias].includes(argv[0]), cmd = argv[0] === undefined || asked ? 'help' : argv[0];
  if (!asked && cmd !== 'help' && !CMDS[cmd]) die(msg("Unknown command \"{0}\".\n\n{1}", cmd, help()));
  const { pos, opt, seen } = parseArgs(argv.slice(1), cmd);
  checkFlags(cmd === 'case' || cmd === 'skill' ? cmd + ' ' + pos[0] : cmd, seen);   // сначала флаги: неприменимый — ошибка и рядом с --help
  const explainReview = (opt.help && cmd === 'review') || (cmd === 'help' && pos.length === 1 && pos[0] === 'review');
  const out = explainReview ? renderReviewHelp(OPERATIONS.find((op) => op.name === 'review'), GLOBAL)
    : cmd === 'help' || opt.help ? help() : CMDS[cmd](pos, opt);
  if (opt.out && opt.newFile) { if (!createDocument(opt.out, out + '\n')) die(opt.newFile); return msg("Wrote {0}", opt.out); }
  if (opt.out) { writeOutput(opt.out, out + '\n', opt.protectedReportInputs); return msg("Wrote {0}", opt.out); }
  return out;
}
if (require.main === module) {
  try { console.log(main(process.argv.slice(hasLanguageOption ? 4 : 2))); process.exitCode = exitCode; }
  catch (e) {
    if (!(e instanceof Fail)) throw e;
    console.error(msg("Error:") + " " + e.message);
    if (e.stdout == null) process.exit(2);
    console.log(e.stdout); process.exitCode = 2;
  }
}
module.exports = { main, loadScenario, applySet, runSeeds, linfit, compareMetric, csvLine, lastExit: () => exitCode, resetExit: () => { exitCode = 0; } };
