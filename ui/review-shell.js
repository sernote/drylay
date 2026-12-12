'use strict';
const { tr } = require('./format.js');

function shell() {
  const field = (id, label, placeholder, mode = 'numeric') =>
    `<label>${label}<input id="rv-${id}" inputmode="${mode}" placeholder="${placeholder}" autocomplete="off"></label>`;
  const button = (id, label, css = 'btn') => `<button type="button" class="${css}" id="rv-${id}">${label}</button>`;
  return `<header class="rv-header">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 20h18M6 16V9m6 7V4m6 12v-5"/></svg>
    <h2 id="review-heading">${tr('A/B under load', 'A/B под нагрузкой')}</h2>
    <span class="rv-local">${tr('Local simulation', 'Локальная симуляция')}</span>
    ${button('import', tr('Open plan', 'Открыть план'))}
    <input id="rv-file" type="file" accept="application/json,.json" hidden>
    <button id="rv-close" type="button" class="rv-text" aria-label="${tr('Close', 'Закрыть')}">×</button>
  </header>
  <div class="rv-body">
    <form id="rv-form" autocomplete="off">
      <div id="rv-summary" hidden></div>
      <button type="button" id="rv-expand" aria-controls="rv-options" aria-expanded="true"><b></b><span aria-hidden="true">⌄</span></button>
      <div id="rv-options">
      <fieldset id="rv-inputs">
        <label for="rv-variant">${tr('Compare', 'Что сравниваем')}</label>
        <select id="rv-variant"></select>
        <div class="rv-links">
          ${button('pin', tr('Pin board as A', 'Закрепить схему как A'), 'rv-text')}
          ${button('example', tr('GPU → API demo', 'Пример GPU → API'), 'rv-text')}
        </div>
        <hr>
        <div class="rv-between"><strong>${tr('B must meet', 'Цели для B')}</strong>
          ${button('mode', 'SLO', 'rv-text')}</div>
        <div id="rv-rules"></div>
        <textarea id="rv-slo" aria-label="SLO" maxlength="2048" spellcheck="false" hidden></textarea>
        <small id="rv-slo-help" hidden>${tr('Client example', 'Пример для клиента')}  <code>source:c1.ttft95&lt;=1</code></small>
        ${button('add', tr('+ Add target', '+ Добавить цель'), 'rv-text')}
        <hr>
        <strong id="rv-choose">${tr('Required loads', 'Обязательные нагрузки')}</strong>
        <div id="rv-points" role="group" aria-labelledby="rv-choose"></div>
        <small>${tr('Only checked loads decide the result.', 'На итог влияют только отмеченные нагрузки.')}</small>
        <details id="rv-custom">
          <summary>${tr('Custom multipliers', 'Свои значения')}</summary>
          <div class="rv-pair-fields">
            ${field('loads', tr('Required', 'Обязательные'), '1', 'text')}
            ${field('stress', tr('Optional', 'Дополнительные'), tr('1.5,2', '1,5 2'), 'text')}
          </div>
          <small>${tr('1 = original load. Separate numbers with commas, e.g. 0.5,1,2.', '1 = исходная нагрузка. Разделите числа пробелами, например 0,5 1 2.')}</small>
        </details>
        <details id="rv-window">
          <summary>${tr('Seeds and window', 'Прогоны и окно')} <span id="rv-window-summary"></span></summary>
          <div class="rv-pair-fields">
            ${field('seeds', tr('Runs per load', 'Прогонов на точку'), '3')}
            ${field('seed', tr('First seed', 'Первый seed'), '7')}
            ${field('duration', tr('Duration, s', 'Замер, с'), tr('Auto', 'Авто'), 'decimal')}
            ${field('warmup', tr('Warmup, s', 'Прогрев, с'), tr('Auto', 'Авто'), 'decimal')}
          </div>
        </details>
      </fieldset>
      <p id="rv-error" role="alert" hidden></p>
      <button type="submit" class="btn" id="rv-run">${tr('Run comparison', 'Запустить проверку')} <span aria-hidden="true">→</span></button>
      <small id="rv-cost"></small>
      </div>
    </form>
    <section class="rv-main" aria-labelledby="review-heading">
      <div id="rv-view"></div>
      <div id="rv-footer">
        <div class="rv-buttons">
          ${button('markdown', tr('Copy Markdown', 'Копировать Markdown'))}
          ${button('export', tr('Save plan', 'Скачать план'))}
          <button class="btn" id="rv-more" type="button" aria-expanded="false" aria-controls="rv-extras">${tr('More', 'Ещё')} <span aria-hidden="true">⌄</span></button>
          <div id="rv-extras" hidden>
            ${button('cli', tr('CLI command', 'Команда CLI'), 'rv-text')}
            ${button('link', tr('Link', 'Ссылка'), 'rv-text')}
            ${button('report', tr('Report JSON', 'Отчёт JSON'), 'rv-text')}
          </div>
        </div>
        <small id="rv-privacy"></small>
        <div id="rv-copy" hidden>
          <label for="rv-copy-value" id="rv-copy-label"></label>
          <div><textarea readonly rows="1" id="rv-copy-value"></textarea>${button('copy-button', tr('Copy', 'Копировать'))}</div>
        </div>
        <p id="rv-status" role="status"></p>
      </div>
    </section>
  </div>
  <span class="rv-sr" id="rv-announcement" role="status"></span>`;
}
module.exports = { shell };
