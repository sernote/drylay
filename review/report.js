'use strict';
// The same labels, numeric evidence and copyable PR note for the editor and the command line.
// Round only for reading. Where rounding would hide a miss, show the size of the miss separately.
const { t } = require('../i18n.js');
const { BASIS } = require('../types.js');
const { getMetric, toDisplay } = require('../metrics/catalog.js');

const label = (k) =>
  ({
    ttft95: 'TTFT p95',
    ttft50: 'TTFT p50',
    tpot95: 'TPOT p95',
    tpot50: 'TPOT p50',
    e2e95: 'E2E p95',
    e2e50: 'E2E p50',
    okShare: t('Success', 'Успех'),
    perHour: t('Cost', 'Расходы'),
    perReq: t('Cost/request', 'Цена запроса'),
    perYear: t('Annual cost', 'За год'),
    perMTok: t('Output cost', 'Цена вывода'),
    util: t('Utilization', 'Загрузка'),
    peak: t('Peak load', 'Пик загрузки'),
    need: t('Nodes needed', 'Нужно нод'),
    nLlm: t('LLM nodes', 'LLM-ноды'),
    arr: t('Requests', 'Запросы'),
    hit: t('Cache hits', 'Из кэша'),
    tokPerSec: t('Output rate', 'Скорость выдачи'),
    bOk: t('Batch done', 'Пакетные · ОК'),
    bFail: t('Batch failed', 'Пакетные · сбой'),
  })[k] || k;

const transitionLabel = (x) =>
  ({
    different_workloads: t('Different traffic', 'Разный трафик'),
    fixed: t('Only B passes', 'Прошёл только B'),
    regression: t('Regression', 'Регрессия'),
    success_drop: t('Success fell', 'Успех снизился'),
    both_pass: t('Both pass', 'Оба прошли'),
    both_fail: t('Both miss', 'Оба не прошли'),
    missing: t('No measurement', 'Нет замера'),
  })[x];

const statusLabel = (x) =>
  ({
    pass: t('Pass', 'Пройдено'),
    fail: t('Fail', 'Не пройдено'),
    missing: t('Inconclusive', 'Недостаточно данных'),
  })[x];
const verdictLabel = (x) =>
  ({
    pass: t('B meets every required target', 'B проходит все обязательные проверки'),
    fail: t('B misses a required target', 'B не проходит проверку'),
    missing: t('Not enough data to judge B', 'Недостаточно данных для вывода о B'),
  })[x];

// Keep command arguments and the plan in machine syntax. Only display numbers use a locale.
const decimal = (x) => String(x).replace('.', t('.', ','));
function number(x, digits = 2) {
  if (!Number.isFinite(x)) return '—';
  return decimal(x !== 0 && Math.abs(x) < 10 ** -digits ? Number(x.toPrecision(3)) : Number(x.toFixed(digits)));
}
function value(k, x, { delta = false, precise = false, atLeast = false } = {}) {
  if (!Number.isFinite(x)) return '—';
  const sign = x < 0 ? '−' : x > 0 && delta ? '+' : '';
  const raw = Math.abs(toDisplay(k, x)),
    unit = getMetric(k).displayUnit;
  const n =
    (atLeast ? '≥' : '') +
    sign +
    (unit.startsWith('USD/') ? '$' : '') +
    (precise ? decimal(Number(raw.toPrecision(15))) : number(raw, k === 'perReq' ? 5 : 2));
  const u = {
    '%': delta ? t(' pp', ' п. п.') : '%',
    s: t(' s', ' с'),
    'ms/token': t(' ms/tok', ' мс/ток.'),
    'USD/h': t('/h', '/ч'),
    'USD/request': t('/req', '/запр.'),
    'USD/year': t('/yr', '/год'),
    'USD/1M output tokens': t('/M out', '/млн вых.'),
    'tokens/s': t(' tok/s', ' ток./с'),
    requests: '',
    nodes: '',
  };
  return n + (u[unit] ?? ' ' + unit);
}
function target(c) {
  const op = { '<=': '≤', '>=': '≥' }[c.op] || c.op;
  return (c.source ? c.source + ' · ' : '') + label(c.metric) + ' ' + op + ' ' + value(c.metric, c.threshold, { precise: true });
}

// The short agent answer and the PR note both fit a router, its policy, the connections and the replica.
const shortChanges = (r) => r.changes.slice(0, 8);
function changeText(x) {
  const val = (v) => (v == null ? '∅' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const id = x.node == null ? '' : x.node + '.';
  return id + x.field + '  ' + val(x.from) + ' → ' + val(x.to);
}
function focus(r) {
  let best,
    tightest = Infinity;
  for (const point of r.points) {
    if (!point.required || point.b.status !== r.verdict) continue;
    for (const [index, check] of point.b.checks.entries()) {
      if (check.status !== r.verdict) continue;
      const condition = r.conditions[index],
        item = { point, index, check, condition };
      if (r.verdict !== 'pass') return item;
      // For a success floor, compare spare failure budget to allowed failures. A perfect score
      // leaves all of that budget, even when the floor is close to one. Equality is always tight.
      const floor = condition.unit === 'share' && condition.op.startsWith('>');
      const scale = floor ? 1 - condition.threshold : Math.abs(condition.threshold);
      const margin = check.margin === 0 ? 0 : check.margin / scale;
      if (!best || margin < tightest) {
        best = item;
        tightest = margin;
      }
    }
  }
  return best;
}
function witness(c, check) {
  const result = value(c.metric, check.worst, { atLeast: check.atLeast });
  const gap =
    check.margin == null
      ? statusLabel('missing')
      : check.margin === 0 && check.status === 'fail'
        ? t('strict boundary', 'строгая граница')
        : t('margin ', 'запас ') + value(c.metric, check.margin, { delta: true });
  return 'seed ' + check.seed + ' · ' + result + ' · ' + gap;
}
// Load lists on the command line use plain decimals. Keep a tiny imported multiplier reproducible.
function loadLiteral(n) {
  const [mantissa, exponent] = String(n).split('e-');
  if (!exponent) return mantissa;
  return '0.' + '0'.repeat(Number(exponent) - 1) + mantissa.replace('.', '');
}
function replayFlags(point, check) {
  return '--loads ' + loadLiteral(point.load) + ' --seed ' + check.seed + ' --seeds 1';
}
function headline(r) {
  const { point, check, condition } = focus(r);
  return decimal(point.load) + '× · ' + target(condition) + ' · ' + witness(condition, check);
}

// Give a target selector, never a command or a threshold chosen on the user's behalf.
function successHint(client) {
  if (client == null) return t(' Include an okShare target.', ' Задайте цель по okShare.');
  if (!/^[\p{L}\p{N}_.:~-]{1,100}$/u.test(client))
    return t(' Set an okShare floor for this client.', ' Задайте нижнюю границу okShare для этого клиента.');
  const selector = 'source:' + client + '.okShare';
  return t(' Set a floor for ', ' Задайте нижнюю границу для ') + selector + '.';
}

// The dialog and PR note surface these cautions next to the verdict, before any averages.
function cautions(r) {
  const list = [];
  const loss = r.points
    .filter((p) => p.required && p.successDrop)
    .sort((p, q) => q.successDrop.a - q.successDrop.b - (p.successDrop.a - p.successDrop.b))[0];
  if (loss) {
    const { seed, a, b, client, name } = loss.successDrop;
    const scope = client == null ? '' : t(' · client ', ' · клиент ') + (name ? name + ' (' + client + ')' : client);
    const guarded = r.conditions.some(
      (c) => c.metric === 'okShare' && c.op.startsWith('>') && c.sourceIds?.a === client && c.sourceIds?.b === client
    );
    list.push(
      decimal(loss.load) +
        '× · seed ' +
        seed +
        scope +
        t(' · Success fell ', ' · Доля успеха упала ') +
        value('okShare', a) +
        ' → ' +
        value('okShare', b) +
        t('. Latency covers successful requests only.', '. Задержку считаем только по успешным запросам.') +
        (guarded ? '' : successHint(client))
    );
  }
  const serial = ['a', 'b'].filter((k) => r.assumptions[k].serialCalls);
  if (serial.length)
    list.push(
      serial.join(' / ').toUpperCase() + t(
        ' · Multiple LLMs are called in sequence. To split traffic, use a router.',
        ' · Несколько LLM вызываются последовательно. Для распределения трафика добавьте роутер.'
      )
    );
  if (!r.trafficMatched)
    list.push(
      t(
        'The inputs, windows or arrivals differ. Do not attribute the delta to the change alone.',
        'Различаются входные данные, окна или число запросов. Разницу нельзя объяснить только изменением схемы.'
      )
    );
  return list;
}
function warnings(r) {
  const list = cautions(r);
  const both = r.points
    .filter((p) => p.bothSaturated)
    .map((p) => decimal(p.load) + '×')
    .join(', ');
  if (both)
    list.push(
      both +
        t(
          ' · Both pools saturated on a paired seed. Compare completions and rejections before interpreting latency.',
          ' · Оба пула перегружены на одном и том же seed. Прежде чем сравнивать задержку, сверьте число завершённых и отклонённых запросов.'
        )
    );
  else if (r.points.some((p) => p.a.saturated || p.b.saturated))
    list.push(
      t(
        'A GPU pool saturated in at least one run. The estimated size there is a lower bound.',
        'Хотя бы в одном прогоне пул GPU перегружен. Оценка размера пула там даёт нижнюю границу.'
      )
    );
  if (r.points.some((p) => p.a.kvUnfit || p.b.kvUnfit))
    list.push(
      t(
        'Some requests do not fit in one node’s KV cache. More replicas alone may not help.',
        'Есть запросы, которые не помещаются в KV-кэш одного узла. Добавление реплик может не помочь.'
      )
    );
  if (r.points.some((p) => [p.a, p.b].some((s) => s.checks.some((c) => c.missing))))
    list.push(
      t(
        'Some targets lack samples. Check arrivals, completions and the measurement window.',
        'Для части целей нет замеров. Проверьте число входящих и завершённых запросов и длину окна.'
      )
    );
  return list;
}

function windowText(p) {
  const window = (side) =>
    number(side.duration) +
    t(' s', ' с') +
    (side.warmup
      ? t(' after ', ' после ') + number(side.warmup) + t(' s warmup', ' с прогрева')
      : t(' · no warmup', ' · без прогрева'));
  return window(p.a) === window(p.b) ? window(p.a) : 'A ' + window(p.a) + ' / B ' + window(p.b);
}
function seedText(run) {
  return 'seed ' + run.seed + (run.seeds > 1 ? '–' + (run.seed + run.seeds - 1) : '');
}
function eventText(e) {
  switch (e.m) {
    case 'spike': return t('spike ×3 for ', 'всплеск ×3 на ') + decimal(e.a) + t(' s', ' с');
    case 'kill': return t('offline', 'отключение');
    case 'restore': return t('back online', 'включение');
    case 'flush': return t('cache flush', 'очистка кэша');
    case 'setSlow': return e.a ? t('slowdown', 'замедление') : t('normal speed', 'обычная скорость');
    case 'flag': {
      const [flag, on] = e.a;
      if (flag === 'bust') return on ? t('changing prefix', 'меняющийся префикс') : t('stable prefix', 'постоянный префикс');
      if (flag === 'bloat') return on ? t('longer prompt', 'длинный промпт') : t('normal prompt', 'обычный промпт');
    }
  }
  return e.m;
}
function assumptionsText(side) {
  const text = side.nodes
    .filter((n) => n.type === 'source' || n.values.rps != null || n.values.rows != null)
    .map((n) => {
      const v = n.values;
      const profile = v.profile === 'flat' ? t('steady', 'ровная нагрузка')
        : v.profile === 'day' ? t('daytime peak', 'пик днём') : v.profile;
      return (
        n.id +
        ' ' +
        (v.rows != null
          ? v.rows + t(' rows', ' строк') + ' ×' + decimal(v.traceRate)
          : decimal(v.rps) +
            ' RPS · ' +
            v.prompt +
            '/' +
            v.out +
            t(' tokens in/out', ' ток. вх./вых.') +
            (profile ? ' · ' + profile : ''))
      );
    });
  for (const e of side.events)
    text.push(e.id + ' · ' + decimal(e.t) + t(' s', ' с') + ' · ' + eventText(e));
  return text.join(' / ');
}

// Keep scenario strings inert on a PR, including pipes, HTML, hard breaks and code spans.
const safe = (v) =>
  String(v)
    .replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\|\x60*_[\]~])/g, '\\$1')
    .replace(/@/g, '&#64;');
const brief = (s) => safe(s.length <= 220 ? s : s.slice(0, 217) + '…');
function markdown(r, { planCommand } = {}) {
  const out = ['## Drylay · ' + verdictLabel(r.verdict), '', '**' + safe(headline(r)) + '**', ''];
  const important = cautions(r);
  for (const text of important) out.push('> ' + safe(text), '');
  if (r.changes.length) {
    const shown = shortChanges(r);
    for (const x of shown) out.push('- ' + brief(changeText(x)));
    const omitted = r.changes.length - shown.length;
    if (omitted) out.push('- +' + omitted + t(' more changes', ' других изменений'));
  } else out.push(t('No effective differences detected.', 'Различий в параметрах и вызовах нет.'));
  out.push(
    '',
    t(
      'B must meet every target on every seed at each required load. Stress points are informational.',
      'На обязательных нагрузках B должен выполнить все условия в каждом прогоне. Дополнительные точки на итог не влияют.'
    ),
    r.conditions.map((c) => safe(target(c))).join(' · '),
    '',
    t(
      '| Load | Role | Outcome | A passed | B passed | TTFT p95 | E2E p95 | Success | Cost/h |',
      '| Нагрузка | Роль | Итог | Прошли A | Прошли B | TTFT p95 | E2E p95 | Успех | Цена/ч |'
    ),
    '|---:|---|---|---:|---:|---:|---:|---:|---:|'
  );
  for (const p of r.points) {
    const pair = (k) => value(k, p.a.mean[k]) + ' → ' + value(k, p.b.mean[k]);
    const passed = (side) => side.passed + '/' + r.run.seeds;
    out.push(
      '| ' +
        [
          decimal(p.load) + '×',
          p.required ? t('Required', 'Обяз.') : t('Stress', 'Доп.'),
          transitionLabel(p.transition),
          passed(p.a),
          passed(p.b),
          ...['ttft95', 'e2e95', 'okShare', 'perHour'].map(pair),
        ].join(' | ') +
        ' |'
    );
  }
  out.push(
    '',
    t(
      'A → B shows means across measured seeds. Success counts completed requests. Decisions use unrounded values.',
      'A → B показывает средние по прогонам с данными. Доля успеха считается среди завершённых запросов. Проверка идёт до округления.'
    ),
    '',
    t('### Worst observations for B', '### Худшие результаты B'),
    ''
  );
  const windows = new Set(r.points.map(windowText));
  for (const p of r.points) {
    for (const [i, c] of r.conditions.entries()) {
      const x = p.b.checks[i];
      if (!p.required && x.status === 'pass') continue;
      out.push(
        '- ' +
          [
            decimal(p.load) + '×',
            p.required ? '' : t('stress', 'доп.'),
            safe(target(c)),
            statusLabel(x.status),
            witness(c, x),
            windows.size > 1 ? windowText(p) : '',
          ]
            .filter(Boolean)
            .join(' · ')
      );
    }
  }
  out.push(
    '',
    ...(r.warnings || warnings(r)).slice(important.length).map((s) => '> ' + safe(s) + '\n'),
    t('### Reproduce', '### Как повторить'),
    '',
    [
      seedText(r.run),
      windows.size === 1 ? [...windows][0] : '',
      r.budget.runs + t(' simulations', ' прогонов'),
      'A ' + BASIS[r.basis.a] + ' / B ' + BASIS[r.basis.b],
      r.buildId ? 'build ' + safe(r.buildId.slice(0, 12)) : '',
    ]
      .filter(Boolean)
      .join(' · ')
  );
  const a = assumptionsText(r.assumptions.a),
    b = assumptionsText(r.assumptions.b);
  if (a) out.push('', (a === b ? 'A/B ' : 'A ') + brief(a));
  if (b && a !== b) out.push('', 'B ' + brief(b));
  if (r.link)
    out.push('', '[' + t('Open this plan', 'Открыть план') + '](' + r.link.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')');
  if (planCommand)
    out.push(
      '',
      t('Attach the saved plan and run', 'Приложите сохранённый план и выполните') + ' `' + planCommand + ' review --spec review.json`.'
    );
  if (r.verdict !== 'pass') {
    const { point, check } = focus(r);
    out.push(
      '',
      t(
        'To isolate this observation, replace load and seed options with',
        'Для повтора одного замера замените параметры нагрузок и прогонов на'
      ) +
        ' `' +
        replayFlags(point, check) +
        '`.'
    );
  }
  out.push(
    '',
    t(
      'Simulation under the listed assumptions. Validate against measurements before rollout.',
      'Это симуляция при указанных допущениях. Перед выкладкой сверьте прогноз с замерами.'
    )
  );
  return out.join('\n');
}

module.exports = {
  label,
  transitionLabel,
  statusLabel,
  verdictLabel,
  number,
  decimal,
  value,
  target,
  changeText,
  shortChanges,
  focus,
  witness,
  headline,
  loadLiteral,
  replayFlags,
  cautions,
  warnings,
  windowText,
  seedText,
  assumptionsText,
  markdown,
};
