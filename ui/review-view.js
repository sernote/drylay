'use strict';
// Review states are projections of the same result as --json. The chart is discrete: each row is
// one real load, with no implied line between simulations. The strip below it answers a different
// question (means, rather than the observations that decide the gate).
const { tr, esc, message } = require('./format.js');
const { kindOf } = require('../sim.js');
const { BASIS } = require('../types.js');
const { getMetric } = require('../metrics/catalog.js');
const { assumptions, diff } = require('../experiments/review-diff.js');
const {
  label,
  transitionLabel,
  statusLabel,
  verdictLabel,
  value,
  target,
  changeText,
  focus,
  headline,
  cautions,
  windowText,
  seedText,
  assumptionsText,
  number,
} = require('../review/report.js');

function loadRole(required) {
  return required ? tr('Required', 'Обяз.') : tr('Stress', 'Доп.');
}
function icon(status) {
  const path = { pass: 'M5 10l3 3 7-7', fail: 'M10 5v6M10 14v.5', missing: 'M6 10h8' }[status];
  return `<svg class="rv-mark" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9"/><path d="${path}"/></svg>`;
}
function differences(changes, open = false) {
  const title = changes.length
    ? message('Changes from A to B · {0}', 'Изменения в B · {0}', changes.length)
    : tr('No changes detected', 'Нет изменений');
  const lines = changes
    .slice(0, 20)
    .map((x) => `<li>${esc(changeText(x).slice(0, 320))}</li>`)
    .join('');
  return `<details class="rv-diff" ${open ? 'open' : ''}><summary>${title}</summary>${
    lines
      ? '<ul>' + lines + '</ul>'
      : '<p>' + tr('Edit B on the board or select another comparison.', 'Измените B на схеме или выберите другое сравнение.') + '</p>'
  }
    ${changes.length > 20 ? '<p>' + tr('See the report JSON for every change.', 'Все изменения есть в JSON отчёта.') + '</p>' : ''}</details>`;
}
function rig(g, side) {
  const llm = g.nodes.filter((n) => kindOf(n.type) === 'llm'),
    api = g.nodes.filter((n) => kindOf(n.type) === 'api');
  const tag = g.nodes
    .filter((n) => kindOf(n.type) === 'router')
    .map((n) => n.p.strategy)
    .slice(0, 2)
    .join(' · ');
  const n = llm.length,
    total = llm.reduce((s, x) => s + x.p.maxSeqs, 0);
  const equipment = [n + ' LLM', api.length ? api.length + ' API' : ''].filter(Boolean).join(' + ');
  const units = Array.from({ length: Math.min(n, 8) }, () => '<i></i>').join('');
  return `<div class="rv-rig rv-${side.toLowerCase()}">
    <span class="rv-side">${side}</span><div class="rv-boxes" aria-hidden="true">${units}${n > 8 ? '…' : ''}${api.length ? '<b>API</b>' : ''}</div>
    <strong>${equipment}</strong><small>${[n ? total + tr(' slots', ' слотов') : '', tag].filter(Boolean).map(esc).join(' · ')}</small></div>`;
}
function preview(pair, description) {
  const { a, b } = pair;
  const { changes, trafficReasons } = diff(a, b);
  const traffic = assumptionsText(assumptions(a));
  return `<div class="rv-preview">
    <span class="rv-overline">${tr('Before simulation', 'Перед расчётом')}</span>
    <h3>${esc(description)}</h3>
    <div class="rv-rigs">${rig(a, 'A')}<span aria-hidden="true">→</span>${rig(b, 'B')}</div>
    <p class="rv-traffic">${trafficReasons.length ? tr('Traffic differs between A and B.', 'Трафик A и B различается.') : esc(traffic.slice(0, 280))}</p>
    <p class="rv-note">${tr(
      'Only required loads decide the result. One missed target in one run is enough to fail B. Stress points show where it breaks.',
      'Итог определяют обязательные нагрузки. Достаточно одного нарушения в одном прогоне, чтобы B не прошёл. Дополнительные точки покажут, где схема перестаёт справляться.'
    )}</p>
    ${differences(changes, true)}
  </div>`;
}

function lead(r) {
  const { point } = focus(r);
  return `<div class="rv-lead rv-${r.verdict}" data-verdict="${r.verdict}">
    ${icon(r.verdict)}<div><h3>${verdictLabel(r.verdict)}</h3><p>${esc(headline(r))}</p></div>
    <div class="rv-tally"><strong>${point.b.passed}<small>/${r.run.seeds}</small></strong>${tr('B passed', 'Пройдено в B')}</div>
  </div>${cautions(r)
    .map((text) => '<p class="rv-mismatch">' + esc(text) + '</p>')
    .join('')}`;
}
function bar(x, k, scale, side) {
  const width = Math.min(100, Math.max(0, (x.worst / scale) * 100));
  return `<div class="rv-bar rv-${side}"><span><i style="width:${width}%"></i></span><strong>${esc(value(k, x.worst, { atLeast: x.atLeast }))}</strong></div>`;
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
      const title = [
        p.load + '×',
        loadRole(p.required),
        'A ' + value(c.metric, a.worst),
        'B ' + value(c.metric, b.worst),
        transitionLabel(p.transition),
        p.b.passed + '/' + r.run.seeds,
      ].join(' · ');
      return `<button type="button" data-point="${i}" class="rv-point" aria-label="${esc(title)}" aria-pressed="${i === selected}">
      <span class="rv-load"><strong>${p.load}×</strong><small>${loadRole(p.required)}</small></span>
      <span class="rv-bars" style="--limit:${100 * (c.threshold / scale)}%">${bar(a, c.metric, scale, 'a')}${bar(b, c.metric, scale, 'b')}</span>
      <span class="rv-pair"><strong class="rv-${p.b.status}">${icon(p.b.status)} B ${p.b.passed}/${r.run.seeds}</strong><small>${transitionLabel(p.transition)}</small></span>
    </button>`;
    })
    .join('');
  return `<div class="rv-chart">
    <div class="rv-chart-top"><h4>${tr('Worst seed by load', 'Худший прогон по нагрузкам')}</h4>
      <select id="rv-metric" aria-label="${tr('Chart target', 'Условие для графика')}">${choices}</select>
    </div>
    <div class="rv-key"><span class="rv-a">A</span><span class="rv-b">B</span><span>${tr('Target', 'Порог')}</span>
      <small>${tr('B passes / runs', 'Успехи B / прогоны')}</small></div>
    ${rows}</div>`;
}
function metrics(p) {
  return `<div class="rv-stats">${['ttft95', 'e2e95', 'okShare', 'perHour']
    .map((k) => {
      const a = p.a.mean[k],
        b = p.b.mean[k];
      const delta = !p.trafficMatched || a === null || b === null ? null : b - a;
      const good = getMetric(k).better === 'high' ? delta > 0 : delta < 0;
      const tag =
        delta == null || delta === 0
          ? ''
          : `<small class="rv-${good ? 'pass' : 'fail'}">${k === 'okShare' || !a ? value(k, delta, { delta: true }) : (delta > 0 ? '+' : '') + number((delta * 100) / a, 1) + '%'}</small>`;
      return `<div><span>${label(k)}</span>${tag}<strong>${value(k, a)} → ${value(k, b)}</strong></div>`;
    })
    .join('')}</div>`;
}
function samples(p, r, index) {
  const c = r.conditions[index],
    check = p.b.checks[index];
  const cell = (x) => (x.value == null ? '—' : value(c.metric, x.value, { atLeast: x.atLeast }));
  const order = p.b.runs
    .map((run, i) => ({ run, i }))
    .sort((a, b) => Number(b.run.seed === check.seed) - Number(a.run.seed === check.seed));
  const runs = order
    .map(({ run, i }) => {
      const a = p.a.runs[i].checks[index],
        b = run.checks[index];
      return `<tr data-seed="${run.seed}" ${check.seed === run.seed ? 'class="rv-worst"' : ''}><th scope="row">${run.seed}</th><td>${cell(a)}</td><td>${cell(b)}</td>
      <td class="rv-${b.status}">${value(c.metric, b.margin, { delta: true })}</td><td>${run.completed} / ${run.metrics.arr}</td>
      <td class="rv-${run.status}">${statusLabel(run.status)}</td></tr>`;
    })
    .join('');
  return `<details class="rv-samples" open><summary>${esc(target(c))} · ${tr('worst B', 'худший B')} · seed ${check.seed}</summary>
    <div tabindex="0" role="region" aria-label="${tr('Observations', 'Замеры')}"><table><thead><tr>
    <th>Seed</th><th>A</th><th>B</th><th>${tr('B margin', 'Запас B')}</th><th>${tr('B done / in', 'B готово / вход')}</th><th>${tr('All goals B', 'Все цели B')}</th>
    </tr></thead><tbody>${runs}</tbody></table></div>
    <p>${tr(
      'Targets use unrounded values. Success is measured over completed requests. Some requests can cross the warmup boundary, so completions can exceed arrivals.',
      'Проверяем до округления. Доля успеха считается среди завершённых запросов. Из-за запросов, начатых при прогреве, завершений бывает больше, чем входящих.'
    )}</p></details>`;
}
function detail(r, selected, index) {
  const p = r.points[selected];
  const issues = r.warnings.slice(cautions(r).length);
  return `<div class="rv-detail">
    <div class="rv-chart-top"><h4>${p.load}× · ${tr('Means across runs', 'Средние по прогонам')}</h4><small>${esc(windowText(p))}</small></div>
    ${metrics(p)}
    ${samples(p, r, index)}
    <p class="rv-provenance">${esc([seedText(r.run), 'A ' + BASIS[p.a.basis] + ' / B ' + BASIS[p.b.basis], 'build ' + r.buildId.slice(0, 12)].join(' · '))}</p>
    ${issues.map((s) => `<p class="rv-note">${esc(s)}</p>`).join('')}
    ${differences(r.changes)}
    <details class="rv-diff"><summary>${tr('Assumptions', 'Допущения')}</summary>
      ${['a', 'b'].map((id) => `<p><b>${id.toUpperCase()}</b> ${esc(assumptionsText(r.assumptions[id]))}</p>`).join('')}
      <p>${tr(
        'The simulation uses the saved diagrams and scheduled events. Check predictions against measurements before rollout.',
        'Расчёт учитывает схемы и запланированные события. Перед выкладкой сверьте прогноз с замерами.'
      )}</p></details>
  </div>`;
}
module.exports = { preview, lead, chart, detail, loadRole };
