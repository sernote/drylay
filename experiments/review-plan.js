'use strict';
// Input contract shared by the command, the board and the portable review file.
// No file access here: a plan can never ask its recipient to read a local path.
const { getMetric } = require('../metrics/catalog.js');
const { STEP, kindOf } = require('../sim.js');
const { eventIssue } = require('../types.js');
const { SOURCE_KEYS, plan, resolveSlo } = require('./run.js');
const { applySet, cloneGraph } = require('./variants.js');
const { CAPACITY } = require('./limits.js');

const LIMITS = Object.freeze({ points: 12, seeds: 20, goals: 12, multiplier: 64, steps: CAPACITY.steps, arrivals: 5000000 });
const DEMO = Object.freeze({ slug: 'gpu-burst-to-api', loads: [1], stress: [0.5, 1.5, 2], slo: 'ttft95<=1,perHour<=20,okShare>=99' });
const decimal = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
class ReviewError extends Error {
  constructor(code, field, message) {
    super(typeof message === 'string' ? message : message.en + (message.detail || ''));
    this.code = code;
    this.field = field;
    this.ru = typeof message === 'string' ? message : message.ru + (message.detail || '');
  }
}
function invalid(field, message, code = 'invalid_review') {
  throw new ReviewError(code, field, message);
}

function parseLoads(value, field = '--loads') {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',').map((s) => (decimal.test(s.trim()) ? Number(s) : NaN))
      : [];
  if (
    !list.length ||
    list.length > LIMITS.points ||
    list.some((n, i) => !Number.isFinite(n) || n <= 0 || n > LIMITS.multiplier || (i && n <= list[i - 1]))
  ) {
    invalid(
      field,
      {
        en: 'List increasing positive multipliers up to 64, e.g. 0.5,1,1.5.',
        ru: 'Укажите множители по возрастанию от 0 до 64 без нуля. Запятая разделяет значения, точка — дробную часть. Пример 0.5,1,1.5.',
      },
      'invalid_loads'
    );
  }
  return list.slice();
}

// Shares follow the CLI rule (>1 denotes percent). An explicit percent sign always denotes percent.
function parseGoals(slo) {
  const bad = (x) =>
    invalid(
      '--slo',
      {
        en: 'Expected a measurable target such as ttft95<=1,okShare>=99.5. Check: ',
        ru: 'Ожидается условие вида ttft95<=1,okShare>=99.5. Проверьте: ',
        detail: String(x).slice(0, 150),
      },
      'invalid_condition'
    );
  if (slo == null || (typeof slo === 'string' && !slo.trim()))
    invalid(
      '--slo',
      { en: 'Set a target with --slo "ttft95<=1,okShare>=99".', ru: 'Задайте цель через --slo "ttft95<=1,okShare>=99".' },
      'invalid_condition'
    );
  if (typeof slo !== 'string' || slo.length > 2048) bad(slo);
  const parts = slo.split(',');
  if (parts.length > LIMITS.goals)
    invalid('--slo', { en: 'Use up to 12 conditions.', ru: 'Допускается до 12 условий.' }, 'invalid_condition');
  return parts.map((x) => {
    const m = /^\s*(?:source:(.+)\.)?(\w+)\s*(<=|>=|<|>)\s*([\d.]+)\s*(%?)\s*$/.exec(x);
    if (!m || !decimal.test(m[4]) || !Number.isFinite(+m[4])) bad(x);
    const source = m[1]?.trim(),
      k = m[2],
      metric = getMetric(k),
      n = +m[4];
    if (!metric?.slo || (m[1] && (!source || !SOURCE_KEYS.includes(k)))) bad(x);
    const share = metric.displayUnit === '%';
    if ((m[5] && !share) || (share && n > 100)) bad(x);
    // Shift the decimal point on the input string so 99.9% and 999/1000 have the same
    // nearest double. Parsing 99.9 first and then dividing by 100 rounds twice.
    const v = share && (m[5] || n > 1) ? Number(m[4] + 'e-2') : n;
    if (v === 0 && /[1-9]/.test(m[4])) bad(x);
    return { ...(source ? { source } : {}), k, op: m[3], v };
  });
}

function settings(o) {
  if (!object(o)) invalid('run', { en: 'Missing run settings.', ru: 'Нет параметров прогона.' });
  const loads = parseLoads(o.loads === undefined ? [1] : o.loads);
  const stress = o.stress === undefined || (Array.isArray(o.stress) && !o.stress.length) ? [] : parseLoads(o.stress, '--stress');
  if (loads.length + stress.length > LIMITS.points || loads.some((n) => stress.includes(n))) {
    invalid(
      '--stress',
      {
        en: 'Use at most 12 points in total. Required and stress loads must not overlap.',
        ru: 'Всего до 12 точек. Обязательные и дополнительные нагрузки не должны совпадать.',
      },
      'invalid_loads'
    );
  }
  const { seed = 7, seeds = 3, duration = null, warmup = null, slo } = o;
  if (!Number.isInteger(seeds) || seeds < 1 || seeds > LIMITS.seeds)
    invalid('--seeds', { en: 'Use 1 to 20 seeds.', ru: 'Укажите от 1 до 20 прогонов.' }, 'invalid_number');
  if (!Number.isSafeInteger(seed) || seed < 1 || seed + seeds - 1 > 0xffffffff)
    invalid(
      '--seed',
      { en: 'Seeds must be in 1…4294967295.', ru: 'Все seed должны быть в диапазоне 1…4294967295.' },
      'invalid_number'
    );
  for (const [field, n, min] of [
    ['--duration', duration, STEP],
    ['--warmup', warmup, 0],
  ]) {
    if (n !== null && (!Number.isFinite(n) || n < min || Math.abs(n / STEP - Math.round(n / STEP)) > 1e-7)) {
      invalid(
        field,
        {
          en: 'Use seconds in steps of 0.01. The measurement window must be positive.',
          ru: 'Укажите секунды с шагом 0,01. Окно замера должно быть положительным.',
        },
        'invalid_duration'
      );
    }
  }
  parseGoals(slo);
  return { loads, stress, slo, seed, seeds, duration, warmup };
}

const sources = (g) => g.nodes.filter((n) => kindOf(n.type) === 'source');
const basis = (g) => (g.lowered ? 'assumed' : g.basis || 'assumed');
function checkGraph(g, field) {
  if (g.cfg.thr != null && (g.cfg.thr < 10 || g.cfg.thr > 100))
    invalid('cfg.thr', { en: 'Set cfg.thr between 10 and 100.', ru: 'Задайте cfg.thr в диапазоне от 10 до 100.' }, 'override_range');
  if (!sources(g).length)
    invalid(field, { en: 'Add a client to generate traffic.', ru: 'Добавьте клиента, чтобы создать трафик.' }, 'no_source');
  if (sources(g).some((n) => typeof n.trace === 'string' || (n.traceFile && !n.trace))) {
    invalid(
      field,
      {
        en: 'A local traffic file needs the CLI. Embed trace rows for offline replay.',
        ru: 'Для файловой записи трафика нужен CLI. Встройте строки записи в JSON для автономного повтора.',
      },
      'trace_unavailable'
    );
  }
  for (const e of g.events || []) {
    const issue = eventIssue(g, e);
    if (issue || (e.sec != null && !(Number.isFinite(e.sec) && e.sec > 0)))
      invalid(
        '--event',
        issue?.message || { en: 'Use a positive event duration.', ru: 'Задайте положительную длительность события.' },
        'invalid_event'
      );
  }
  if (new Set(g.nodes.map((n) => n.id)).size !== g.nodes.length)
    invalid(field, { en: 'Duplicate node ID after overrides.', ru: 'После правок повторяется ID узла.' }, 'duplicate_node');
}

// Build the entire schedule before spending the first simulator step. A trace changes its window with its speed.
function prepare(a, b, options) {
  const run = settings(options),
    goals = parseGoals(run.slo);
  let steps = 0,
    arrivals = 0;
  const sides = {};
  for (const [id, g] of Object.entries({ a, b })) {
    checkGraph(g, id);
    sides[id] = resolveSlo(goals, g);
  }
  const slots = [...run.loads, ...run.stress].map((load) => {
    const windows = {};
    for (const [id, g] of Object.entries({ a, b })) {
      const graph = scaled(g, load),
        w = plan(graph, run);
      if (sources(graph).some((n) => n.trace && n.traceRate != null && (!Number.isFinite(n.traceRate) || n.traceRate <= 0)))
        invalid('--loads', { en: 'Invalid trace speed.', ru: 'Неверная скорость повтора трафика.' }, 'invalid_trace_speed');
      steps += run.seeds * (Math.round(w.duration / STEP) + Math.round(w.warmup / STEP));
      for (const n of sources(graph)) arrivals += run.seeds * (n.trace ? n.trace.length : n.p.rps * (w.duration + w.warmup));
      windows[id] = w;
    }
    return { load, required: run.loads.includes(load), windows };
  });
  if (!Number.isSafeInteger(steps) || steps > LIMITS.steps || !Number.isFinite(arrivals) || arrivals > LIMITS.arrivals) {
    invalid(
      'run',
      {
        en: 'Over 12M simulation steps or 5M nominal arrivals. Reduce loads, seeds or the window.',
        ru: 'Больше 12 млн шагов или 5 млн расчётных запросов. Сократите число точек, число прогонов или окно.',
      },
      'review_limit'
    );
  }
  return { run, goals, sides, slots, budget: { runs: slots.length * run.seeds * 2, steps, nominalArrivals: Math.ceil(arrivals) } };
}
function scaled(g, load) {
  const copy = cloneGraph(g);
  applySet(copy, 'traffic=' + load);
  return copy;
}

module.exports = { LIMITS, DEMO, ReviewError, invalid, parseLoads, parseGoals, settings, prepare, scaled, basis, sources, checkGraph };
