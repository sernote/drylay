'use strict';
// Review states are projections of the same result as --json. The chart is discrete: each row is
// one real load, with no implied line between simulations. The strip below it answers a different
// question (means, rather than the observations that decide the gate).
const { tr, esc, message } = require('./format.js');
const { kindOf } = require('../sim.js');
const { BASIS, TYPES, planOf } = require('../types.js');
const { getMetric } = require('../metrics/catalog.js');
const { diff } = require('../experiments/review-diff.js');
const {
  label,
  transitionLabel,
  statusLabel,
  verdictLabel,
  value,
  target,
  changeText,
  focus,
  decimal,
  cautions,
  windowText,
  seedText,
  assumptionsText,
  number,
} = require('../review/report.js');

function loadRole(required) {
  return required ? tr('Required', 'Обяз.') : tr('Optional', 'Доп.');
}
function icon(status) {
  const path = { pass: 'M5 10l3 3 7-7', fail: 'M10 5v6M10 14v.5', missing: 'M6 10h8' }[status];
  return `<svg class="rv-mark" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9"/><path d="${path}"/></svg>`;
}
function differences(changes) {
  const title = changes.length
    ? message('Changes from A to B · {0}', 'Изменения в B · {0}', changes.length)
    : tr('No changes detected', 'Нет изменений');
  const lines = changes
    .slice(0, 20)
    .map((x) => `<li>${esc(changeText(x).slice(0, 320))}</li>`)
    .join('');
  return `<details class="rv-diff"><summary>${title}</summary>${
    lines
      ? '<ul>' + lines + '</ul>'
      : '<p>' + tr('Edit B on the board or select another comparison.', 'Измените B на схеме или выберите другое сравнение.') + '</p>'
  }
    ${changes.length > 20 ? '<p>' + tr('See the report JSON for every change.', 'Все изменения есть в JSON отчёта.') + '</p>' : ''}</details>`;
}
// Prefer the setting that actually differs to two identical inventories. The
// router's API fallback is a separate choice from its selection strategy.
function hardware(g, changes) {
  const of = (k) => g.nodes.filter((n) => kindOf(n.type) === k);
  const llm = of('llm'),
    apis = of('api').length,
    slots = llm.reduce((s, n) => s + n.p.maxSeqs, 0);
  const routers = of('router');
  const strategy = (n) =>
    TYPES[n.type].fields.find((f) => f.k === 'strategy')?.options?.find(([id]) => id === n.p.strategy)?.[1] || n.p.strategy;
  const policies = [...new Set(routers.map(strategy))].slice(0, 2).join(', ');
  const equipment = [llm.length ? llm.length + ' LLM' : '', apis ? apis + ' API' : ''].filter(Boolean).join(' + ');
  let heading = equipment || message('Nodes · {0}', 'Узлы · {0}', g.nodes.length);
  let note = [slots ? message('Slots · {0}', 'Слоты · {0}', slots) : '', policies].filter(Boolean).join(' · ');
  const change = changes.find((x) => ['strategy', 'burst', 'cacheK', 'rps'].includes(x.field));
  const node = change && g.nodes.find((n) => n.id === change.node);
  if (node && !changes.some((x) => x.field === 'type')) {
    const k = kindOf(node.type);
    if (k === 'router' && ['strategy', 'burst'].includes(change.field)) {
      const services = new Set(of('api').map((n) => n.id));
      const api = g.edges.some((e) => e.from === node.id && services.has(e.to));
      const spill = api && node.p.burst && !['standby', 'cascade'].includes(node.p.strategy);
      note = [heading, spill ? tr('Spill to API', 'Перелив в API') : ''].filter(Boolean).join(' · ');
      heading = strategy(node);
    } else if (k === 'llm' && change.field === 'cacheK') {
      note = node.name;
      heading = 'KV · ' + decimal(node.p.cacheK) + 'k';
    } else if (k === 'source' && change.field === 'rps') {
      note = node.name;
      heading = decimal(node.p.rps) + ' RPS';
    }
  }
  return { units: llm.length, apis, equipment: heading, note };
}

function rig(g, side, changes) {
  const { units, apis, equipment, note } = hardware(g, changes);
  const chips = Array.from({ length: Math.min(units, 8) }, () => '<i></i>').join('');
  return `<div class="rv-rig rv-${side.toLowerCase()}">
    <span class="rv-side">${side}</span>
    <div class="rv-boxes" aria-hidden="true">${chips}${units > 8 ? '…' : ''}${apis ? '<b>API</b>' : ''}</div>
    <strong>${esc(equipment)}</strong><small>${esc(note)}</small></div>`;
}

function trafficText(g) {
  const sources = g.nodes.filter((n) => kindOf(n.type) === 'source');
  const events = planOf(g);
  return (
    sources
      .slice(0, 4)
      .map((n) => {
        const load = n.trace
          ? message('{0} trace rows', 'Строк в трассе · {0}', n.trace.length)
          : decimal(n.p.rps) + ' RPS' + (n.p.profile === 'day' ? tr(' peak', ' в пике') : '');
        const spike = !n.trace && events.find((e) => e.id === n.id && e.m === 'spike');
        const peak = spike ? message('3× at {0}–{1} s', 'всплеск ×3 на {0}–{1} с', decimal(spike.t), number(spike.t + spike.a)) : '';
        return [n.name, load, peak].filter(Boolean).map(esc).join(' · ');
      })
      .join('   /   ') + (sources.length > 4 ? ' …' : '')
  );
}
function preview(pair, description) {
  const { a, b } = pair;
  const { changes, trafficReasons } = diff(a, b);
  return `<div class="rv-preview">
    <span class="rv-overline">${tr('Comparison plan', 'План сравнения')}</span>
    <h3>${esc(description)}</h3>
    <div class="rv-rigs">${rig(a, 'A', changes)}<span aria-hidden="true">→</span>${rig(b, 'B', changes)}</div>
    <p class="rv-traffic">${trafficReasons.length ? tr('Traffic differs between A and B.', 'Трафик A и B различается.') : trafficText(a)}</p>
    <p class="rv-note">${tr(
      'B must meet every target in every run at the required loads. Stress tests show the limits of the design and do not affect the verdict.',
      'B должен выполнить все цели в каждом прогоне при обязательной нагрузке. Дополнительные нагрузки показывают, где схема перестанет справляться. На итог они не влияют.'
    )}</p>
    ${differences(changes)}
  </div>`;
}

// The headline always follows the deciding check. With a pass, start the plot on
// the first measured change, even if the smallest margin belongs to a flat metric.
function initialChart(r, first) {
  if (r.verdict !== 'pass' || !first.point.trafficMatched) return first.index;
  const index = first.point.a.checks.findIndex((a, i) => {
    const b = first.point.b.checks[i];
    return a.worst != null && b.worst != null && a.worst !== b.worst;
  });
  return index < 0 ? first.index : index;
}

function summary(pair, name, r, selected) {
  const point = r.points[selected];
  const cards = ['a', 'b']
    .map((side) => {
      const { equipment, note } = hardware(pair[side], r.changes);
      return `<div class="rv-compact rv-${side}"><span class="rv-side">${side.toUpperCase()}</span>
      <div><strong>${esc(equipment)}</strong><small>${esc(note)}</small></div></div>`;
    })
    .join('');
  const rows = r.conditions
    .map((goal, i) => {
      const obs = point.b.checks[i];
      return `<div class="rv-check">
      <span>${esc(target(goal))}</span><strong class="rv-${obs.status}">${esc(value(goal.metric, obs.worst, { atLeast: obs.atLeast }))}
        ${icon(obs.status)}<span class="sr-only">${statusLabel(obs.status)}</span></strong>
    </div>`;
    })
    .join('');
  return `<div class="rv-about"><h3>${esc(name)}</h3>${cards}
    <h4>${message('Worst B by target · {0}×', 'Худшие замеры B · {0}×', decimal(point.load))}</h4>
    ${rows}
    <small>${esc(seedText(r.run))} · ${esc(windowText(point))}</small>
    <small>${esc(['A ' + BASIS[point.a.basis], 'B ' + BASIS[point.b.basis]].join(' · '))}</small>
  </div>`;
}

function lead(r) {
  const { point, condition, check } = focus(r);
  const loads = r.points.filter((p) => p.required);
  const passed = loads.reduce((sum, p) => sum + p.b.passed, 0);
  const over = condition.metric === 'perHour' && check.margin < 0 && condition.op.startsWith('<');
  const title = over
    ? message('B is {0} over budget', 'B превышает бюджет на {0}', value('perHour', -check.margin))
    : verdictLabel(r.verdict);
  const tight = check.margin != null && value(condition.metric, check.worst) === value(condition.metric, condition.threshold);
  const showGap = tight && check.margin !== 0;
  const example =
    decimal(point.load) +
    '× · seed ' +
    check.seed +
    ' · ' +
    value(condition.metric, check.worst, { atLeast: check.atLeast }) +
    ' · ' +
    target(condition) +
    (showGap ? ' · ' + tr('margin ', 'запас ') + value(condition.metric, check.margin, { delta: true }) : '');
  return `<div class="rv-lead rv-${r.verdict}" data-verdict="${r.verdict}">
    ${icon(r.verdict)}<div><h3>${esc(title)}</h3><p>${esc(example)}</p></div>
    <div class="rv-tally"><strong>${passed}<small>/${r.run.seeds * loads.length}</small></strong>${tr('Required runs', 'Обяз. прогоны')}</div>
  </div>${cautions(r)
    .map((text) => '<p class="rv-mismatch">' + esc(text) + '</p>')
    .join('')}`;
}
function bar(x, k, scale, side) {
  const width = Math.min(100, Math.max(0, (x.worst / scale) * 100));
  return `<span class="rv-bar rv-${side}" title="${side.toUpperCase()} · seed ${x.seed}"><b class="rv-series-name">${side.toUpperCase()}</b><span><i style="width:${width}%"></i></span><strong>${esc(value(k, x.worst, { atLeast: x.atLeast }))}</strong></span>`;
}
function chart(r, selected, index) {
  const c = r.conditions[index];
  const max = Math.max(c.threshold, ...r.points.flatMap((p) => [p.a.checks[index].worst, p.b.checks[index].worst])) || 1;
  const scale = max < Number.MAX_VALUE / 1.04 ? max * 1.04 : max;
  const choices = r.conditions
    .map((goal, i) => `<option value="${i}"${i === index ? ' selected' : ''}>${esc(target(goal))}</option>`)
    .join('');
  const rows = r.points
    .map((p, i) => {
      const a = p.a.checks[index],
        b = p.b.checks[index];
      // The button gets its name from the visible cells, in reading order.
      const detail = ['A · seed ' + a.seed, 'B · seed ' + b.seed, 'B · ' + statusLabel(p.b.status)].join(' · ');
      return `<button type="button" data-point="${i}" class="rv-point" aria-description="${esc(detail)}" aria-pressed="${i === selected}">
      <span class="rv-load"><strong>${decimal(p.load)}×</strong> <small>${loadRole(p.required)}</small></span>
      <span class="rv-bars" style="--limit:${100 * (c.threshold / scale)}%">${bar(a, c.metric, scale, 'a')}${bar(b, c.metric, scale, 'b')}</span>
      <span class="rv-pair"><strong class="rv-${p.b.status}">${icon(p.b.status)} ${p.b.passed}/${r.run.seeds}</strong><small>${transitionLabel(p.transition)}</small></span>
    </button>`;
    })
    .join('');
  return `<div class="rv-chart">
    <div class="rv-chart-top"><h4>${tr('Worst values by load', 'Худшие замеры по нагрузкам')}</h4>
      <select id="rv-metric" aria-label="${tr('Chart target', 'Условие для графика')}">${choices}</select>
    </div>
    <div class="rv-key"><span>${tr('Target', 'Порог')}</span>
      <small>${tr('B · passed / total', 'B · пройдено / всего')}</small></div>
    ${rows}</div>`;
}
function metrics(p) {
  return `<div class="rv-stats">${['ttft95', 'e2e95', 'okShare', 'perHour']
    .map((k) => {
      const a = p.a.mean[k],
        b = p.b.mean[k];
      const delta = !p.trafficMatched || a === null || b === null ? null : b - a;
      // Suppress sub-resolution badges only here. A small miss still matters in a target or a run.
      let tag = '';
      if (delta) {
        const relative = k !== 'okShare' && a !== 0;
        const change = relative ? (delta * 100) / a : delta;
        const resolution = relative ? 0.1 : k === 'okShare' ? 0.0001 : 0;
        if (Math.abs(change) >= resolution) {
          const good = getMetric(k).better === 'high' ? delta > 0 : delta < 0;
          const text = relative ? (delta > 0 ? '+' : '') + number(change, 1) + '%' : value(k, delta, { delta: true });
          tag = `<small class="rv-${good ? 'pass' : 'fail'}">${text}</small>`;
        }
      }
      return `<div><span>${label(k)}</span>${tag}<strong>${value(k, a)} → ${value(k, b)}</strong></div>`;
    })
    .join('')}</div>`;
}
function samples(p, r, index) {
  const c = r.conditions[index],
    check = p.b.checks[index];
  const done = tr('B done / in', 'B готово / вход'), goals = tr('All goals B', 'Все цели B');
  const cell = (x) => (x.value == null ? '—' : value(c.metric, x.value, { atLeast: x.atLeast }));
  const order = p.b.runs
    .map((run, i) => ({ run, i }))
    .sort((a, b) => Number(b.run.seed === check.seed) - Number(a.run.seed === check.seed));
  // Mobile uses grid for rows. Keep the table relationships when the layout engine
  // stops exposing the native table display types to assistive technology.
  const runs = order
    .map(({ run, i }) => {
      const a = p.a.runs[i].checks[index],
        b = run.checks[index];
      const worst = check.seed === run.seed;
      return `<tr role="row" data-seed="${run.seed}" ${worst ? 'class="rv-worst"' : ''}>
      <th scope="row" role="rowheader">${run.seed}${worst ? `<span class="sr-only"> · ${tr('worst B', 'худший B')}</span>` : ''}</th>
      <td role="cell">${cell(a)}</td><td role="cell">${cell(b)}</td>
      <td role="cell" class="rv-${b.status}">${value(c.metric, b.margin, { delta: true })}</td>
      <td role="cell"><span class="rv-subhead" aria-hidden="true">${done}</span>${run.completed} / ${run.metrics.arr}</td>
      <td role="cell" class="rv-${run.status}"><span class="rv-subhead" aria-hidden="true">${goals}</span>${icon(run.status)}${statusLabel(run.status)}</td></tr>`;
    })
    .join('');
  return `<details class="rv-samples"><summary>${tr('Runs', 'Прогоны')} · ${esc(target(c))} · ${tr('worst B', 'худший B')} · seed ${check.seed}</summary>
    <div tabindex="0" role="region" aria-label="${tr('Observations', 'Замеры')}">
    <table role="table"><thead role="rowgroup"><tr role="row">
    ${['Seed', 'A', 'B', tr('B margin', 'Запас B'), done, goals].map((h) => `<th scope="col" role="columnheader">${h}</th>`).join('')}
    </tr></thead><tbody role="rowgroup">${runs}</tbody></table></div>
    <p>${tr(
      'Targets use unrounded values. Success is measured over completed requests. Some requests can cross the warmup boundary, so completions can exceed arrivals.',
      'Проверяем до округления. Доля успеха считается среди завершённых запросов. Из-за запросов, начатых при прогреве, завершений бывает больше, чем входящих.'
    )}</p></details>`;
}
// These apply across the experiment and do not change with the load selected in the chart.
function notes(r) {
  const issues = r.warnings.slice(cautions(r).length);
  if (!issues.length) return '';
  return `<aside class="rv-notes" aria-labelledby="rv-notes-title">
    <h4 id="rv-notes-title">${tr('Review notes', 'Что учесть')}</h4>
    ${issues.map((s) => `<p>${esc(s)}</p>`).join('')}
  </aside>`;
}
function detail(r, selected, index) {
  const p = r.points[selected];
  return `<div class="rv-detail">
    <div class="rv-chart-top"><h4>${decimal(p.load)}× · ${tr('Means across runs', 'Средние по прогонам')}</h4><small>${esc(windowText(p))}</small></div>
    ${metrics(p)}
    ${samples(p, r, index)}
    ${differences(r.changes)}
    <details class="rv-diff"><summary>${tr('Assumptions', 'Допущения')}</summary>
      <p class="rv-provenance">${esc([seedText(r.run), 'A ' + BASIS[p.a.basis] + ' / B ' + BASIS[p.b.basis], 'build ' + r.buildId.slice(0, 12)].join(' · '))}</p>
      ${['a', 'b'].map((id) => `<p><b>${id.toUpperCase()}</b> ${esc(assumptionsText(r.assumptions[id]))}</p>`).join('')}
      <p>${tr(
        'The simulation uses the saved diagrams and scheduled events. Check predictions against measurements before rollout.',
        'Расчёт учитывает схемы и запланированные события. Перед выкладкой сверьте прогноз с замерами.'
      )}</p></details>
  </div>`;
}
module.exports = { preview, lead, chart, detail, notes, loadRole, summary, initialChart };
