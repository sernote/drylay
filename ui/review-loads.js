'use strict';
// One set of measurements, two roles. Changing a role keeps the loads already
// specified (including imported values) and cannot drop the last required load.
const { tr, esc, message } = require('./format.js');
const { decimal, loadLiteral } = require('../review/report.js');
const { parseLoads, LIMITS } = require('../experiments/review-plan.js');
const i18n = require('../i18n.js');

// Russian fields separate multipliers with spaces. A decimal comma stays part
// of a number. The portable plan stores numbers regardless of the UI language.
const format = (values) => values.map((n) => decimal(loadLiteral(n))).join(tr(',', ' '));
function parse(text, field) {
  if (i18n.lang !== 'ru') return parseLoads(text, field);
  const parts = text.trim().split(/\s+/);
  const values = parts.map((s) => (/^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(s) ? Number(s.replace(',', '.')) : NaN));
  try {
    return parseLoads(values, field);
  } catch (e) {
    if (e.code !== 'invalid_loads') throw e;
    throw Error('Укажите нагрузки по возрастанию, больше 0 и до 64. Разделите числа пробелами, например 0,5 1 1,5.');
  }
}

function loadEditor(el, changed) {
  const input = el.querySelector('#rv-loads');
  const extra = el.querySelector('#rv-stress');
  const list = el.querySelector('#rv-points');
  const custom = el.querySelector('#rv-custom');
  function read() {
    return { loads: parse(input.value, '--loads'), stress: extra.value.trim() ? parse(extra.value, '--stress') : [] };
  }
  function values() {
    const { loads, stress } = read();
    const all = [...loads, ...stress].sort((a, b) => a - b);
    if (all.length > LIMITS.points || all.length !== new Set(all).size) return null;
    return { loads, all };
  }
  function render() {
    let valid;
    try {
      valid = values();
    } catch {
      // Validation in the form owns the error message and the disabled state.
    }
    if (!valid) {
      custom.open = true;
      list.replaceChildren();
      return;
    }
    const { loads, all } = valid;
    list.innerHTML = all
      .map((n) => {
        const on = loads.includes(n);
        const only = on && loads.length === 1;
        const hint = only
          ? tr('Keep at least one required load.', 'Нужна хотя бы одна обязательная нагрузка.')
          : on
            ? tr('Make optional', 'Сделать дополнительной')
            : tr('Make required', 'Сделать обязательной');
        const caption = decimal(n) + '×';
        const label = message('Required load {0}', 'Обязательная нагрузка {0}', caption);
        return `<button type="button" data-multiplier="${n}" aria-label="${esc(label)}" title="${esc(hint)}"
        aria-pressed="${on}" aria-disabled="${only}"><span aria-hidden="true">✓</span>${caption}</button>`;
      })
      .join('');
  }
  list.addEventListener('click', (ev) => {
    const button = ev.target.closest('[data-multiplier]');
    if (!button || button.getAttribute('aria-disabled') === 'true') return;
    const n = Number(button.dataset.multiplier);
    const { loads, all } = values();
    const required = (x) => (x === n ? !loads.includes(x) : loads.includes(x));
    input.value = format(all.filter(required));
    extra.value = format(all.filter((x) => !required(x)));
    changed();
    list.querySelector(`[data-multiplier="${n}"]`)?.focus({ preventScroll: true });
  });
  return {
    render,
    read,
    write(run) {
      input.value = format(run.loads);
      extra.value = format(run.stress);
      custom.open = false;
    },
  };
}
module.exports = { loadEditor };
