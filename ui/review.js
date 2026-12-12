'use strict';
// One dialog, isolated from the live session. No plan runs on arrival. A generation owns its queued
// work, so close, cancel and input changes cannot publish a stale verdict, link or file read.
const { tr, esc, message } = require('./format.js');
const i18n = require('../i18n.js');
const { shell } = require('./review-shell.js');
const view = require('./review-view.js');
const { choices, entryCard } = require('./review-presets.js');
const { loadEditor } = require('./review-loads.js');
const { goalsEditor } = require('./review-goals.js');
const { cloneGraph } = require('../experiments/variants.js');
const { prepare, ReviewError } = require('../experiments/review-plan.js');
const { reviewSteps } = require('../experiments/review.js');
const { readPlan, makePlan, linkDocument } = require('../review/portable.js');
const { markdown, warnings, focus, headline, verdictLabel, statusLabel, seedText, decimal } = require('../review/report.js');
const { exportScenario } = require('../types.js');
const share = require('./share.js');
const edition = require('../edition.js');

function reason(e) {
  if (e instanceof ReviewError) return tr(e.message, e.ru);
  if (e?.code === 'unknown_source')
    return (
      tr('No client with this ID or name in both graphs. Check ', 'В обеих схемах должен быть клиент с ID или именем ') +
      e.details.source
    );
  if (e?.code === 'ambiguous_source') return tr('Use a unique client ID.', 'Укажите уникальный ID клиента.');
  if (e instanceof SyntaxError)
    return tr('Could not read JSON. Open a review plan, not a result file.', 'Не удалось прочесть JSON. Укажите файл плана проверки.');
  return e?.message || String(e);
}
const fingerprint = (g) => JSON.stringify([exportScenario(g), g.lowered, g.nodes.map((n) => n.traceRate)]);
// Local notifications only. No graphs, names, targets, measurements or URLs leave the dialog here.
function notify(name, detail = null) {
  window.dispatchEvent(new CustomEvent(name, { detail }));
}
function download(name, doc) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 1) + '\n'], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  // The browser exposes the handoff, not the user's subsequent choice in the Save dialog.
  let request;
  a.addEventListener('click', (e) => { request = e; });
  try {
    a.click();
    return !!request && !request.defaultPrevented;
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}
function createReview(ctx) {
  const dlg = document.querySelector('#dlg-review'),
    nav = document.querySelector('#review');
  const $ = (s) => dlg.querySelector(s);
  const base = share.linkBase(ctx.installRoot, edition.offlineShareBase);
  let pin = null,
    imported = null,
    items = [],
    item = null,
    pair = null,
    run = null,
    result = null;
  let index = 0,
    selected = 0,
    generation = 0,
    queue = null,
    rules,
    loads,
    copyKind = null,
    opener = null,
    last = null;
  const card = () => (ctx.embed ? '' : entryCard(ctx, pin));
  function error(e) {
    const field = $('#rv-error');
    field.textContent = e ? reason(e) : '';
    field.hidden = !e;
  }
  function announce(text) {
    $('#rv-announcement').textContent = text;
  }
  function status(text) {
    $('#rv-status').textContent = text;
  }
  function more(on) {
    $('#rv-more').setAttribute('aria-expanded', String(on));
    $('#rv-extras').hidden = !on;
  }
  function clearCopy() {
    more(false);
    copyKind = null;
    $('#rv-copy').hidden = true;
    $('#rv-copy-value').value = '';
    status('');
  }
  function showCopy(text, label, kind = null) {
    copyKind = kind;
    $('#rv-copy').hidden = false;
    $('#rv-copy-label').textContent = label;
    const f = $('#rv-copy-value');
    f.value = text;
    f.focus();
    f.select();
    f.scrollIntoView({ block: 'nearest' });
  }
  async function copy(text, title, kind) {
    const id = generation;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (id === generation && dlg.open)
        showCopy(text, title || tr('Copy selection', 'Скопируйте выделенный текст'), kind);
      return;
    }
    if (id !== generation || !dlg.open) return;
    status(tr('Copied', 'Скопировано'));
    if (kind) notify('drylay:review-share', { kind });
  }
  function read() {
    const get = (k) => $('#rv-' + k).value.trim();
    const count = (k) => (/^\d+$/.test(get(k)) ? Number(get(k)) : NaN);
    const time = (k) => (get(k) === '' ? null : /^\d+([.,]\d+)?$/.test(get(k)) ? Number(get(k).replace(',', '.')) : NaN);
    const options = {
      ...loads.read(),
      slo: rules.read(),
      seed: count('seed'),
      seeds: count('seeds'),
      duration: time('duration'),
      warmup: time('warmup'),
    };
    return prepare(pair.a, pair.b, options);
  }
  function write(o) {
    loads.write(o);
    for (const key of ['seed', 'seeds', 'duration', 'warmup']) $('#rv-' + key).value = o[key] ?? '';
    rules.write(o.slo);
  }
  // Keep one copy, outside the selected load, even if the window changes width mid-review.
  const narrow = matchMedia('(max-width: 780px)');
  function placeNotes() {
    const note = $('.rv-notes');
    if (!note) return;
    if (!result) return note.remove();
    $(narrow.matches || !$('#rv-options').hidden ? '#rv-view' : '#rv-form').append(note);
  }
  narrow.addEventListener('change', placeNotes);
  function expand(on) {
    $('#rv-expand').setAttribute('aria-expanded', String(on));
    $('#rv-options').hidden = !on;
    placeNotes();
    $('#rv-form').classList.toggle('rv-read', !!result);
    $('#rv-summary').hidden = on || !result;
    $('#rv-expand b').textContent = result
      ? on
        ? tr('Back to results', 'К результатам')
        : tr('Edit plan', 'Изменить план')
      : tr('Review settings', 'Настройки проверки');
    if (!on) $('#rv-form').scrollTop = 0;
  }
  function footer() {
    for (const k of ['markdown', 'report']) $('#rv-' + k).hidden = !result;
    for (const k of ['export', 'link', 'cli']) $('#rv-' + k).disabled = !run;
    $('#rv-link').hidden = !base;
    $('#rv-more').disabled = !run;
    const trace = pair && [pair.a, pair.b].some((g) => g.nodes.some((n) => n.trace));
    $('#rv-privacy').hidden = !trace;
    if (trace) $('#rv-privacy').textContent = tr(
      'Plans and links include the traffic records. Check them before sharing.',
      'План и ссылка содержат записи трафика. Проверьте их перед отправкой.'
    );
  }
  function validate() {
    run = null;
    error(null);
    if (pair) loads.render();
    $('#rv-window-summary').textContent = '';
    $('#rv-cost').textContent = '';
    try {
      if (pair) {
        const schedule = read();
        run = schedule.run;
        $('#rv-window-summary').textContent =
          seedText(run) + ' · ' + (run.duration == null ? tr('auto', 'авто') : run.duration + tr(' s', ' с'));
        $('#rv-cost').textContent = message(
          '{0} runs · {1} loads · A + B',
          'Прогонов {0} · Нагрузок {1} · A + B',
          schedule.budget.runs,
          schedule.slots.length
        );
      }
    } catch (e) {
      error(e);
    }
    $('#rv-run').disabled = !run;
    footer();
  }
  function preflight() {
    $('#rv-view').innerHTML = pair ? view.preview(pair, item.description) : '';
    $('#rv-view').scrollTop = 0;
    if (pair?.buildId && pair.buildId !== edition.buildId)
      $('#rv-view').insertAdjacentHTML(
        'afterbegin',
        `<p class="rv-note">${tr('Plan from another build. This build will recompute it.', 'План из другой сборки. Результат пересчитается в текущей.')}</p>`
      );
  }
  function invalidate() {
    generation++;
    clearCopy();
    if (result) {
      result = null;
      expand(true);
      preflight();
    }
    last = null;
    validate();
  }
  function setup(id, restore = null) {
    generation++;
    result = null;
    pair = null;
    clearCopy();
    expand(true);
    item = items.find((x) => x.id === id) || items[0];
    $('#rv-variant').value = item.id;
    $('#rv-example').hidden = item.id === 'demo' || !items.some((x) => x.id === 'demo');
    $('#rv-pin').textContent = pin ? tr('Unpin A', 'Открепить A') : tr('Pin board as A', 'Закрепить схему как A');
    $('#rv-pin').title = pin ? '' : tr('Keep this diagram until reload', 'Сохранить схему до перезагрузки страницы');
    try {
      pair = item.get();
      const same = restore && restore.id === item.id && restore.a === fingerprint(pair.a) && restore.b === fingerprint(pair.b);
      write(same ? restore.run : item.run);
      validate();
      if (same && restore.result && run) {
        result = restore.result;
        index = restore.index;
        selected = restore.selected;
        ready();
        return;
      }
      preflight();
    } catch (e) {
      pair = null;
      validate();
      error(e);
      preflight();
    }
  }
  function menu(id, restore) {
    items = choices(ctx, pin, imported);
    $('#rv-variant').innerHTML = items.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
    const saved = restore?.first === items[0].id ? restore : null;
    setup(id || saved?.id, saved);
  }
  function draw() {
    $('#rv-summary').innerHTML = view.summary(pair, item.name, result, selected);
    $('#rv-plot').innerHTML = view.chart(result, selected, index);
    $('#rv-drill').innerHTML = view.detail(result, selected, index);
  }
  function ready() {
    result.warnings = warnings(result);
    if (pair.buildId && pair.buildId !== edition.buildId)
      result.warnings.push(
        tr(
          'The plan was created on a different build. These numbers come from this build.',
          'План создан в другой сборке. Числа пересчитаны в текущей.'
        )
      );
    $('#rv-view').innerHTML = view.lead(result) + '<div id="rv-plot"></div><div id="rv-drill"></div>' + view.notes(result);
    draw();
    $('#rv-view').scrollTop = 0;
    $('.rv-body').scrollTop = 0;
    footer();
    expand(false);
    announce(verdictLabel(result.verdict) + ' · ' + headline(result));
  }
  function busy(on) {
    $('#rv-inputs').disabled = on;
    $('#rv-import').disabled = on;
    $('#rv-footer').hidden = on;
    $('#rv-run').hidden = on;
    $('#rv-form').classList.toggle('rv-busy', on);
    $('#rv-view').setAttribute('aria-busy', String(on));
  }
  function stop() {
    generation++;
    if (queue) {
      queue.port1.close();
      queue.port2.close();
      queue = null;
    }
    busy(false);
  }
  function cancel() {
    stop();
    expand(true);
    preflight();
    validate();
    status(tr('Stopped. No verdict was issued.', 'Расчёт остановлен. Итог не выставлен.'));
    $('#rv-run').focus();
  }
  function start() {
    if (queue) return;
    validate();
    if (!run) return;
    const id = ++generation;
    const job = reviewSteps(pair.a, pair.b, run);
    const total = (run.loads.length + run.stress.length) * run.seeds * 2;
    result = null;
    last = null;
    clearCopy();
    busy(true);
    expand(false);
    $('#rv-view').innerHTML = `<div class="rv-working">
      <span class="rv-overline">${tr('Running locally', 'Считаем локально')}</span>
      <h3>${tr('Comparing A and B', 'Сравниваем A и B')}</h3>
      <progress id="rv-progress" max="${total}" value="0" aria-label="${tr('Simulations', 'Прогоны')}"></progress>
      <p id="rv-current">0 / ${total}</p><div id="rv-complete"></div>
      <button type="button" class="btn" id="rv-cancel">${tr('Cancel', 'Остановить')}</button>
    </div>`;
    $('#rv-cancel').focus({ preventScroll: true });
    $('#rv-view').scrollTop = 0;
    $('.rv-body').scrollTop = 0;
    const step = () => {
      if (id !== generation || !dlg.open) return;
      const deadline = performance.now() + 12;
      try {
        do {
          const next = job.next(),
            p = next.value;
          if (next.done) {
            result = p;
            result.buildId = edition.buildId;
            const first = focus(result);
            selected = result.points.indexOf(first.point);
            index = view.initialChart(result, first);
            stop();
            ready();
            $('#rv-metric').focus({ preventScroll: true });
            notify('drylay:review-complete', { verdict: result.verdict, preset: item.id });
            return;
          }
          if (p?.point) {
            const line = document.createElement('p');
            line.textContent =
              decimal(p.point.load) +
              '× · ' +
              view.loadRole(p.point.required) +
              ' · B ' +
              p.point.b.passed +
              '/' +
              run.seeds +
              ' · ' +
              statusLabel(p.point.b.status);
            $('#rv-complete').append(line);
          } else if (p) {
            $('#rv-current').textContent =
              `${p.done} / ${total}   ·   ${decimal(p.load)}×   ·   ${p.side.toUpperCase()}   ·   seed ${p.seed}`;
            $('#rv-progress').value = p.done;
          }
        } while (performance.now() < deadline);
        queue.port2.postMessage(null);
      } catch (e) {
        stop();
        expand(true);
        preflight();
        error(e);
      }
    };
    // A task per slice lets input and painting interleave without chaining background timers.
    queue = new MessageChannel();
    queue.port1.onmessage = step;
    queue.port2.postMessage(null);
  }

  const plan = () => makePlan(pair.a, pair.b, run, edition.buildId);
  async function act(k) {
    const id = generation;
    switch (k) {
      case 'close':
        dlg.close();
        return;
      case 'import':
        $('#rv-file').click();
        return;
      case 'expand':
        expand($('#rv-options').hidden);
        return;
      case 'more':
        more($('#rv-extras').hidden);
        return;
      case 'cancel':
        cancel();
        return;
      case 'example':
        setup('demo');
        start();
        return;
      case 'pin': {
        if (pin) {
          pin = null;
          nav.classList.remove('pinned');
          menu();
          ctx.refresh();
          return;
        }
        pin = cloneGraph(ctx.session.graph);
        nav.classList.add('pinned');
        last = null;
        item = null;
        ctx.refresh();
        dlg.close();
        ctx.toast(() =>
          tr('A pinned until reload. Edit the board, then open A/B.', 'A закреплена до перезагрузки страницы. Измените схему и откройте A/B.')
        );
        return;
      }
      case 'markdown':
        clearCopy();
        await copy(markdown(result, { planCommand: ctx.cli }), tr('Markdown report', 'Отчёт Markdown'), 'markdown');
        return;
      case 'report':
        more(false);
        $('#rv-more').focus({ preventScroll: true });
        download('review-report.json', result);
        return;
      case 'export':
        if (download('review.json', plan())) {
          status(tr('Downloading review.json', 'Скачивается review.json'));
          notify('drylay:review-share', { kind: 'plan' });
        } else status(tr('Download blocked', 'Скачивание заблокировано'));
        return;
      case 'cli':
        more(false);
        showCopy(
          ctx.cli + ' review --spec review.json --format agent-v1',
          message(
            'Save review.json in a project with {0} installed. Run there.',
            'Скачайте review.json в проект с установленным {0}. Запустите там же.',
            document.documentElement.dataset.npm + '@' + document.documentElement.dataset.version
          )
        );
        return;
      case 'link': {
        clearCopy();
        status(tr('Preparing link…', 'Готовим ссылку…'));
        const url = new URL(base);
        if (i18n.lang === 'ru') url.searchParams.set('lang', 'ru');
        url.hash = await share.encode(linkDocument(plan()));
        if (id !== generation) return;
        status('');
        showCopy(
          url.href,
          tr(
            'The recipient will see both diagrams and can rerun the plan.',
            'Получатель увидит обе схемы и сможет повторить проверку.'
          ),
          'link'
        );
        return;
      }
      case 'copy-button':
        await copy($('#rv-copy-value').value, null, copyKind);
        return;
    }
  }

  function bind() {
    rules = goalsEditor($('#rv-inputs'), invalidate, error);
    loads = loadEditor($('#rv-inputs'), invalidate);
    $('#rv-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      start();
    });
    $('#rv-form').addEventListener('input', (ev) => {
      if (ev.target.id === 'rv-variant') {
        setup(ev.target.value);
        return;
      }
      invalidate();
    });
    $('#rv-file').addEventListener('change', async (ev) => {
      const file = ev.target.files[0];
      if (!file) return;
      const id = ++generation;
      ev.target.value = '';
      try {
        if (file.size > 32 * 1024 * 1024)
          throw Error(
            tr(
              'Plans up to 32 MiB can be opened here. Use the CLI for larger files.',
              'Здесь можно открыть план до 32 МиБ. Для больших файлов используйте CLI.'
            )
          );
        const text = await file.text();
        if (id !== generation) return;
        imported = readPlan(JSON.parse(text));
        menu('import');
        $('.rv-body').scrollTop = 0;
      } catch (e) {
        if (id === generation) {
          invalidate();
          expand(true);
          error(e);
        }
      }
    });
    $('#rv-view').addEventListener('change', (ev) => {
      if (ev.target.id !== 'rv-metric') return;
      index = Number(ev.target.value);
      draw();
      $('#rv-metric').focus({ preventScroll: true });
    });
  }
  dlg.addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.point != null) {
      selected = Number(b.dataset.point);
      draw();
      $('[data-point="' + selected + '"]').focus({ preventScroll: true });
      announce(decimal(result.points[selected].load) + '× · ' + statusLabel(result.points[selected].b.status));
      return;
    }
    if (b.id)
      act(b.id.slice(3)).catch((e) => {
        status(reason(e));
      });
  });
  dlg.addEventListener('close', () => {
    stop();
    if (item && pair && run)
      last = { id: item.id, first: items[0].id, run, result, index, selected, a: fingerprint(pair.a), b: fingerprint(pair.b) };
    else last = null;
    dlg.replaceChildren();
    (opener?.isConnected ? opener : nav).focus({ preventScroll: true });
    opener = null;
  });
  function open(trigger, { quick = false, preset } = {}) {
    if (ctx.embed || dlg.open) return;
    // Safari does not focus buttons on a pointer click. Remember the actual trigger.
    opener = trigger;
    ctx.beforeOpen();
    dlg.innerHTML = shell();
    bind();
    menu(preset, quick ? null : last);
    dlg.showModal();
    notify('drylay:review-open');
    $(result ? '#rv-metric' : '#rv-variant').focus({ preventScroll: true });
    // A generic entry on a custom graph must not silently run an unrelated fallback.
    const ready = ['pin', 'baseline', 'case', 'demo', 'grow'].includes(item.id) || (item.id === 'shared' && !ctx.pair?.reviewIssue);
    if (quick && run && ready) start();
  }
  nav.addEventListener('click', () => open(nav));
  document.querySelector('#insp').addEventListener('click', (ev) => {
    const trigger = ev.target.closest('[data-review-open]');
    if (!trigger) return;
    const preset = trigger.dataset.reviewOpen;
    open(trigger, preset ? { preset } : { quick: true });
  });
  return { card };
}
module.exports = { createReview };
