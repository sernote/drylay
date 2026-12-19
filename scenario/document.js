// The scenario document: import, export, field values, edge and event rules. Field values follow the catalog
// passed to createScenarioTools; the rules that do not depend on it are shared. Independent of the DOM.
const i18n = require('../i18n.js');
const { clamp, DEFAULT_ACTIONS } = require('../core/registry.js');
const typeText = i18n.t;
let idSeq = 1;
const newId = (p) => p + Date.now().toString(36) + (idSeq++);

/* ---------- события сценария: {t, do, node, sec?} ---------- */
const EVENTS = {
  __proto__: null,
  kill: (e) => ['kill'], restore: (e) => ['restore'], slow: (e) => ['setSlow', true], unslow: (e) => ['setSlow', false],
  flush: (e) => ['flush'], spike: (e) => ['spike', e.sec > 0 ? e.sec : 30],
  bust: (e) => ['flag', ['bust', true]], unbust: (e) => ['flag', ['bust', false]], bloat: (e) => ['flag', ['bloat', true]], unbloat: (e) => ['flag', ['bloat', false]],
};
// The node an event targets: the node with that ID, else the first node with that name, else undefined.
const eventTarget = (g, e) => g.nodes.find((x) => x.id === e.node) || g.nodes.find((x) => x.name === e.node);
function planOf(g, extra) {                 // события сценария → план для движка
  const out = [];
  for (const e of (g.events || []).concat(extra || [])) {
    if (!e || typeof e.do !== 'string' || !EVENTS[e.do] || !isFinite(+e.t)) continue;
    const n = eventTarget(g, e);
    if (!n) continue;
    const [m, a] = EVENTS[e.do](e); out.push({ t: +e.t, m, id: n.id, a });
  }
  return out.sort((a, b) => a.t - b.t);
}

/* ---------- основание чисел: на что опираются параметры сценария ---------- */
const BASIS = {
  __proto__: null,
  get assumed() { return typeText('assumed', 'условно'); },
  get calibrated() { return typeText('calibrated', 'откалибровано'); },
  get validated() { return typeText('validated', 'сверено с фактом'); },
};
const BASIS_HINT = {
  get assumed() { return typeText('Parameters are estimates. Use them to compare variants. Absolute values need measurements', 'Параметры условные: сравнивать варианты можно, абсолютным числам верить нельзя'); },
  get calibrated() { return typeText('Node parameters were fitted to measurements. Predictions still need a backtest against observed traffic', 'Нода подогнана по замерам, но модель не сверена с фактом: числа ориентировочные'); },
  get validated() { return typeText('Checked against observed traffic; predictions apply only to the compared metrics under the measured conditions', 'Модель проверена на реальном трафике; абсолютным числам можно доверять только по проверенным метрикам и в измеренных условиях'); },
};

const TRACE_CLOCK = ['shared', 'per-file'];   // cfg.traceClock: общие часы у всех записей или свой ноль у каждой

/* ---------- проверка и нормализация ---------- */
function traceNumber(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}

// Return a normalized row, or a localized explanation. Embedded traces use scenario time;
// file timestamps can precede the epoch and are rebased by the CLI after sorting.
function normalizeTraceRow(row, fileClock = false) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return typeText('expected a request object', 'нужен объект запроса');
  const t = traceNumber(row.t), prompt = traceNumber(row.prompt), out = traceNumber(row.out);
  if (!Number.isFinite(t)) return typeText('t must be a valid time in seconds', 't должно задавать время в секундах');
  if (!fileClock && t < 0) return typeText('t must be at least zero seconds from scenario start', 't должно быть не меньше нуля секунд от начала сценария');
  if (!Number.isFinite(prompt) || !(prompt > 0)) return typeText('prompt must be a positive token count', 'prompt должно задавать положительное число токенов');
  if (!Number.isFinite(out) || !(out > 0)) return typeText('out must be a positive token count', 'out должно задавать положительное число токенов');
  const normalized = { ...row, t, prompt, out };
  if (row.shared != null) {
    normalized.shared = traceNumber(row.shared);
    if (!Number.isFinite(normalized.shared) || normalized.shared < 0) return typeText('shared must be a nonnegative token count', 'shared должно задавать неотрицательное число токенов');
  }
  for (const id of ['prefix', 'session']) {
    const v = row[id];
    if (v != null && typeof v !== 'string' && !Number.isFinite(v)) return typeText(`${id} must be a string or a numeric ID`, `${id} должно быть строкой или числовым идентификатором`);
  }
  return normalized;
}

function sourceTrace(value, node) {
  if (typeof value === 'string' && value.trim()) return value;
  if (!Array.isArray(value)) throw new Error(typeText(`Node "${node}": trace must be a file path or an array of requests`, `Узел «${node}»: trace должно быть путём к файлу или массивом запросов`));
  return Array.from(value, (row, i) => {
    const result = normalizeTraceRow(row);
    if (typeof result === 'string') throw new Error(typeText(`Node "${node}", trace row ${i + 1}: ${result}`, `Узел «${node}», строка trace № ${i + 1}: ${result}`));
    return result;
  }).sort((a, b) => a.t - b.t);
}

/* ---------- сценарий в JSON: общий для CLI (запись файла) и редактора (экспорт) ---------- */
// Путь записи трафика: у CLI он в traceFile (в trace уже строки), у редактора — строкой в trace. Встроенный массив без файла сохраняется как есть.
function exportScenario(g) {
  const out = { dir: g.dir === 'v' ? 'v' : 'h', basis: g.basis || 'assumed' };
  if (g.basisNote && out.basis !== 'assumed') out.basisNote = g.basisNote;
  out.cfg = { ...g.cfg };
  if (g.events && g.events.length) out.events = g.events;
  out.nodes = g.nodes.map((n) => {
    // An empty node reference is left out: it is the default, and a scenario without references keeps its old shape.
    // Only a reference field can be '': numbers, flags and options cannot.
    const node = { id: n.id, type: n.type, name: n.name, x: n.x, y: n.y, p: Object.fromEntries(Object.entries(n.p).filter(([, v]) => v !== '')) };
    const tracePath = typeof n.traceFile === 'string' ? n.traceFile : typeof n.trace === 'string' ? n.trace : null;
    if (tracePath) node.trace = tracePath;
    else if (Array.isArray(n.trace)) node.trace = n.trace;   // запись, встроенная в сценарий, остаётся в нём
    return node;
  });
  out.edges = g.edges.map((e) => ({ from: e.from, to: e.to }));
  return out;
}
// Which action of the catalog an event needs on its node; kill and restore work on any node.
const EVENT_ACTION = { __proto__: null, slow: 'slow', unslow: 'slow', flush: 'flush', spike: 'spike', bust: 'bust', unbust: 'bust', bloat: 'bloat', unbloat: 'bloat' };
// What is wrong with an event on g: {code, message} or null. code is invalid_time, unknown_event, missing_node (no node
// has the target as its ID or, failing that, its name, the rule planOf follows) or noop (the node exists, but the event
// changes nothing on it); message is the localized text. Callers decide by code and never parse the text.
function eventIssueOf(actionsOf, g, e) {
  const issue = (code, en, ru) => ({ code, message: typeText(en, ru) });
  if (!e || !isFinite(+e.t) || +e.t < 0) return issue('invalid_time', `Event "${e && e.do}" requires a nonnegative time in seconds, got ${e && e.t}`,
    `Событие «${e && e.do}»: время ${e && e.t} — не число секунд`);
  if (typeof e.do !== 'string' || !EVENTS[e.do]) return issue('unknown_event', `Unknown event "${e.do}". Available events: ${Object.keys(EVENTS).join(', ')}`,
    `Неизвестное действие «${e.do}». Есть: ${Object.keys(EVENTS).join(', ')}`);
  const n = eventTarget(g, e);
  if (!n) return issue('missing_node', `Event at ${e.t} s: could not find node "${e.node}"`,
    `Событие на ${e.t} с: узел «${e.node}» не найден`);
  if (EVENT_ACTION[e.do] && !actionsOf(n.type).includes(EVENT_ACTION[e.do])) return issue('noop', `Event ${e.do} at ${e.t} s has no effect on "${n.name}" (${n.type})`,
    `Событие ${e.do} на ${e.t} с ничего не меняет у «${n.name}» (${n.type})`);
  // A client replaying a recorded trace starts the rows the recording holds and reads no rate, so tripling its rate
  // changes nothing. The event is still accepted: it stays in the scenario if the trace is later removed.
  if (e.do === 'spike' && (typeof n.trace === 'string' || Array.isArray(n.trace) || typeof n.traceFile === 'string')) return issue('noop', `Event spike at ${e.t} s has no effect on "${n.name}" because it replays a traffic trace`,
    `Событие spike на ${e.t} с ничего не меняет у «${n.name}»: источник воспроизводит запись трафика`);
  return null;
}
const eventProblemOf = (actionsOf, g, e) => { const x = eventIssueOf(actionsOf, g, e); return x ? x.message : null; };

const MAX_DOCUMENT_NODES = 1024;
const MAX_DOCUMENT_EDGES = 4096;
const MAX_DOCUMENT_EVENTS = 16384;
const MAX_DOCUMENT_TRACE_ROWS = 200000;
const limitError = (en, ru) => Object.assign(new Error(typeText(en, ru)), { code: 'document_limit' });

function reaches(g, from, to) {
  if (from === to) return true;
  const adj = new Map();
  for (const e of g.edges) {
    let next = adj.get(e.from);
    if (!next) { next = []; adj.set(e.from, next); }
    next.push(e.to);
  }
  const seen = new Set([from]), st = [from];
  while (st.length) {
    const c = st.pop(), next = adj.get(c);
    if (!next) continue;
    for (let i = 0; i < next.length; i++) {
      const nb = next[i];
      if (nb === to) return true;
      if (!seen.has(nb)) { seen.add(nb); st.push(nb); }
    }
  }
  return false;
}
function edgeProblemOf(TERMINAL, SOURCE, g, from, to) {
  const a = g.nodes.find((n) => n.id === from), b = g.nodes.find((n) => n.id === to);
  if (!a || !b || from === to) return typeText('A node cannot call itself', 'Узел не может вызывать сам себя');
  if (SOURCE(b.type)) return typeText('Clients only send requests and cannot receive calls', 'Клиента никто не вызывает: он только отправляет запросы');
  if (TERMINAL(a.type)) return typeText('LLM nodes and external APIs cannot call other nodes', 'LLM-нода и внешний API никого не вызывают');
  if (g.edges.some((e) => e.from === from && e.to === to)) return typeText('This connection already exists', 'Такой вызов уже есть');
  if (reaches(g, to, from)) return typeText(`This would create a cycle: "${b.name}" already calls "${a.name}"`,
    `Получится цикл: «${b.name}» уже вызывает «${a.name}»`);
  return null;
}

/* ---------- типы узлов из каталога: подписи на текущем языке ---------- */
const localized = (v) => (Array.isArray(v) ? typeText(v[0], v[1]) : v);
function describe(type) {
  return { label: localized(type.label), group: localized(type.group), icon: type.icon, family: type.family, role: type.role, terminal: type.terminal, actions: type.actions, fields: type.fields.map((f) => {
    const out = { ...f, label: localized(f.label) };
    if (f.g !== undefined) out.g = localized(f.g);
    if (f.options) out.options = f.options.map(([value, label]) => [value, localized(label)]);
    return out;
  }) };
}

// The tools subscribe to nothing: refreshLocale() relabels TYPES in place, keeping the object. The stock facade
// types.js binds it to the language once; a test catalog calls it when it needs the new language.
function createScenarioTools(registry) {
  const buildTypes = () => { const out = { __proto__: null }; for (const id of registry.ids) out[id] = describe(registry.get(id)); return out; };
  const TYPES = buildTypes();
  const refreshLocale = () => { Object.assign(TYPES, buildTypes()); };
  const SVC = (t) => { const type = registry.get(t); return (type ? type.family : 'service') === 'service'; };
  // A client: a type of the source family. It takes no calls, and only it carries a trace of requests.
  const SOURCE = (t) => { const type = registry.get(t); return !!type && type.family === 'source'; };
  const defaults = (type) => Object.fromEntries(TYPES[type].fields.map((f) => [f.k, f.def]));
  // The graph rules of the catalog: a terminal type calls no other node; an event changes only a type with its action.
  // A type outside the catalog is neither terminal nor has more than the default actions.
  const TERMINAL = (t) => { const type = registry.get(t); return !!(type && type.terminal); };
  const actionsOf = (t) => { const type = registry.get(t); return type ? type.actions : DEFAULT_ACTIONS; };
  const edgeProblem = (g, from, to) => edgeProblemOf(TERMINAL, SOURCE, g, from, to);
  const eventProblem = (g, e) => eventProblemOf(actionsOf, g, e);
  const eventIssue = (g, e) => eventIssueOf(actionsOf, g, e);
  // The fields whose manual edit takes the scenario out of calibration, in catalog order.
  const MODEL_KEYS = [...new Set(registry.ids.flatMap((id) => registry.get(id).fields.filter((f) => f.calibration).map((f) => f.k)))];

  /* ---------- the saved document → graph and diagnostics ---------- */
  // A diagnostic names one place in the saved document: {code, severity, path, nodeId?, type?, message?}. The path is
  // a JSON Pointer into the raw document; nodeId and type are copied as written. Every diagnostic is a warning, as the
  // normalization it reports has always been; message is the localized text of the warnings callers already show.
  const note = (code, path, extra) => ({ code, severity: 'warning', path, ...extra });
  const token = (k) => String(k).replace(/~/g, '~0').replace(/\//g, '~1');
  const nodeOf = (n) => ({ ...(n.id != null ? { nodeId: n.id } : {}), type: n.type });
  function noteClock(raw, out) {
    const tc = raw && raw.cfg && raw.cfg.traceClock;
    if (tc === undefined || TRACE_CLOCK.includes(tc)) return;
    const choices = TRACE_CLOCK.join(' | '), actual = JSON.stringify(tc);
    out.push(note('trace-clock', '/cfg/traceClock', { message: typeText(`cfg.traceClock: expected ${choices}, got ${actual}. Using per-file, with a separate time origin for each trace.`,
      `cfg.traceClock: допустимо ${choices}, а не ${actual} — взято per-file, у каждой записи свой ноль`) }));
  }
  // Parameters of a node of a known type that sanitize replaces or ignores.
  function noteParams(n, i, out) {
    if (!n.p || typeof n.p !== 'object') return;
    const who = typeText(`"${n.name || n.id}" (${n.type})`, `«${n.name || n.id}» (${n.type})`), fs = TYPES[n.type].fields;
    const add = (code, k, message) => out.push(note(code, `/nodes/${i}/p/${token(k)}`, { ...nodeOf(n), message }));
    for (const [k, v] of Object.entries(n.p)) {
      const f = fs.find((x) => x.k === k);
      if (!f) {
        const keys = fs.map((x) => x.k).join(', ');
        add('unknown-parameter', k, typeText(`${who}: ignoring unknown parameter ${k}. Available parameters: ${keys}`,
          `${who}: неизвестный параметр ${k}, он не используется. Есть: ${keys}`));
        continue;
      }
      const def = typeText(`. Using the default, ${f.def}`, ` — взято значение по умолчанию ${f.def}`);
      const actual = JSON.stringify(v);
      if (f.ref !== undefined) {
        if (typeof v !== 'string') add('invalid-value', k, typeText(`${who}.${k}: expected a node ID, got ${actual}. Using none`,
          `${who}.${k}: нужен идентификатор узла, а не ${actual}. Узел не выбран`));
      }
      else if (f.bool) {
        if (typeof v !== 'boolean') add('invalid-value', k, typeText(`${who}.${k}: expected true or false, got ${actual}${def}`,
          `${who}.${k}: нужно true или false, а не ${actual}${def}`));
      }
      else if (f.options) {
        if (!f.options.some((o) => o[0] === v)) {
          const choices = f.options.map((o) => o[0]).join(' | ');
          add('invalid-value', k, typeText(`${who}.${k}: expected ${choices}, got ${actual}${def}`,
            `${who}.${k}: допустимо ${choices}, а не ${actual}${def}`));
        }
      }
      else if (typeof v !== 'number' || !isFinite(v)) add('invalid-value', k, typeText(`${who}.${k}: expected a number, got ${actual}${def}`,
        `${who}.${k}: нужно число, а не ${actual}${def}`));
      else if (clamp(v, f) !== v) add('out-of-range', k, typeText(`${who}.${k}: ${v} is out of range. Using ${clamp(v, f)}`,
        `${who}.${k}: ${v} вне допустимого диапазона, взято ${clamp(v, f)}`));
    }
  }

  // One walk in source order. An invalid embedded trace still throws, as does a document without a nodes array.
  function inspect(raw) {
    if (!raw || !Array.isArray(raw.nodes)) throw new Error(typeText('The JSON must contain a nodes array', 'В JSON нет списка nodes'));
    if (raw.nodes.length > MAX_DOCUMENT_NODES) throw limitError(`The JSON has ${raw.nodes.length} nodes (limit: ${MAX_DOCUMENT_NODES})`, `В JSON слишком много узлов: ${raw.nodes.length} (лимит: ${MAX_DOCUMENT_NODES})`);
    if (Array.isArray(raw.edges) && raw.edges.length > MAX_DOCUMENT_EDGES) throw limitError(`The JSON has ${raw.edges.length} edges (limit: ${MAX_DOCUMENT_EDGES})`, `В JSON слишком много вызовов: ${raw.edges.length} (лимит: ${MAX_DOCUMENT_EDGES})`);
    if (Array.isArray(raw.events) && raw.events.length > MAX_DOCUMENT_EVENTS) throw limitError(`The JSON has ${raw.events.length} events (limit: ${MAX_DOCUMENT_EVENTS})`, `В JSON слишком много событий: ${raw.events.length} (лимит: ${MAX_DOCUMENT_EVENTS})`);
    const diagnostics = [], nodes = [], ids = new Set();
    let embeddedTraceRows = 0;
    noteClock(raw, diagnostics);
    for (const [i, n] of raw.nodes.entries()) {
      if (!n || typeof n.type !== 'string') { diagnostics.push(note('invalid-node', `/nodes/${i}`, n && n.id != null ? { nodeId: n.id } : {})); continue; }
      if (!TYPES[n.type]) { diagnostics.push(note('unknown-type', `/nodes/${i}/type`, nodeOf(n))); continue; }
      noteParams(n, i, diagnostics);
      if (n.id == null || ids.has(String(n.id))) { diagnostics.push(note(n.id == null ? 'missing-id' : 'duplicate-id', `/nodes/${i}/id`, nodeOf(n))); continue; }
      const p = defaults(n.type);
      for (const f of TYPES[n.type].fields) {
        const v = n.p && n.p[f.k];
        if (f.ref !== undefined) { if (typeof v === 'string') p[f.k] = v; }
        else if (f.bool) { if (typeof v === 'boolean') p[f.k] = v; }
        else if (f.options) { if (f.options.some((o) => o[0] === v)) p[f.k] = v; }
        else if (typeof v === 'number' && isFinite(v)) p[f.k] = clamp(v, f);
      }
      ids.add(String(n.id));
      const node = { id: String(n.id), type: n.type, name: String(n.name || TYPES[n.type].label).slice(0, 40), x: Number.isFinite(+n.x) ? +n.x : 0, y: Number.isFinite(+n.y) ? +n.y : 0, p };
      if (SOURCE(n.type) && n.trace !== undefined) {
        if (Array.isArray(n.trace)) {
          embeddedTraceRows += n.trace.length;
          if (embeddedTraceRows > MAX_DOCUMENT_TRACE_ROWS) throw limitError(`Embedded traffic traces have more than ${MAX_DOCUMENT_TRACE_ROWS} rows`, `Во встроенных записях трафика больше ${MAX_DOCUMENT_TRACE_ROWS} строк`);
        }
        node.trace = sourceTrace(n.trace, node.name);
      }
      nodes.push(node);
    }
    const thr = raw.cfg && typeof raw.cfg.thr === 'number' && isFinite(raw.cfg.thr) ? Math.min(100, Math.max(10, raw.cfg.thr)) : 75;
    const g = { dir: raw.dir === 'v' ? 'v' : 'h', basis: typeof raw.basis === 'string' && BASIS[raw.basis] ? raw.basis : 'assumed', cfg: { thr }, nodes, edges: [] };
    if (raw.cfg && TRACE_CLOCK.includes(raw.cfg.traceClock)) g.cfg.traceClock = raw.cfg.traceClock;   // только явно выбранный режим
    if (raw.basisNote && g.basis !== 'assumed') g.basisNote = String(raw.basisNote).slice(0, 200);
    const nodeIndex = new Map();
    for (let i = 0; i < nodes.length; i++) nodeIndex.set(nodes[i].id, i);
    const adj = Array.from({ length: nodes.length }, () => []);
    const edgeSets = Array.from({ length: nodes.length }, () => new Set());
    const seen = new Int32Array(nodes.length), stack = new Int32Array(nodes.length);
    let gen = 0;
    const hasPath = (start, target) => {
      if (start === target) return true;
      gen++;
      seen[start] = gen;
      let sp = 0;
      stack[sp++] = start;
      while (sp > 0) {
        const c = stack[--sp], next = adj[c];
        for (let j = 0; j < next.length; j++) {
          const nb = next[j];
          if (nb === target) return true;
          if (seen[nb] !== gen) { seen[nb] = gen; stack[sp++] = nb; }
        }
      }
      return false;
    };
    for (const [i, e] of (Array.isArray(raw.edges) ? raw.edges : []).entries()) {
      const from = e && String(e.from), to = e && String(e.to);
      const fi = e ? nodeIndex.get(from) : undefined, ti = e ? nodeIndex.get(to) : undefined;
      if (fi !== undefined && ti !== undefined && fi !== ti && !SOURCE(nodes[ti].type) && !TERMINAL(nodes[fi].type) && !edgeSets[fi].has(ti) && !hasPath(ti, fi)) {
        edgeSets[fi].add(ti);
        adj[fi].push(ti);
        g.edges.push({ id: newId('e'), from, to });
      } else diagnostics.push(note('dropped-edge', `/edges/${i}`));
    }
    if (Array.isArray(raw.events)) {
      g.events = [];
      raw.events.forEach((e, i) => {
        if (!(e && isFinite(+e.t) && typeof e.do === 'string' && EVENTS[e.do] && e.node != null)) { diagnostics.push(note('dropped-event', `/events/${i}`)); return; }
        const event = { t: +e.t, do: e.do, node: String(e.node), ...(e.sec ? { sec: +e.sec } : {}) };
        g.events.push(event);
        const problem = eventProblem(g, event);
        if (problem) diagnostics.push(note('event', `/events/${i}`, { message: problem }));
      });
    }
    return { graph: g, diagnostics };
  }
  const sanitize = (raw) => inspect(raw).graph;
  /* ---------- замечания к сырому JSON: что sanitize молча поправил бы ---------- */
  function lint(raw) {
    const out = [];
    noteClock(raw, out);
    (raw && Array.isArray(raw.nodes) ? raw.nodes : []).forEach((n, i) => { if (n && typeof n.type === 'string' && TYPES[n.type]) noteParams(n, i, out); });
    return out.map((d) => d.message);
  }

  return { TYPES, SVC, SOURCE, TERMINAL, MODEL_KEYS, defaults, edgeProblem, eventProblem, eventIssue, sanitize, lint, inspect, refreshLocale };
}
// The saved document read with a given catalog: {graph, diagnostics}. Builds its type tables for this call only, in
// the current language, and subscribes to nothing.
const inspectDocument = (raw, registry) => createScenarioTools(registry).inspect(raw);

// What stops a document a user opens, runs or rewrites: a node of a type this catalog lacks would be lost without a
// trace. The diagnostics stay as they are for sanitize and loadScenario; the editor and the measuring commands refuse
// the input. Each error is the diagnostic with severity 'error'.
const USER_ERRORS = new Set(['unknown-type']);
const userInputErrors = (diagnostics) => diagnostics.filter((d) => USER_ERRORS.has(d.code)).map((d) => ({ ...d, severity: 'error' }));

module.exports = { createScenarioTools, inspectDocument, userInputErrors, normalizeTraceRow, TRACE_CLOCK, exportScenario, EVENTS, EVENT_ACTION, BASIS, BASIS_HINT, clamp, reaches, planOf, newId, MAX_DOCUMENT_NODES, MAX_DOCUMENT_EDGES, MAX_DOCUMENT_EVENTS, MAX_DOCUMENT_TRACE_ROWS };
