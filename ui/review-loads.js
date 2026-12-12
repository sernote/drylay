'use strict';
// One set of measurements, two roles. Changing a role keeps the loads already
// specified (including imported values) and cannot drop the last required load.
const { tr, esc, message } = require('./format.js');
const { decimal } = require('../review/report.js');
const { parseLoads, LIMITS } = require('../experiments/review-plan.js');

// The CLI's list grammar uses decimal points and commas, not exponent notation.
function literal(n) {
  const [mantissa, exponent] = String(n).split('e-');
  if (!exponent) return mantissa;
  return '0.' + '0'.repeat(Number(exponent) - 1) + mantissa.replace('.', '');
}

function loadEditor(el, changed) {
  const input = el.querySelector('#rv-loads');
  const extra = el.querySelector('#rv-stress');
  const list = el.querySelector('#rv-points');
  const custom = el.querySelector('#rv-custom');
  function values() {
    const loads = parseLoads(input.value);
    const stress = extra.value.trim() ? parseLoads(extra.value, '--stress') : [];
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
    input.value = all.filter(required).map(literal).join(',');
    extra.value = all
      .filter((x) => !required(x))
      .map(literal)
      .join(',');
    changed();
    list.querySelector(`[data-multiplier="${n}"]`)?.focus({ preventScroll: true });
  });
  return {
    render,
    write(run) {
      input.value = run.loads.map(literal).join(',');
      extra.value = run.stress.map(literal).join(',');
      custom.open = false;
    },
  };
}
module.exports = { loadEditor };
