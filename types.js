/* drylay — типы узлов, шаблоны и проверка сценария. Общий код для браузера и CLI, не зависит от DOM.
   Фасад: подставляет штатный каталог нод в инструменты сценария и сохраняет прежние экспорты. */
const { registry } = require('./nodes/index.js');
const doc = require('./scenario/document.js');
const i18n = require('./i18n.js');
const typeText = i18n.t;
const { TYPES, SVC, TERMINAL, MODEL_KEYS, defaults, edgeProblem, eventProblem, eventIssue, sanitize, lint, refreshLocale } = doc.createScenarioTools(registry);
i18n.onChange(refreshLocale);   // одна живая привязка к языку: подписи штатных типов меняются на месте
const { normalizeTraceRow, TRACE_CLOCK, exportScenario, EVENTS, BASIS, BASIS_HINT, clamp, reaches, planOf, newId } = doc;

/* ---------- шаблоны ---------- */
function template(name, dir) {
  const N = [], E = [], v = dir === 'v';
  const add = (type, title, rank, lane, p = {}) => {
    const id = 'n' + (N.length + 1), h = type === 'llm' ? 104 : SVC(type) ? 62 : 54;
    const x = v ? 20 + lane * 200 : 40 + rank * 240, y = v ? 20 + rank * 124 : 30 + lane * 140 + (104 - h) / 2;
    N.push({ id, type, name: title, x: Math.round(x / 10) * 10, y: Math.round(y / 10) * 10, p: { ...defaults(type), ...p } }); return id;
  };
  const link = (a, b) => E.push({ id: 'e' + (E.length + 1), from: a, to: b });
  if (name === 'platform') {
    // Two nodes at about 65 % peak, under the 75 % target, with a slower external API for overflow: taking a node down
    // sends traffic to the API and makes both latency and spending worse, the first thing a new visitor tries.
    const n1 = add('source', typeText('Product apps', 'Продуктовые сервисы'), 0, 0.4, { rps: 4, prompt: 3000, sharedPct: 65, prefixes: 5, out: 250 });
    const n2 = add('source', typeText('Assistant', 'Ассистент'), 0, 1.9, { rps: 0.2, prompt: 2500, sharedPct: 70, prefixes: 4, out: 300, timeout: 120 });
    const n3 = add('gateway', typeText('LLM gateway', 'LLM-шлюз'), 2, 0.8, { limit: 25 });
    const n4 = add('agent', typeText('Agent', 'Агент'), 1, 1.9, { steps: 3 });
    const n5 = add('tools', typeText('Tools', 'Инструменты'), 2, 2.5);
    const n6 = add('router', typeText('Router', 'Роутер'), 3, 1.1, { strategy: 'affinity', failover: true, burst: true });
    const n7 = add('llm', 'LLM-1', 4, 0);
    const n8 = add('llm', 'LLM-2', 4, 1.1);
    const n9 = add('api', typeText('External API', 'Внешний API'), 4, 2.2, { ttftMs: 1200, tps: 45 });
    link(n1, n3); link(n3, n6); link(n2, n4); link(n4, n3); link(n4, n5);
    link(n6, n7); link(n6, n8); link(n6, n9);
  } else if (name === 'gateway') {
    const s = add('source', typeText('Product teams', 'Продуктовые команды'), 0, 1), g = add('gateway', typeText('LLM gateway', 'LLM-шлюз'), 1, 1);
    const r = add('router', typeText('Router', 'Роутер'), 2, 1, { strategy: 'affinity' });
    link(s, g); link(g, r);
    [0, 1, 2].forEach((i) => link(r, add('llm', 'LLM-' + (i + 1), 3, i)));
  } else if (name === 'rag') {
    const s = add('source', typeText('Knowledge base search', 'Поиск по базе знаний'), 0, 1.5, { rps: 2, prompt: 6000, sharedPct: 25, prefixes: 4 });
    const g = add('gateway', typeText('LLM gateway', 'LLM-шлюз'), 1, 1.5), o = add('service', typeText('RAG service', 'RAG-сервис'), 2, 1.5);
    link(s, g); link(g, o);
    link(o, add('embedder', typeText('Embedder', 'Эмбеддер'), 3, 0)); link(o, add('vectordb', typeText('Vector database', 'Векторная БД'), 3, 1)); link(o, add('reranker', typeText('Reranker', 'Реранкер'), 3, 2));
    const r = add('router', typeText('Router', 'Роутер'), 3, 3); link(o, r);
    link(r, add('llm', 'LLM-1', 4, 2.5)); link(r, add('llm', 'LLM-2', 4, 3.5));
  } else if (name === 'agent') {
    const s = add('source', typeText('Assistant chat', 'Чат с ассистентом'), 0, 1, { rps: 2, prompt: 4000, sharedPct: 60, prefixes: 5, out: 400, timeout: 120 });
    const g = add('gateway', typeText('LLM gateway', 'LLM-шлюз'), 1, 1), a = add('agent', typeText('Agent', 'Агент'), 2, 1);
    const r = add('router', typeText('Router', 'Роутер'), 3, 1, { strategy: 'affinity' });
    link(s, g); link(g, a); link(a, r); link(a, add('tools', typeText('Tools', 'Инструменты'), 3, 2.2));
    [0, 1, 2].forEach((i) => link(r, add('llm', 'LLM-' + (i + 1), 4, i)));
  } else if (name === 'day') {
    const s = add('source', typeText('Chat (daytime peak)', 'Чат, пик днём'), 0, 0.6, { rps: 10, profile: 'day', nightPct: 10 });
    const b = add('source', typeText('Batch labeling', 'Разметка, пакетная'), 0, 1.8, { rps: 1.5, klass: 'batch', deadline: 1500 });
    const g = add('gateway', typeText('LLM gateway', 'LLM-шлюз'), 1, 1.2), r = add('router', typeText('Router', 'Роутер'), 2, 1.2);
    link(s, g); link(b, g); link(g, r);
    [0, 1, 2].forEach((i) => link(r, add('llm', 'LLM-' + (i + 1), 3, i, { sleepAfter: 60 })));
    link(r, add('api', typeText('External API', 'Внешний API'), 3, 3.2));
  }
  return { dir: v ? 'v' : 'h', basis: 'assumed', cfg: { thr: 75 }, nodes: N, edges: E };
}

module.exports = { normalizeTraceRow, TRACE_CLOCK, exportScenario, TYPES, SVC, TERMINAL, EVENTS, EVENT_ACTION: doc.EVENT_ACTION, BASIS, BASIS_HINT, MODEL_KEYS, defaults, clamp, sanitize, lint, eventProblem, eventIssue, edgeProblem, reaches, template, planOf, newId };
