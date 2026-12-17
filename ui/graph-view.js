'use strict';
// The diagram on the canvas: cards and calls drawn from the session's diagram, their geometry in both orientations,
// pan, zoom, drag and connecting nodes, the diagram edits made there, and the live state drawn on cards and calls.
// Live numbers come from the session's readings; each card's text follows its family.
const i18n = require('../i18n.js');
const { TYPES, SVC, TERMINAL, defaults, edgeProblem, newId } = require('../types.js');
const { MAX_DOCUMENT_NODES, MAX_DOCUMENT_EDGES } = require('../scenario/document.js');
const { kindOf } = require('../sim.js');
const { bindOf } = require('../core/bind.js');
const { tr, message, esc, num, rate, pct, percent, usd, setText } = require('./format.js');

const W = 180;
const nodeH = (n) => (kindOf(n.type) === 'llm' ? 104 : SVC(n.type) ? 62 : 54);
const icon = (type) => `<svg class="i" viewBox="0 0 18 18" aria-hidden="true"><path d="${esc(TYPES[type].icon)}"/></svg>`;
const traceFileStatus = () => tr('Local trace · replay in CLI', 'Локальный файл · запуск в CLI');
// Display-only Russian titles for English-authored bundled case nodes; underlying n.name stays untouched in JSON.
const CASE_NODE_RU = {
  'Product teams': 'Продуктовые команды',
  'Product teams (cached)': 'Команды (с кэшем)',
  'Uncached client': 'Без кэша',
  'Assistant': 'Ассистент',
  'Assistant chat': 'Чат с ассистентом',
  'LLM gateway': 'LLM-шлюз',
  'API gateway': 'LLM-шлюз',
  'Router': 'Роутер',
  'Router (fixed)': 'Роутер (фикс.)',
  'Classifier': 'Классификатор',
  'Agent': 'Агент',
  'Tools': 'Инструменты',
  'Model': 'Модель',
  'External API': 'Внешний API',
  'Cached model': 'Модель с кэшем',
  'Benchmark requests': 'Запросы бенчмарка',
  'Response cache': 'Кэш ответов',
  'Chat': 'Чат',
  'Chat (daytime peak)': 'Чат (дневной пик)',
  'Owned GPU': 'Свой GPU',
  'Synthetic trace': 'Синтетический трафик',
};
const caseNodeLabel = (name, isCase) => (isCase && i18n.lang === 'ru' && CASE_NODE_RU[name] ? CASE_NODE_RU[name] : name);
function ruSlots(n) {
  const a = Math.abs(Math.round(n)) % 100, b = a % 10;
  return a >= 11 && a <= 19 ? 'слотов' : b === 1 ? 'слот' : b >= 2 && b <= 4 ? 'слота' : 'слотов';
}
function stepsRu(n) {
  const a = Math.abs(Math.round(n)) % 100, b = a % 10;
  return a >= 11 && a <= 19 ? 'шагов' : b === 1 ? 'шаг' : b >= 2 && b <= 4 ? 'шага' : 'шагов';
}
const cacheCaption = (n) => (n.p.cacheK > 0 ? tr('KV ', 'кэш ') + num(n.p.cacheK) + 'k' : tr('cache', 'кэш'));

// A cascade role: [label on the call, its tooltip].
function roleLabel(role) {
  switch (role) {
    case 'small': return [tr('small', 'малая'), tr('Small model receives its configured share of requests', 'Малая модель: сюда идёт доля запросов «на малую»')];
    case 'big': return [tr('large', 'большая'), tr('Large model handles the remaining requests and escalations from the small model', 'Большая модель: остальные запросы и эскалации с малой')];
    case 'spare': return [tr('spare', 'резерв'), tr('Standby receives traffic when the first or last destination fails', 'Резерв: трафик пойдёт сюда, только если упадёт крайний выход')];
    case 'off': return [tr('off', 'нет'), tr('Unavailable. The cascade skips this destination', 'Недоступна: каскад её пропускает')];
    case 'primary': return [tr('primary', 'основной'), tr('Primary destination: receives every new request while it is available', 'Основной узел: получает все новые запросы, пока доступен')];
    case 'standby': return [tr('standby', 'резервный'), tr('Standby destination: receives new requests while the primary is unavailable', 'Резервный узел: получает новые запросы, пока основной недоступен')];
    case 'unused': return [tr('unused', 'не используется'), tr('Neither primary nor standby. Primary / standby routing sends nothing here', 'Ни основной, ни резервный: сюда запросы не идут')];
    case 'down': return [tr('off', 'нет'), tr('Unavailable. New requests go to the other role', 'Недоступен: новые запросы идут на другой узел')];
    default: return [percent(100), tr('Only available destination. All requests go here without escalation', 'Единственный доступный выход: сюда идут все запросы, без эскалации')];
  }
}

// An LLM card is marked while one resource has been this busy over the last few seconds.
const BOUND_AT = 0.85;
// The mark of a card held back by its KV pool, its prefill or its slots, and its explanation for hover and assistive
// technology. The resource is named by core/bind.js, the same rule the CLI column and the run summary read.
function boundText(kind) {
  if (kind === 'kv') return [tr('KV bound', 'упор: KV'), message(
    'KV bound: active requests have reserved at least {0} of the KV cache over the last few seconds. New requests may wait for memory even while slots are free.',
    'Упор в KV: последние секунды активные запросы держат не меньше {0} KV-памяти. Новые запросы могут ждать память даже при свободных слотах.',
    percent(BOUND_AT * 100))];
  if (kind === 'pre') return [tr('prefill bound', 'упор: prefill'), message(
    'Prefill bound: prefill has been at least {0} busy over the last few seconds. New prompts may wait for prefill before generation starts.',
    'Упор в prefill: последние секунды prefill занят не меньше чем на {0}. Новые промпты могут ждать prefill, прежде чем начнётся генерация.',
    percent(BOUND_AT * 100))];
  if (kind === 'slot') return [tr('slot bound', 'упор: слоты'), message(
    'Slot bound: at least {0} of decode slots have been busy over the last few seconds. New requests may wait in the queue for a free slot.',
    'Упор в слоты: последние секунды заняты не меньше {0} слотов decode. Новые запросы могут ждать свободный слот в очереди.',
    percent(BOUND_AT * 100))];
  return ['', ''];
}

// The status line of a card before the run starts: what the node is set to do.
function idleText(n) {
  if (typeof n.trace === 'string') return traceFileStatus();
  const p = n.p;
  switch (kindOf(n.type)) {
    case 'source': return (p.klass === 'batch' ? tr('batch, ', 'пакетные, ') : '') + `${rate(p.rps)} rps` + (p.profile === 'day' ? tr(' at peak', ' в пике') : '') + message(', {0} → {1} tok', ', {0} → {1} ток.', num(p.prompt), num(p.out));
    case 'gateway': return p.limit > 0 ? message('{0} rps limit', 'лимит {0} rps', num(p.limit)) : tr('no rate limit', 'без лимита');
    case 'router': return { rr: tr('round robin', 'по кругу'), least: tr('least loaded', 'наименее загруженный'), affinity: tr('prefix and session affinity', 'по префиксу и сессии'), cascade: message('cascade, {0}% to small', 'каскад, {0} % на малую', num(p.easyPct)), standby: tr('primary / standby', 'основной и резервный') }[p.strategy];
    case 'agent': return message('{0} {1}/request', '{0} {2} на запрос', num(p.steps), Math.round(p.steps) === 1 ? 'step' : 'steps', stepsRu(p.steps));
    case 'llm': return p.cacheK > 0
      ? message('{0} slots · {1}k KV · {2}/h', '{0} {3} · KV {1}k · {2}/ч', num(p.maxSeqs), num(p.cacheK), usd(p.costHour), ruSlots(p.maxSeqs))
      : message('{0} slots · {1}/h', '{0} {2} · {1}/ч', num(p.maxSeqs), usd(p.costHour), ruSlots(p.maxSeqs));
    case 'api': return message('{0} in, {1} out / 1M tok', '{0} и {1} за млн ток.', usd(p.priceIn), usd(p.priceOut));
    case 'classifier': return p.resolvePct > 0 ? message('resolves {0}%', 'сам решает {0} %', num(p.resolvePct)) : p.trimPct < 100 ? message('keeps {0}% of prefix', 'режет префикс до {0} %', num(p.trimPct)) : tr('forwards all requests', 'пропускает всё дальше');
    case 'cache': return message('{0}% hit rate', 'попаданий {0} %', num(p.hitPct));
    default: return message('{0} workers, {1} ms', '{0} потоков, {1} мс', num(p.conc), num(p.ms));
  }
}
// At a small scale keep one useful reading. The normal zoom level and the inspector retain the detail.
function briefText(n, r, t) {
  const k = kindOf(n.type);
  if (typeof n.trace === 'string') return tr('CLI replay', 'Запуск в CLI');
  if (r.down) return tr('Down', 'Отключён');
  if (r.asleep) return tr('Asleep', 'Спит');
  if (r.loadingUntil > t) return tr('Loading', 'Загрузка');
  if (r.slow) return tr('Slowed', 'Замедлен');
  if (r.spikeUntil > t && !n.trace) return tr('3× spike', 'Всплеск ×3');
  if (r.bust) return tr('Cache busted', 'Сброс кэша');
  if (r.bloat) return tr('+20k tokens', '+20 тыс. ток.');
  if (r.queued) return message('{0} queued', 'Очередь {0}', num(r.queued));
  if (k === 'llm') return t ? num(r.active) + ' / ' + num(n.p.maxSeqs)
    : message('{0} slots · {1}/h', '{0} {2} · {1}/ч', num(n.p.maxSeqs), usd(n.p.costHour), ruSlots(n.p.maxSeqs));
  if (t) return rate(r.rateIn) + ' rps';
  if (k === 'source') return n.trace ? tr('Trace', 'Трасса') : rate(n.p.rps) + ' rps' + (n.p.profile === 'day' ? tr(' peak', ' в пике') : '');
  if (k === 'gateway' && n.p.limit > 0) return '≤ ' + rate(n.p.limit) + ' rps';
  if (k === 'agent') return message('Steps · {0}', 'Шаги · {0}', num(n.p.steps));
  if (k === 'api') return message('{0}/M in', '{0}/млн вх.', usd(n.p.priceIn));
  if (k === 'router') return {
    rr: tr('Round robin', 'По кругу'), least: tr('Least loaded', 'По загрузке'),
    affinity: tr('Affinity', 'Привязка'), cascade: tr('Cascade', 'Каскад'), standby: tr('Standby', 'С резервом'),
  }[n.p.strategy] || TYPES[n.type].label;
  if (k === 'service') return num(n.p.ms) + tr(' ms', ' мс');
  return TYPES[n.type].label;
}

// The status line of a card during the run, from the node's reading r at model time t.
function liveText(n, r, t) {
  if (typeof n.trace === 'string') return traceFileStatus();
  const k = kindOf(n.type);
  if (r.down) return k === 'source' ? tr('traffic off', 'трафик выключен') : tr('down', 'лежит');
  if (r.asleep) return n.p.billing === 'own' ? tr('asleep', 'спит') : tr('asleep, unbilled', 'спит, не оплачивается');
  if (r.loadingUntil > t) return (r.waking ? tr('waking up', 'просыпается') : tr('loading model', 'грузит модель')) + message(', {0} s left', ', ещё {0} с', num(Math.ceil(r.loadingUntil - t)));
  const slow = r.slow ? tr(', slowed', ', замедлен') : '';
  switch (k) {
    case 'source': return `${rate(r.rateIn)} rps` + (r.spikeUntil > t && !n.trace ? tr(', 3× spike', ', всплеск ×3') : '') + (r.bust ? tr(', cache busted', ', кэш сломан') : '') + (r.bloat ? tr(', +20k tokens', ', +20 тыс. ток.') : '');
    case 'gateway': return `${rate(r.rateIn)} rps` + (r.rateRetry >= 0.1 ? message(', {0} retries/s', ', повторов {0}/с', rate(r.rateRetry)) : '') + slow;
    case 'router': return `${rate(r.rateIn)} rps` + (r.rateEsc >= 0.05 ? message(', {0} escalations/s', ', эскалаций {0}/с', rate(r.rateEsc)) : '');
    case 'agent': return message('{0} in flight, {1} rps', '{0} в работе, {1} rps', num(r.inflight), rate(r.rateIn)) + slow;
    case 'llm': return message('{0} rps, {1} queued', '{0} rps, очередь {1}', rate(r.rateIn), num(r.queued)) + (r.batchQueued ? message(' + {0} batch', ' + {0} пак.', num(r.batchQueued)) : '') + slow;
    case 'api': return message('{0} rps, {1} in flight', '{0} rps, в работе {1}', rate(r.rateIn), num(r.busy)) + slow;
    case 'classifier': return `${rate(r.rateIn)} rps` + (n.p.resolvePct > 0 ? message(', resolved {0}', ', сам решил {0}', pct(r.sLook > 0 ? r.sHit / r.sLook : null)) : '') + slow;
    case 'cache': return message('{0} rps, {1} hit rate', '{0} rps, попаданий {1}', rate(r.rateIn), pct(r.sLook > 0 ? r.sHit / r.sLook : null)) + slow;
    default: return message('{0} rps, {1} queued', '{0} rps, очередь {1}', rate(r.rateIn), num(r.queued)) + slow;
  }
}

const LOWERED = () => tr('Editing model parameters changed the evidence level to “assumed”.', 'Параметры модели ноды изменены вручную: основание чисел теперь «условно»');
const REORDERED = () => tr('Call order changed. Position sets the order of outgoing calls.', 'Порядок вызовов изменился. Положение на схеме задаёт порядок исходящих вызовов.');
const REORDERED_LOWERED = () => tr(
  'Call order changed. Position sets the order of outgoing calls. Evidence level changed to “assumed”.',
  'Порядок вызовов изменился. Положение на схеме задаёт порядок исходящих вызовов. Основание чисел теперь «условно».'
);
const dragToast = ({ reordered, lowered }) => (reordered
  ? (lowered ? REORDERED_LOWERED : REORDERED)
  : (lowered ? LOWERED : null));

// ctx: session; selected() → {kind:'node'|'edge', id} | {kind:'stand'} | null; select(s); forget(): drop the selection
// without redrawing; renderInspector(); renderLive(force); save(); toast(text, action, fn); undoUntil(step): undoes a
// step of the session's history and the steps after it.
function createGraphView(ctx) {
  const { session } = ctx;
  const $ = (s) => document.querySelector(s);
  const svg = $('#cv'), world = $('#world'), gNodes = $('#nodes'), gEdges = $('#edges'), draft = $('#draft');
  let view = { x: 0, y: 0, k: 1 }, linkFrom = null, userMoved = false;
  // The view from before the node drawer moved the diagram on a small screen; null once the user pans or zooms.
  let savedView = null;
  const graph = () => session.graph;
  const nodeById = (id) => graph().nodes.find((n) => n.id === id);
  const displayName = (n) => (n ? (ctx.isCase && ctx.isCase() && i18n.lang === 'ru' && Object.hasOwn(CASE_NODE_RU, n.name) ? CASE_NODE_RU[n.name] : n.name) : '');
  const V = () => graph().dir === 'v';
  // An edit of a node's model or the topology, in one undo step with its evidence: validated evidence holds for the
  // diagram as measured and drops to assumed, as an override does in the CLI; calibration: true (a calibration field)
  // drops calibrated evidence too. A name or a position keeps it. → what change returns
  function editModel(change, { key, calibration = false } = {}) {
    let lowered = false;
    const out = session.editInputs((G, sim) => {
      const r = change(G, sim);
      if (G.basis === 'validated' || (calibration && G.basis === 'calibrated')) { G.basis = 'assumed'; delete G.basisNote; lowered = true; }
      return r;
    }, { key });
    if (lowered) ctx.toast(LOWERED);
    return out;
  }
  function applyFault(change) {
    const { out, lowered } = session.applyFault(change);
    if (lowered) ctx.toast(LOWERED);
    return out;
  }
  const outPt = (n) => (V() ? { x: n.x + W / 2, y: n.y + nodeH(n) } : { x: n.x + W, y: n.y + nodeH(n) / 2 });
  const inPt = (n) => (V() ? { x: n.x + W / 2, y: n.y } : { x: n.x, y: n.y + nodeH(n) / 2 });

  /* ---------- cards ---------- */
  function nodeInner(n) {
    const H = nodeH(n); let extra = '';
    if (kindOf(n.type) === 'llm') {
      const cells = Math.min(32, Math.max(1, Math.round(n.p.maxSeqs))); let c = '';
      for (let i = 0; i < cells; i++) c += `<rect class="cell" x="${(i % 16) * 10}" y="${Math.floor(i / 16) * 10}" width="8" height="8" rx="1"/>`;
      extra = `<g class="slots" transform="translate(11,49)">${c}</g>
      <rect class="bar-bg cachebg" x="11" y="77" width="96" height="5" rx="2.5"/><rect class="bar cachebar" x="11" y="77" width="0" height="5" rx="2.5"/>
      <text class="st cachetx" x="${W - 11}" y="83" text-anchor="end"></text><text class="st cachelbl" x="11" y="96">${esc(cacheCaption(n))}</text><g class="bind"><title></title><text class="st bindtx" x="${W - 11}" y="96" text-anchor="end"></text></g>`;
    } else if (SVC(n.type)) {
      extra = `<rect class="bar-bg" x="11" y="49" width="${W - 22}" height="4" rx="2"/><rect class="bar loadbar" x="11" y="49" width="0" height="4" rx="2"/>`;
    }
    const px = V() ? W / 2 : W, py = V() ? H : H / 2;
    const port = TERMINAL(n.type) ? '' : `<circle class="port-out" cx="${px}" cy="${py}" r="16"/><circle class="port-dot" cx="${px}" cy="${py}" r="5"/>`;
    return `<rect class="halo" x="-5" y="-5" width="${W + 10}" height="${H + 10}" rx="14"/>
    <rect class="body" width="${W}" height="${H}" rx="10"/>
    <rect class="tile" x="8" y="6" width="22" height="22" rx="6"/>
    <g class="ico" transform="translate(10,8)"><path d="${esc(TYPES[n.type].icon)}"/></g>
    <text class="nm" x="36" y="22">${esc(displayName(n))}</text>
    <g aria-hidden="true"><text class="st brief" x="11" y="43"></text><text class="st stx" x="11" y="40"></text>${extra}</g>${port}`;
  }
  const nodeEl = (id) => gNodes.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
  // The name line: the whole name, at a slightly smaller size if that makes it fit, then with glyphs drawn up to a
  // quarter narrower, as a system font without a condensed cut needs; else shortened with an ellipsis. A shortened name
  // stays whole in the card's hover title; the accessible label always holds it.
  function fitName(n) {
    const el = nodeEl(n.id), t = el && el.querySelector('.nm'); if (!t || !t.getComputedTextLength) return;
    const room = W - 47, label = displayName(n);
    const overview = world.classList.contains('overview');
    let s = label, size = overview ? 22 : 15.5; t.textContent = s; t.style.fontSize = ''; t.removeAttribute('textLength'); t.removeAttribute('lengthAdjust');
    while (size > (overview ? 18 : 12.5) && t.getComputedTextLength() > room) { size -= 0.5; t.style.fontSize = size + 'px'; }
    const full = t.getComputedTextLength();
    if (full > room && full * 0.75 <= room) { t.setAttribute('textLength', room); t.setAttribute('lengthAdjust', 'spacingAndGlyphs'); }
    else while (s.length > 3 && t.getComputedTextLength() > room) { s = s.slice(0, -1); t.textContent = s.trimEnd() + '…'; }
    // Keep the button name stable, even on a live board. Its description holds the changing readings.
    const type = TYPES[n.type].label, spoken = type === label ? label : type + ' ' + label;
    t.setAttribute('aria-label', spoken);
    let tip = [...el.children].find((c) => c.tagName === 'title');
    if (s === label) tip?.remove();
    else {
      if (!tip) { tip = document.createElementNS('http://www.w3.org/2000/svg', 'title'); el.prepend(tip); }
      tip.textContent = spoken;
    }
    fitCacheRow(el);
    fitStatus(el);
  }
  // Keep a card's status line inside the card even with wider fallback system fonts.
  function fitStatus(el, text) {
    const t = el.querySelector('.stx'); if (!t) return;
    if (text !== undefined) {
      if (t.textContent === text) return;
      t.textContent = text;
    }
    if (!t.textContent || !t.getComputedTextLength) return;
    const room = W - 22;
    t.style.fontSize = ''; t.removeAttribute('textLength'); t.removeAttribute('lengthAdjust');
    let size = 13;
    while (size > 11 && t.getComputedTextLength() > room) { size -= 0.5; t.style.fontSize = size + 'px'; }
    if (t.getComputedTextLength() > room) { t.setAttribute('textLength', room); t.setAttribute('lengthAdjust', 'spacingAndGlyphs'); }
  }
  // The cache bar of an LLM card ends where the widest hit rate (100 %) would begin in the current font and language,
  // so the hit rate, aligned to the right padding, never leaves the card or covers the bar.
  function fitCacheRow(el) {
    const t = el.querySelector('.cachetx'); if (!t) return;
    const shown = t.textContent; t.textContent = tr('hit ', 'попад. ') + pct(1);
    const widest = t.getComputedTextLength(); t.textContent = shown;
    el.querySelector('.cachebg').setAttribute('width', Math.max(40, Math.min(96, Math.floor(W - 22 - 4 - widest))));
  }
  function renderNodes() {
    const G = graph();
    gNodes.innerHTML = G.nodes.map((n) => `<g class="node" data-kind="${esc(kindOf(n.type))}" data-id="${esc(n.id)}" tabindex="0" role="button" transform="translate(${n.x},${n.y})">${nodeInner(n)}</g>`).join('');
    for (const n of G.nodes) { n._c = null; fitName(n); }
    markSel(); $('#empty').classList.toggle('show', !G.nodes.length);
  }
  function rebuildNode(n) { const el = nodeEl(n.id); if (el) { el.innerHTML = nodeInner(n); n._c = null; fitName(n); } }

  /* ---------- calls ---------- */
  function bez(p, q, v, gap) {
    const d0 = Math.max(v ? 28 : 40, Math.abs(v ? q.y - p.y : q.x - p.x) / 2);
    const end = v ? { x: q.x, y: q.y - gap } : { x: q.x - gap, y: q.y };
    const c1 = v ? { x: p.x, y: p.y + d0 } : { x: p.x + d0, y: p.y }, c2 = v ? { x: q.x, y: end.y - d0 } : { x: end.x - d0, y: q.y };
    const at = (t) => { const u = 1 - t; return { x: u * u * u * p.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * end.x, y: u * u * u * p.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * end.y }; };
    return { d: `M${p.x},${p.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${end.x},${end.y}`, at };
  }
  function edgeGeom(e) {
    const a = nodeById(e.from), b = nodeById(e.to); if (!a || !b) return null;
    const v = V(), p0 = outPt(a), q = inPt(b), c = bez(p0, q, v, 7);
    const arrow = v ? `M${q.x - 4.5},${q.y - 9} L${q.x},${q.y} L${q.x + 4.5},${q.y - 9}z` : `M${q.x - 9},${q.y - 4.5} L${q.x},${q.y} L${q.x - 9},${q.y + 4.5}z`;
    const mid = c.at(0.6), near = c.at(0.8);
    // роль в каскаде — у самой цели, краем к карточке, со стороны, откуда не приходит кривая. Прямая стрелка: по другую сторону от числа rps
    const role = v ? (p0.x < q.x - 20 ? { x: q.x + 8, y: q.y - 11, a: 'start' } : { x: q.x - 8, y: q.y - 11, a: 'end' })
      : (p0.y > q.y + 20 ? { x: q.x - 6, y: q.y - 8, a: 'end' } : { x: q.x - 6, y: q.y + 16, a: 'end' });
    return { d: c.d, arrow, mid: { x: mid.x, y: mid.y + (v ? 4 : -6) }, near: { x: near.x + (v ? 9 : 0), y: near.y + (v ? 4 : -7) }, role };
  }
  function cascadeRoles() {                  // подписи на стрелках каскада: роль по движку с учётом того, какие узлы сейчас доступны
    const m = new Map(), sim = session.sim;
    for (const n of graph().nodes) {
      if (n.type === 'router' && n.p.strategy === 'standby') {
        const r = sim.standbyRoles(n.id);
        for (const e of sim.kids(n.id)) m.set(e.id, roleLabel(e !== r.primary && e !== r.standby ? 'unused' : !sim.routeInfo(e.to).available ? 'down' : e === r.primary ? 'primary' : 'standby'));
        continue;
      }
      if (n.type !== 'router' || n.p.strategy !== 'cascade') continue;
      const r = sim.cascadeRoles(n.id), ok = new Set(r ? r.healthy.map((e) => e.id) : []);
      for (const e of sim.kids(n.id)) m.set(e.id, roleLabel(!ok.has(e.id) ? 'off' : r.small === r.big ? 'only' : e === r.small ? 'small' : e === r.big ? 'big' : 'spare'));
    }
    return m;
  }
  function renderEdges() {
    const G = graph(), sim = session.sim, order = new Map(), roles = cascadeRoles();
    world.classList.toggle('dense', G.edges.length >= 32);
    for (const n of G.nodes) {
      if (n.type === 'router') continue;
      const ks = sim.kids(n.id); if (ks.length > 1) ks.forEach((e, i) => order.set(e.id, i + 1));
    }
    gEdges.innerHTML = G.edges.map((e) => {
      const g = edgeGeom(e); if (!g) return '';
      const o = order.get(e.id), ro = roles.get(e.id) || ['', ''];
      return `<g class="edge" data-id="${esc(e.id)}"><title>${ro[1]}</title><path class="hit" d="${g.d}"/><path class="wire" d="${g.d}"/><path class="flow" d="${g.d}"/><path class="arrow" d="${g.arrow}"/>
      <text class="ord" x="${g.near.x}" y="${g.near.y}" text-anchor="middle">${o || ''}</text><text class="ord role" x="${g.role.x}" y="${g.role.y}" text-anchor="${g.role.a}">${ro[0]}</text><text class="lbl" x="${g.mid.x}" y="${g.mid.y}" text-anchor="middle"></text></g>`;
    }).join('');
    for (const e of G.edges) e._c = null;
    markSel();
  }
  function moveEdgesOf(id) {
    for (const e of graph().edges) {
      if (e.from !== id && e.to !== id) continue;
      const el = gEdges.querySelector(`.edge[data-id="${CSS.escape(e.id)}"]`), g = edgeGeom(e); if (!el || !g) continue;
      el.querySelectorAll('.hit,.wire,.flow').forEach((p) => p.setAttribute('d', g.d));
      el.querySelector('.arrow').setAttribute('d', g.arrow);
      const o = el.querySelector('.ord'), l = el.querySelector('.lbl'), ro = el.querySelector('.role');
      o.setAttribute('x', g.near.x); o.setAttribute('y', g.near.y); l.setAttribute('x', g.mid.x); l.setAttribute('y', g.mid.y); ro.setAttribute('x', g.role.x); ro.setAttribute('y', g.role.y);
    }
  }
  function markSel() {
    const sel = ctx.selected();
    document.querySelectorAll('.node.sel,.edge.sel').forEach((el) => el.classList.remove('sel'));
    for (const edge of gEdges.querySelectorAll('[data-neighbor]')) edge.removeAttribute('data-neighbor');
    if (!sel || sel.kind === 'stand') return;
    if (sel.kind === 'node') for (const e of graph().edges) {
      if (e.from === sel.id || e.to === sel.id) gEdges.querySelector(`.edge[data-id="${CSS.escape(e.id)}"]`)?.setAttribute('data-neighbor', '');
    }
    const el = (sel.kind === 'node' ? gNodes : gEdges).querySelector(`[data-id="${CSS.escape(sel.id)}"]`);
    if (el) el.classList.add('sel');
  }

  /* ---------- view ---------- */
  function applyView() {
    world.setAttribute('transform', `translate(${view.x},${view.y}) scale(${view.k})`);
    const t = `translate(${view.x},${view.y}) scale(${view.k})`;
    $('#grid-minor').setAttribute('patternTransform', t); $('#grid-major').setAttribute('patternTransform', t);
    $('#grid-minor-rect').style.display = view.k < 0.55 ? 'none' : '';
    // Switch before a 13px status would shrink below ten screen pixels on a laptop.
    const overview = view.k < 0.78;
    if (world.classList.contains('overview') !== overview) {
      world.classList.toggle('overview', overview);
      for (const n of graph().nodes) fitName(n);
      renderLive(true, session.sim.t > 0);
    }
  }
  function fit() {
    savedView = null;
    userMoved = false;
    const G = graph(), r = svg.getBoundingClientRect(); if (!G.nodes.length || !r.width || !r.height) { view = { x: 40, y: 40, k: 1 }; return applyView(); }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of G.nodes) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + W); y1 = Math.max(y1, n.y + nodeH(n)); }
    const pad = r.width < 700 ? 18 : 28;
    const k = Math.max(0.3, Math.min(1.1, (r.width - pad * 2) / (x1 - x0), (r.height - pad * 2) / (y1 - y0)));
    view = { k, x: (r.width - (x1 - x0) * k) / 2 - x0 * k, y: (r.height - (y1 - y0) * k) / 2 - y0 * k };
    applyView();
  }
  function zoomAt(cx, cy, f) {
    savedView = null;
    userMoved = true;
    const k = Math.min(2.2, Math.max(0.25, view.k * f)), r = svg.getBoundingClientRect();
    const px = cx - r.left, py = cy - r.top;
    view.x = px - (px - view.x) * (k / view.k); view.y = py - (py - view.y) * (k / view.k); view.k = k; applyView();
  }
  const toWorld = (cx, cy) => { const r = svg.getBoundingClientRect(); return { x: (cx - r.left - view.x) / view.k, y: (cy - r.top - view.y) / view.k }; };
  // On a small screen the inspector covers the bottom of the canvas: bring the node into the part left visible. Called a
  // frame after the selection, so a node no longer selected is left alone. The view from before the first move is kept
  // for restoreView, also across a switch to another node.
  function reveal(id) {
    const sel = ctx.selected(); if (!sel || sel.kind !== 'node' || sel.id !== id) return;
    const n = nodeById(id); if (!n) return; const r = svg.getBoundingClientRect(), ih = ctx.narrow() ? $('#insp').getBoundingClientRect().height : 0, vis = r.height - ih;
    const top = n.y * view.k + view.y, bot = top + nodeH(n) * view.k, left = n.x * view.k + view.x, right = left + W * view.k;
    let dx = 0, dy = 0;
    if (top < 8 || bot > vis - 8) dy = (vis - (bot - top)) / 2 - top;
    if (left < 8 || right > r.width - 8) dx = (r.width - (right - left)) / 2 - left;
    if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) return;
    if (!savedView) savedView = { ...view };
    view.x += dx; view.y += dy;
    applyView();
  }
  // On a narrow screen with the run-summary drawer open (e.g. a case link), fit the whole diagram into the visible
  // canvas area above the drawer so no node hides underneath, saving the full-canvas view for restoreView().
  function fitAboveDrawer() {
    const G = graph(), r = svg.getBoundingClientRect(), ih = $('#insp').getBoundingClientRect().height;
    const vis = r.height - ih;
    if (!G.nodes.length || !r.width || vis <= 40 || ih <= 0) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of G.nodes) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + W); y1 = Math.max(y1, n.y + nodeH(n)); }
    const pad = r.width < 600 ? 12 : 44;
    const k = Math.max(0.25, Math.min(1.1, (r.width - pad * 2) / (x1 - x0), (vis - pad * 2) / (y1 - y0)));
    if (!savedView) savedView = { ...view };
    view = { k, x: (r.width - (x1 - x0) * k) / 2 - x0 * k, y: (vis - (y1 - y0) * k) / 2 - y0 * k };
    applyView();
  }
  // The node drawer closed: put back the view reveal moved, unless the user has panned or zoomed since.
  function restoreView() {
    if (!savedView) return;
    view = savedView; savedView = null;
    applyView();
  }

  /* ---------- diagram edits ---------- */
  function addNode(type) {
    const G = graph();
    if (G.nodes.length >= MAX_DOCUMENT_NODES) return ctx.toast(message('Cannot add more than {0} nodes.', 'Нельзя добавить больше {0} узлов.', MAX_DOCUMENT_NODES));
    const r = svg.getBoundingClientRect(), c = toWorld(r.left + r.width / 2, r.top + r.height / 2);
    const same = G.nodes.filter((n) => n.type === type).length, sel = ctx.selected();
    if (sel && sel.kind === 'stand') ctx.forget();
    const n = { id: newId('n'), type, name: TYPES[type].label + (type === 'llm' ? '-' + (same + 1) : same ? ' ' + (same + 1) : ''), p: defaults(type),
      x: Math.round((c.x - W / 2) / 10) * 10, y: Math.round((c.y - 30) / 10) * 10 };
    const h = nodeH(n), hits = () => G.nodes.some((m) => Math.abs(m.x - n.x) < W + 10 && n.y < m.y + nodeH(m) + 10 && m.y < n.y + h + 10);
    for (let i = 0; i < 60 && hits(); i++) { if (V()) n.x += 20; else n.y += 20; }   // не кладём новый узел поверх старых
    editModel((g) => g.nodes.push(n)); renderNodes(); ctx.select({ kind: 'node', id: n.id }); ctx.save();
  }
  function addEdge(from, to) {
    const G = graph(), why = edgeProblem(G, from, to); if (why) return ctx.toast(why);
    if (G.edges.length >= MAX_DOCUMENT_EDGES) return ctx.toast(message('Cannot add more than {0} calls.', 'Нельзя добавить больше {0} вызовов.', MAX_DOCUMENT_EDGES));
    editModel((g) => g.edges.push({ id: newId('e'), from, to })); renderEdges(); ctx.renderLive(true); ctx.save();
  }
  function removeSel() {
    const sel = ctx.selected();
    if (!sel || sel.kind === 'stand') return;
    const was = graph().basis;
    editModel((g) => {
      if (sel.kind === 'node') { g.nodes = g.nodes.filter((n) => n.id !== sel.id); g.edges = g.edges.filter((e) => e.from !== sel.id && e.to !== sel.id); }
      else g.edges = g.edges.filter((e) => e.id !== sel.id);
    });
    // Paused runs have no next live frame to populate the rebuilt cards and calls.
    ctx.forget(); renderNodes(); renderEdges(); ctx.renderInspector(); ctx.renderLive(true); ctx.save();
    // A deletion can take calls with it: the toast offers the way back as well as Ctrl+Z.
    const step = session.lastStep;
    const note = graph().basis !== was ? () => '. ' + LOWERED() : () => '';
    ctx.toast(() => (sel.kind === 'node' ? tr('Node deleted with its calls', 'Узел удалён вместе с вызовами') : tr('Call deleted', 'Вызов удалён')) + note(),
      () => tr('Undo', 'Отменить'), () => ctx.undoUntil(step));
  }
  function duplicate() {
    const sel = ctx.selected(), n = sel && sel.kind === 'node' && nodeById(sel.id); if (!n) return;
    const cur = graph();
    if (cur.nodes.length >= MAX_DOCUMENT_NODES) return ctx.toast(message('Cannot add more than {0} nodes.', 'Нельзя добавить больше {0} узлов.', MAX_DOCUMENT_NODES));
    const extraEdges = cur.edges.filter((e) => e.to === n.id || e.from === n.id).length;
    if (cur.edges.length + extraEdges > MAX_DOCUMENT_EDGES) return ctx.toast(message('Cannot add more than {0} calls.', 'Нельзя добавить больше {0} вызовов.', MAX_DOCUMENT_EDGES));
    const base = n.name.replace(/[-\s]?\d+$/, '');
    const copy = editModel((G) => {
      const same = G.nodes.filter((m) => m.type === n.type).length;
      const c = { id: newId('n'), type: n.type, name: base + (n.type === 'llm' ? '-' : ' ') + (same + 1), x: V() ? n.x + W + 20 : n.x, y: V() ? n.y : n.y + nodeH(n) + 30, p: { ...n.p } };
      const h = nodeH(c), hits = () => G.nodes.some((m) => Math.abs(m.x - c.x) < W + 10 && c.y < m.y + nodeH(m) + 10 && m.y < c.y + h + 10);
      for (let i = 0; i < 60 && hits(); i++) { if (V()) c.x += 20; else c.y += 20; }
      G.nodes.push(c);
      for (const e of G.edges.filter((e) => e.to === n.id)) G.edges.push({ id: newId('e'), from: e.from, to: c.id });
      for (const e of G.edges.filter((e) => e.from === n.id)) G.edges.push({ id: newId('e'), from: c.id, to: e.to });
      return c;
    });
    renderNodes(); renderEdges(); ctx.select({ kind: 'node', id: copy.id }); ctx.save();
  }
  // A new diagram ends link mode; the hint is left as it is.
  function forgetLink() { linkFrom = null; }
  function setLink(id) {
    linkFrom = id; const h = $('#hint');
    if (id) h.textContent = message('Select the node that “{0}” should call', 'Нажмите узел, который «{0}» будет вызывать', displayName(nodeById(id)));
    h.classList.toggle('show', !!id);
  }

  /* ---------- pointer ---------- */
  const ptrs = new Map(); let mode = null;
  svg.addEventListener('pointerdown', (ev) => {
    if (ev.button > 0) return;
    ptrs.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    try { svg.setPointerCapture(ev.pointerId); } catch (e) { /* не критично */ }
    if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      if (mode && mode.type === 'link') draft.setAttribute('d', '');
      mode = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y) || 1 }; return;
    }
    const t = ev.target, ne = t.closest && t.closest('.node'), ee = t.closest && t.closest('.edge');
    if (linkFrom && ne) { const from = linkFrom; setLink(null); addEdge(from, ne.dataset.id); mode = null; return; }
    if (t.classList && t.classList.contains('port-out')) { mode = { type: 'link', from: ne.dataset.id }; return; }
    if (ne) {
      const n = nodeById(ne.dataset.id), w = toWorld(ev.clientX, ev.clientY), sel = ctx.selected();
      if (!sel || sel.id !== n.id) ctx.select({ kind: 'node', id: n.id });
      mode = { type: 'drag', id: n.id, ox: w.x - n.x, oy: w.y - n.y, sx: ev.clientX, sy: ev.clientY, moved: false }; return;
    }
    if (ee) { ctx.select({ kind: 'edge', id: ee.dataset.id }); mode = null; return; }
    mode = { type: 'pan', sx: ev.clientX, sy: ev.clientY, vx: view.x, vy: view.y, moved: false }; svg.classList.add('panning');
  });
  svg.addEventListener('pointermove', (ev) => {
    const p = ptrs.get(ev.pointerId); if (!p) return;
    const px = p.x, py = p.y; p.x = ev.clientX; p.y = ev.clientY;
    if (!mode) return;
    if (mode.type === 'pinch' && ptrs.size >= 2) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      view.x += (ev.clientX - px) / 2; view.y += (ev.clientY - py) / 2;
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / mode.d); mode.d = d; return;
    }
    if (mode.type === 'pan') {
      if (Math.abs(ev.clientX - mode.sx) + Math.abs(ev.clientY - mode.sy) > 4) { mode.moved = true; savedView = null; userMoved = true; }
      view.x = mode.vx + ev.clientX - mode.sx; view.y = mode.vy + ev.clientY - mode.sy; applyView();
    } else if (mode.type === 'drag') {
      if (!mode.moved && Math.abs(ev.clientX - mode.sx) + Math.abs(ev.clientY - mode.sy) < 5) return;
      // The position is an input: a fast-forward is cancelled before the card first moves. The drag is one undo step
      // from where the card was.
      if (!mode.moved) { mode.before = session.snapshot(); session.cancelReplay(); }
      mode.moved = true;
      // The card follows the pointer; the run takes the new call order when the drag ends.
      const n = nodeById(mode.id), w = toWorld(ev.clientX, ev.clientY); if (!n) return;
      n.x = Math.round((w.x - mode.ox) / 10) * 10; n.y = Math.round((w.y - mode.oy) / 10) * 10;
      nodeEl(n.id).setAttribute('transform', `translate(${n.x},${n.y})`); moveEdgesOf(n.id);
    } else if (mode.type === 'link') {
      const a = nodeById(mode.from), w = toWorld(ev.clientX, ev.clientY);
      draft.setAttribute('d', bez(outPt(a), w, V(), 0).d);
      const over = document.elementFromPoint(ev.clientX, ev.clientY), tn = over && over.closest && over.closest('.node');
      document.querySelectorAll('.node.target').forEach((el) => el !== tn && el.classList.remove('target'));
      if (tn && tn.dataset.id !== mode.from) tn.classList.add('target');
    }
  });
  function endPointer(ev) {
    if (!ptrs.has(ev.pointerId)) return;
    ptrs.delete(ev.pointerId); svg.classList.remove('panning');
    const m = mode; if (!m) return;
    if (m.type === 'pinch') { if (ptrs.size < 2) mode = null; return; }
    mode = null;
    if (m.type === 'pan' && !m.moved) { if (linkFrom) setLink(null); else if (ctx.selected()) ctx.select(null); }
    if (m.type === 'drag' && m.moved) {
      // A move that reorders the calls of a router or a cascade is a model edit; any other move is layout.
      const res = session.dragged(m.before), notice = dragToast(res);
      if (notice) {
        const step = session.lastStep;
        if (res.reordered) ctx.toast(notice, () => tr('Undo', 'Отменить'), () => ctx.undoUntil(step));
        else ctx.toast(notice);
      }
      renderEdges(); ctx.renderLive(true); ctx.save();
    }
    if (m.type === 'link') {
      draft.setAttribute('d', ''); document.querySelectorAll('.node.target').forEach((el) => el.classList.remove('target'));
      const over = document.elementFromPoint(ev.clientX, ev.clientY), tn = over && over.closest && over.closest('.node');
      if (tn && tn.dataset.id !== m.from) addEdge(m.from, tn.dataset.id);
    }
  }
  svg.addEventListener('pointerup', endPointer); svg.addEventListener('pointercancel', endPointer);
  svg.addEventListener('wheel', (ev) => { ev.preventDefault(); zoomAt(ev.clientX, ev.clientY, Math.exp(-ev.deltaY * 0.0016)); }, { passive: false });
  gNodes.addEventListener('focusin', (ev) => {
    const ne = ev.target.closest('.node'), sel = ctx.selected();
    if (ne && ne.matches(':focus-visible') && (!sel || sel.id !== ne.dataset.id)) ctx.select({ kind: 'node', id: ne.dataset.id });
  });
  $('.zoom').addEventListener('click', (ev) => {
    const b = ev.target.closest('button'); if (!b) return; const r = svg.getBoundingClientRect();
    if (b.dataset.z === 'fit') fit(); else zoomAt(r.left + r.width / 2, r.top + r.height / 2, b.dataset.z === 'in' ? 1.25 : 0.8);
  });

  // One actionable observation from the same readings that light up the cards. Prefer
  // outages, then the longest queue, then errors. Full utilization alone is not a fault.
  const signal = $('#st-attention');
  signal.addEventListener('click', () => {
    const id = signal.dataset.node;
    if (signal.hidden || !nodeById(id)) return;
    ctx.select({ kind: 'node', id });
    if (!ctx.narrow()) reveal(id);
    nodeEl(id)?.focus({ preventScroll: true });
  });
  function renderSignal(item) {
    if (!item) { if (!signal.hidden) signal.hidden = true; return; }
    const { n, state, queued } = item;
    if (signal.dataset.node !== n.id) signal.dataset.node = n.id;
    if (signal.dataset.state !== state) signal.dataset.state = state;
    setText(signal.querySelector('strong'), displayName(n));
    const what = state === 'down' ? tr('Down', 'Отключён') :
      state === 'queue' ? message('{0} queued', 'В очереди {0}', num(queued)) : tr('Errors', 'Ошибки');
    setText(signal.querySelector('span'), what);
    const title = message('Inspect {0}', 'Открыть узел «{0}»', displayName(n));
    if (signal.title !== title) signal.title = title;
    if (signal.hidden) signal.hidden = false;
  }

  /* ---------- live state on cards and calls ---------- */
  function renderLive(force, started) {
    const G = graph(), t = session.sim.t, sel = ctx.selected();
    let attention = null;
    for (const n of G.nodes) {
      const el = nodeEl(n.id); if (!el) continue; const r = session.reading(n.id), k = kindOf(n.type);
      const loading = r.loadingUntil > t && !r.asleep;
      const hot = !r.down && !loading && !r.asleep && ((k === 'llm' && (r.queued > 0 || r.active >= n.p.maxSeqs)) || (k === 'service' && r.queued > 0));
      const err = !r.down && r.rateIn > 0.2 && r.rateErr / r.rateIn > 0.05;
      if (!sel && (r.down || err || (hot && r.queued))) {
        const state = r.down ? 'down' : hot && r.queued ? 'queue' : 'err';
        const priority = r.down ? 3 : state === 'queue' ? 2 : 1;
        if (!attention || priority > attention.priority || (state === 'queue' && priority === attention.priority && r.queued > attention.queued)) {
          attention = { n, state, priority, queued: r.queued };
        }
      }
      const cls = 'node' + (sel && sel.id === n.id ? ' sel' : '') + (r.down ? ' is-down' : '') + (r.asleep && !r.down ? ' is-asleep' : '') + (loading ? ' is-loading' : '') + (err ? ' is-err' : hot ? ' is-hot' : '') + (el.classList.contains('target') ? ' target' : '');
      if (el.getAttribute('class') !== cls) el.setAttribute('class', cls);
      const status = started || r.down || r.slow || r.bust || r.bloat || r.spikeUntil > t ? liveText(n, r, t) : idleText(n);
      fitStatus(el, status);
      let description = status;
      if (world.classList.contains('overview')) {
        const brief = el.querySelector('.brief'), text = briefText(n, r, t);
        if (text !== brief.textContent) {
          setText(brief, text);
          brief.removeAttribute('textLength');
          if (brief.getComputedTextLength() > W - 22) {
            brief.setAttribute('textLength', W - 22); brief.setAttribute('lengthAdjust', 'spacingAndGlyphs');
          }
        }
      }
      if (k === 'llm') {
        const cells = el.querySelectorAll('.cell'), per = n.p.maxSeqs / cells.length;
        const dec = r.active - r.pre - r.bat, toCells = (v, room) => Math.min(room, v ? Math.max(1, Math.round(v / per)) : 0);
        const dc = toCells(dec, cells.length), bc = toCells(r.bat, cells.length - dc), pc = toCells(r.pre, cells.length - dc - bc);
        const key = dc + '/' + bc + '/' + pc;
        if (n._c !== key || force) { n._c = key; cells.forEach((c, i) => c.setAttribute('class', 'cell' + (i < dc ? ' dec' : i < dc + bc ? ' bat' : i < dc + bc + pc ? ' pre' : ''))); }
        const kv = n.p.cacheK > 0 ? r.eKv : null;
        const top = Math.max(r.eSlot, r.ePre, kv || 0);
        const [mark, why] = boundText(!r.down && !r.asleep && top >= BOUND_AT ? bindOf(r.eSlot, r.ePre, kv, n.p.maxBatchedTokens > 0) : '');
        setText(el.querySelector('.bindtx'), mark); setText(el.querySelector('.bind > title'), why);
        const cap = n.p.cacheK * 1000;
        const track = +el.querySelector('.cachebg').getAttribute('width');
        el.querySelector('.cachebar').setAttribute('width', cap > 0 ? Math.min(track, track * r.kvUsed / cap) : 0);
        setText(el.querySelector('.cachelbl'), cacheCaption(n));
        const hits = !r.down && !loading && !r.asleep && r.sPrompt > 1 ? tr('hit ', 'попад. ') + pct(r.sCached / r.sPrompt) : '';
        setText(el.querySelector('.cachetx'), hits);
        description = [status, hits, why].filter(Boolean).join(' · ');
      } else if (k === 'service') {
        el.querySelector('.loadbar').setAttribute('width', Math.min(1, r.busy / Math.max(1, n.p.conc)) * (W - 22));
      }
      if (el.getAttribute('aria-description') !== description) el.setAttribute('aria-description', description);
    }
    renderSignal(attention);
    const roles = cascadeRoles();
    for (const e of G.edges) {
      const el = gEdges.querySelector(`.edge[data-id="${CSS.escape(e.id)}"]`); if (!el) continue; const er = session.edgeReading(e.id);
      const ro = roles.get(e.id) || ['', '']; setText(el.querySelector('.role'), ro[0]); setText(el.querySelector('title'), ro[1]);
      const live = started && er.rate >= 0.05, err = live && er.errRate / er.rate > 0.05;
      const d = er.rate > 40 ? '.35s' : er.rate > 8 ? '.6s' : er.rate > 1.5 ? '1s' : '1.8s';
      const key = (live ? 1 : 0) + (err ? 'e' : '') + d + (sel && sel.id === e.id ? 's' : '');
      if (e._c !== key) { e._c = key; el.setAttribute('class', 'edge' + (live ? ' live' : '') + (err ? ' err' : '') + (sel && sel.id === e.id ? ' sel' : '')); el.style.setProperty('--d', d); }
      setText(el.querySelector('.lbl'), live ? rate(er.rate) : '');
    }
  }

  return {
    renderNodes, renderEdges, rebuildNode, fitName, markSel, fit, fitAboveDrawer, reveal, restoreView, renderLive, displayName,
    addNode, addEdge, removeSel, duplicate, setLink, forgetLink, editModel, applyFault,
    get linking() { return linkFrom; },
    get measured() { const r = svg.getBoundingClientRect(); return r.width > 0 && r.height > 0; },
    get userMoved() { return userMoved; },
  };
}

module.exports = { createGraphView, W, nodeH, icon, caseNodeLabel, dragToast };
