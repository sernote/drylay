'use strict';
// Numeric controls show percentages explicitly. Keep an untouched exact expression for imported
// plans, strict boundaries and scoped targets. The text view speaks the same syntax as --slo.
const { tr, esc } = require('./format.js');
const { METRICS, getMetric, toDisplay } = require('../metrics/catalog.js');
const { LIMITS, parseGoals } = require('../experiments/review-plan.js');
const { label, decimal } = require('../review/report.js');

function row(goal, raw) {
  const { k, op, v } = goal;
  const option = (v, name, current) => `<option value="${esc(v)}"${current === v ? ' selected' : ''}>${esc(name)}</option>`;
  const choices = METRICS.filter((m) => m.slo)
    .map((m) => option(m.key, label(m.key), k))
    .join('');
  const ops = ['<=', '<', '>=', '>'].map((x) => option(x, { '<=': '≤', '>=': '≥' }[x] || x, op)).join('');
  const unit = getMetric(k).displayUnit,
    display = unit === '%' ? Number(toDisplay(k, v).toPrecision(15)) : v;
  return `<div class="rv-rule" data-original="${esc(raw)}">
    <select data-metric aria-label="${tr('Metric', 'Метрика')}">${choices}</select>
    <select data-op aria-label="${tr('Comparison', 'Сравнение')}">${ops}</select>
    <label><input inputmode="decimal" value="${decimal(display)}" aria-label="${esc(label(k) + ' · ' + unitText(unit))}"><span>${esc(unitText(unit))}</span></label>
    <button class="rv-text" type="button" data-remove aria-label="${tr('Remove target', 'Убрать условие')}">×</button>
  </div>`;
}
function unitText(u) {
  return (
    {
      'USD/h': tr('$/h', '$/ч'),
      'USD/request': tr('$/req', '$/запр.'),
      'USD/1M output tokens': tr('$/M', '$/млн'),
      'USD/year': tr('$/yr', '$/год'),
      s: tr('s', 'с'),
      'ms/token': tr('ms', 'мс'),
      requests: tr('req', 'запр.'),
      nodes: tr('nodes', 'нод'),
      'tokens/s': tr('tok/s', 'ток./с'),
    }[u] || u
  );
}
function goalsEditor(el, changed, showError) {
  const list = el.querySelector('#rv-rules'),
    raw = el.querySelector('#rv-slo'),
    add = el.querySelector('#rv-add'),
    toggle = el.querySelector('#rv-mode');
  const rows = () => Array.from(list.querySelectorAll('.rv-rule'));
  const read = () =>
    raw.hidden
      ? rows()
          .map((div) => {
            if (div.dataset.original) return div.dataset.original;
            const k = div.querySelector('[data-metric]').value,
              op = div.querySelector('[data-op]').value;
            const val = div.querySelector('input').value.trim().replace(',', '.');
            return k + op + val + (getMetric(k).displayUnit === '%' ? '%' : '');
          })
          .join(',')
      : raw.value;
  function refresh() {
    add.hidden = !raw.hidden || rows().length >= LIMITS.goals;
    toggle.textContent = raw.hidden ? tr('Edit SLO', 'Ввести SLO') : tr('Use controls', 'Поля');
    el.querySelector('#rv-slo-help').hidden = raw.hidden;
    for (const b of list.querySelectorAll('[data-remove]')) b.disabled = rows().length === 1;
  }
  function write(slo, asText = false) {
    const goals = parseGoals(slo);
    raw.value = slo;
    raw.hidden = !(asText || goals.some((c) => c.source));
    list.hidden = !raw.hidden;
    const parts = slo.split(',');
    list.innerHTML = raw.hidden ? goals.map((g, i) => row(g, parts[i].trim())).join('') : '';
    refresh();
  }
  toggle.addEventListener('click', () => {
    try {
      const wasText = !raw.hidden;
      const text = read();
      if (wasText && parseGoals(text).some((c) => c.source)) {
        showError(tr('Per-client targets use the text field.', 'Условия по клиентам редактируются в текстовом поле.'));
        return;
      }
      if (wasText) write(text);
      else {
        raw.value = text;
        raw.hidden = false;
        list.hidden = true;
        refresh();
      }
      (wasText ? list.querySelector('select') : raw).focus();
    } catch (e) {
      showError(e);
    }
  });
  add.addEventListener('click', () => {
    const used = rows().map((x) => x.querySelector('[data-metric]').value);
    const rule =
      ['perHour<=20', 'ttft95<=1', 'okShare>=99.5', 'e2e95<=19', 'tpot95<=50'].find((x) => !used.some((k) => x.startsWith(k))) ||
      'ttft95<=1';
    list.insertAdjacentHTML('beforeend', row(parseGoals(rule)[0], rule));
    refresh();
    changed();
    list.lastElementChild.querySelector('select').focus();
  });
  list.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-remove]');
    if (!b || rows().length === 1) return;
    b.closest('.rv-rule').remove();
    refresh();
    changed();
    add.focus();
  });
  list.addEventListener('input', (ev) => {
    const div = ev.target.closest('.rv-rule');
    delete div.dataset.original;
    if (ev.target.matches('[data-metric]')) {
      const k = ev.target.value,
        metric = getMetric(k);
      const u = div.querySelector('label span');
      u.textContent = unitText(metric.displayUnit);
      div.querySelector('input').setAttribute('aria-label', label(k) + ' · ' + u.textContent);
      div.querySelector('[data-op]').value = metric.better === 'high' ? '>=' : '<=';
    }
  });
  return { read, write };
}
module.exports = { goalsEditor };
