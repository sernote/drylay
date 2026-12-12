'use strict';
// The node and call inspector and the palette: the form of the selected node with fields shown by their showIf,
// its name, its fault buttons and its live numbers, and the list of types to add. A field edit is an input edit:
// the run goes on and later work reads the new value. Editing a field its type marks as calibration resets
// calibrated evidence to assumed; any edit but a name resets validated evidence (diagram.editModel).
const { TYPES, TERMINAL, clamp } = require('../types.js');
const { kindOf } = require('../sim.js');
const { tr, message, esc, num, rate, pct, usd, cut } = require('./format.js');
const { icon } = require('./graph-view.js');

// ctx: session; selected(); select(s); forget(); diagram: the graph view (rebuildNode, fitName, markSel, addNode,
// removeSel, duplicate, setLink); renderStand(); renderLive(force); save(); toast(text); narrow().
function createInspector(ctx) {
  const { session, diagram } = ctx;
  const insp = document.querySelector('#insp');
  const nodeById = (id) => session.graph.nodes.find((n) => n.id === id);
  let advOpen = false;
  insp.addEventListener('toggle', (ev) => { if (ev.target.classList && ev.target.classList.contains('adv')) advOpen = ev.target.open; }, true);

  function render() {
    const sel = ctx.selected();
    // Start each new inspector at its heading, even after scrolling a long result.
    const panel = sel ? sel.kind + ':' + sel.id : 'stand';
    if (insp.dataset.panel !== panel) { insp.scrollTop = 0; insp.dataset.panel = panel; }
    document.body.classList.toggle('has-sel', !!sel);
    if (!sel || sel.kind === 'stand') return ctx.renderStand();
    if (sel.kind === 'edge') {
      const e = session.graph.edges.find((x) => x.id === sel.id); if (!e) { ctx.forget(); return render(); }
      insp.innerHTML = `<h2>${tr('Call', 'Вызов')}<button class="x" data-act="close" aria-label="${tr('Close', 'Закрыть')}">×</button></h2>
      <p>${message('“{0}” calls “{1}”.', '«{0}» вызывает «{1}».', esc(diagram.displayName(nodeById(e.from))), esc(diagram.displayName(nodeById(e.to))))}</p>
      <div class="row actions"><button class="btn danger" data-act="del">${tr('Delete call', 'Удалить вызов')}</button></div>`;
      return;
    }
    const n = nodeById(sel.id); if (!n) { ctx.forget(); return render(); }
    const T = TYPES[n.type];
    const renderGroup = (list) => list.map((f) => {
      if (f.showIf && !f.showIf(n.p)) return '';
      const head = f.g ? `<h3>${esc(f.g)}</h3>` : '';
      return head + field(f, n.p);
    }).join('');
    const primaryFields = renderGroup(T.fields.filter((f) => !f.advanced));
    const advFields = renderGroup(T.fields.filter((f) => f.advanced));
    const fields = primaryFields + (advFields ? `<details class="adv"${advOpen ? ' open' : ''}><summary>${tr('Advanced settings', 'Расширенные настройки')}</summary><div class="fields">${advFields}</div></details>` : '');
    function field(f) {
      if (f.ref !== undefined) {
        // The node's own destinations by name. A stored ID that is no longer one of them stays selected as missing:
        // it is not replaced until the user picks another node.
        const v = n.p[f.k], outs = session.graph.edges.filter((e) => e.from === n.id).map((e) => nodeById(e.to)).filter(Boolean);
        const missing = v !== '' && !outs.some((m) => m.id === v) ? [[v, message('Missing destination: {0}', 'Узел недоступен для выбора: {0}', nodeById(v) ? nodeById(v).name : v)]] : [];
        const opts = [['', tr('Not selected', 'Не выбран')], ...missing, ...outs.map((m) => [m.id, diagram.displayName(m)])];
        return `<label class="fld"><span>${esc(f.label)}</span><select data-k="${esc(f.k)}">${opts.map((o) => `<option value="${esc(o[0])}" ${v === o[0] ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select></label>`;
      }
      if (f.bool) return `<label class="chk"><input type="checkbox" data-k="${esc(f.k)}" ${n.p[f.k] ? 'checked' : ''}><span>${esc(f.label)}</span></label>`;
      if (f.options) return `<label class="fld"><span>${esc(f.label)}</span><select data-k="${esc(f.k)}">${f.options.map((o) => `<option value="${esc(o[0])}" ${n.p[f.k] === o[0] ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select></label>`;
      return `<label class="fld numf"><span>${esc(f.label)}</span><input type="number" inputmode="decimal" step="any" data-k="${esc(f.k)}" value="${esc(n.p[f.k])}" min="${f.min != null ? f.min : 0}"${f.max != null ? ` max="${f.max}"` : ''}></label>`;
    }
    insp.innerHTML = `<h2 data-kind="${esc(kindOf(n.type))}">${icon(n.type)}${esc(T.label)}<button class="x" data-act="close" aria-label="${tr('Close', 'Закрыть')}">×</button></h2>
    <div class="node-caption">${esc(diagram.displayName(n))}</div>
    <div class="s-par"><label class="fld"><span>${tr('Name', 'Название')}</span><input type="text" data-name maxlength="40" value="${esc(n.name)}"></label>
    <div class="fields">${fields}</div></div>
    <div class="s-live"><h3>${tr('Current', 'Сейчас')}</h3><dl id="live"></dl></div>
    <div class="s-chaos"><h3>${tr('Inject faults', 'Сломать')}</h3><div class="row" id="chaos"></div></div>
    <div class="row actions">${TERMINAL(n.type) ? '' : `<button class="btn" data-act="link">${tr('Connect to…', 'Связать с…')}</button>`}<button class="btn" data-act="dup">${tr('Duplicate', 'Дублировать')}</button><button class="btn danger" data-act="del">${tr('Delete', 'Удалить')}</button></div>`;
    renderChaos();
  }

  function renderChaos() {
    const box = document.querySelector('#chaos'), sel = ctx.selected(); if (!box || !sel || sel.kind !== 'node') return;
    const n = nodeById(sel.id), r = session.reading(n.id), k = kindOf(n.type); let h = '';
    // Every node can go down; the other buttons are the failure actions its type declares in the catalog.
    if (k === 'source') h += `<button class="btn ${r.down ? 'on' : ''}" data-chaos="down">${r.down ? tr('Enable traffic', 'Включить трафик') : tr('Disable traffic', 'Выключить трафик')}</button>`;
    else h += `<button class="btn ${r.down ? 'on' : ''}" data-chaos="down">${r.down ? tr('Restore node', 'Поднять узел') : tr('Take node down', 'Уронить узел')}</button>`;
    for (const action of TYPES[n.type].actions) h += chaosButton(action, r);
    box.innerHTML = h;
  }
  function chaosButton(action, r) {
    switch (action) {
      case 'spike': return `<button class="btn" data-chaos="spike">${tr('Triple traffic for 30 s', 'Всплеск ×3 на 30 с')}</button>`;
      case 'bust': return `<button class="btn ${r.bust ? 'on' : ''}" data-chaos="bust">${r.bust ? tr('Remove prompt timestamp', 'Убрать метку времени из промпта') : tr('Prepend a timestamp to the prompt', 'Метка времени в начале промпта')}</button>`;
      case 'bloat': return `<button class="btn ${r.bloat ? 'on' : ''}" data-chaos="bloat">${r.bloat ? tr('Keep one scenario in the prompt', 'Оставить в промпте один сценарий') : tr('Add all scenarios to the prompt (+20k tokens)', 'Все сценарии в промпте, +20 тыс. токенов')}</button>`;
      case 'slow': return `<button class="btn ${r.slow ? 'on' : ''}" data-chaos="slow">${r.slow ? tr('Restore speed', 'Вернуть скорость') : tr('Slow to one-third speed', 'Замедлить в 3 раза')}</button>`;
      case 'flush': return `<button class="btn" data-chaos="flush">${tr('Flush cache', 'Сбросить кэш')}</button>`;
      default: return '';
    }
  }

  // The selected node's "Current" list, from its reading.
  function renderLive(started) {
    const dl = document.querySelector('#live'), sel = ctx.selected(); if (!dl || !sel || sel.kind !== 'node') return;
    const n = nodeById(sel.id); if (!n) return; const r = session.reading(n.id), k = kindOf(n.type);
    if (!started) { const h = `<div class="idle">${tr('Click Run to see metrics for this node.', 'Нажмите «Пуск», и здесь появятся метрики узла.')}</div>`; if (dl.innerHTML !== h) dl.innerHTML = h; return; }
    const rows = [[tr('Incoming', 'Вход'), rate(r.rateIn) + ' rps']];
    if (k !== 'source') rows.push([tr('Errors', 'Ошибок'), rate(r.rateErr) + tr('/s', ' /с')]);
    if (k === 'llm') {
      rows.push([tr('In flight', 'В работе'), message('{0} of {1}', '{0} из {1}', num(r.active), num(n.p.maxSeqs))], ['<i class="sw dec"></i>decode', num(r.active - r.pre - r.bat)]);
      if (r.bat || r.batchQueued) rows.push([`<i class="sw bat"></i>${tr('batch', 'пакетные')}`, num(r.bat)]);
      rows.push(['<i class="sw pre"></i>prefill', num(r.pre)], [tr('Queue', 'Очередь'), message('{0} of {1}', '{0} из {1}', num(r.queued), num(n.p.queueMax))]);
      if (r.batchQueued) rows.push([tr('Queued batch requests', 'Пакетных ждёт'), num(r.batchQueued)]);
      rows.push([tr('Slots occupied', 'Слоты заняты'), pct(Math.min(1, r.eSlot))], [tr('Prefill utilization', 'Prefill занят'), pct(Math.min(1, r.ePre))], [tr('Generation', 'Генерация'), num(r.tokRate) + tr(' tok/s', ' ток/с')],
        [tr('Cached prompt share', 'Промпт из кэша'), pct(r.sPrompt > 1 ? r.sCached / r.sPrompt : null)],
        [tr('Active KV reserved', 'Активный KV'), pct(n.p.cacheK > 0 ? Math.min(1, r.eKv) : null)],
        [tr('Total KV with cache', 'KV с кэшем префиксов'), pct(n.p.cacheK > 0 ? r.kvUsed / (n.p.cacheK * 1000) : null)],
        [tr('Cost', 'Потрачено'), usd(r.cost)]);
    } else if (k === 'api') rows.push([tr('In flight', 'В работе'), num(r.busy)], [tr('Generation', 'Генерация'), num(r.tokRate) + tr(' tok/s', ' ток/с')], [tr('Cached prompt share', 'Промпт из кэша'), pct(r.sPrompt > 1 ? r.sCached / r.sPrompt : null)], [tr('Cost', 'Потрачено'), usd(r.cost)]);
    else if (k === 'classifier') rows.push([tr('Resolved by classifier', 'Решил сам'), pct(r.sLook > 0 ? r.sHit / r.sLook : null)], [tr('Cost', 'Потрачено'), usd(r.cost)]);
    else if (k === 'service') { rows.push([tr('Workers busy', 'Занято потоков'), message('{0} of {1}', '{0} из {1}', num(r.busy), num(n.p.conc))], [tr('Queue', 'Очередь'), num(r.queued)]); if (n.p.costHour > 0) rows.push([tr('Cost', 'Потрачено'), usd(r.cost)]); }
    else if (k === 'gateway') rows.push([tr('Retries', 'Повторов'), rate(r.rateRetry) + tr('/s', ' /с')], [tr('In flight', 'В работе'), num(r.inflight)]);
    else if (k === 'agent') rows.push([tr('Requests in flight', 'Запросов в работе'), num(r.inflight)]);
    else if (k === 'cache') rows.push([tr('Hit rate', 'Попаданий'), pct(r.sLook > 0 ? r.sHit / r.sLook : null)]);
    else if (k === 'router' && n.p.strategy === 'standby') {
      // Each destination's own count of requests received since the run started, from all its callers.
      const role = (id) => (id === n.p.primary ? tr('primary', 'основной') : id === n.p.standby ? tr('standby', 'резервный') : tr('unused', 'не используется'));
      for (const e of session.sim.kids(n.id)) rows.push([esc(cut(diagram.displayName(nodeById(e.to)), 18)) + ' · ' + role(e.to), message('{0} requests', 'запросов: {0}', num(session.reading(e.to).received))]);
    }
    else if (k === 'router') {
      const ks = session.sim.kids(n.id), tot = ks.reduce((a, e) => a + session.edgeReading(e.id).rate, 0);
      for (const e of ks) rows.push([esc(cut(diagram.displayName(nodeById(e.to)), 18)), pct(tot > 0 ? session.edgeReading(e.id).rate / tot : null)]);
      if (n.p.strategy === 'cascade') rows.push([tr('Escalations', 'Эскалаций'), rate(r.rateEsc) + tr('/s', ' /с')]);
    }
    const h = rows.map((x) => `<dt>${x[0]}</dt><dd>${x[1]}</dd>`).join(''); if (dl.innerHTML !== h) dl.innerHTML = h;
  }

  // Reference fields a change has just shown, all of them empty: each takes a different destination of the node, in
  // diagram order, once. From then on they are saved values that only the user changes.
  function fillRefs(n, hidden) {
    const shown = hidden.filter((f) => f.showIf(n.p));
    if (!shown.length || shown.some((f) => n.p[f.k] !== '')) return;
    const outs = session.graph.edges.filter((e) => e.from === n.id).map((e) => e.to);
    shown.forEach((f, i) => { if (outs[i] !== undefined) n.p[f.k] = outs[i]; });
  }

  insp.addEventListener('input', (ev) => {
    const sel = ctx.selected(), n = sel && sel.kind === 'node' && nodeById(sel.id); if (!n) return; const el = ev.target;
    // Typing in one field is one undo step: its key joins the edits until the field commits its value (change). A pick
    // in a list or a checkbox is always a step of its own: one that redraws the form may lose its control before change.
    if (el.hasAttribute('data-name')) { session.editInputs(() => { n.name = el.value || TYPES[n.type].label; }, { key: 'name:' + n.id, layoutOnly: true }); diagram.fitName(n); insp.querySelector('.node-caption').textContent = diagram.displayName(n); ctx.save(); return; }
    const k = el.dataset.k; if (!k) return; const f = TYPES[n.type].fields.find((x) => x.k === k), key = 'field:' + n.id + ':' + k;
    if (f.bool) { diagram.editModel(() => { n.p[k] = el.checked; }); if (TYPES[n.type].fields.some((x) => x.showIf)) render(); }   // флажок может показать или скрыть зависимые поля
    else if (f.ref !== undefined) {
      // Two reference fields of a node never name the same node: picking the other field's node swaps the two.
      diagram.editModel(() => {
        const was = n.p[k];
        for (const o of TYPES[n.type].fields) if (o.ref !== undefined && o.k !== k && el.value !== '' && n.p[o.k] === el.value) n.p[o.k] = was;
        n.p[k] = el.value;
      });
      diagram.renderEdges(); render();
    }
    else if (f.options) {
      const hidden = TYPES[n.type].fields.filter((x) => x.ref !== undefined && x.showIf && !x.showIf(n.p));
      diagram.editModel(() => { n.p[k] = el.value; fillRefs(n, hidden); });
      diagram.renderEdges(); render();
    }
    else {
      const v = parseFloat(String(el.value).replace(',', '.')); if (!isFinite(v)) return;
      diagram.editModel(() => { n.p[k] = clamp(v, f); }, { key, calibration: f.calibration });
      if (f.rebuild) diagram.rebuildNode(n);
      diagram.markSel();
    }
    ctx.renderLive(true); ctx.save();
  });
  insp.addEventListener('change', () => session.sealEdit());
  insp.addEventListener('click', (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    const act = b.dataset.act, ch = b.dataset.chaos, sel = ctx.selected();
    if (act === 'close') return ctx.select(null);
    if (act === 'del') return diagram.removeSel();
    if (act === 'dup') return diagram.duplicate();
    if (act === 'link') { const id = sel.id; if (ctx.narrow()) ctx.select(null); diagram.setLink(id); return; }
    if (ch) {
      // A fault is not graph-undoable: it cancels a fast-forward first, mutates the run then shown, and lowers validated
      // evidence across the open diagram and current run snapshots.
      const id = sel.id;
      diagram.applyFault((G, sim) => {
        const r = session.reading(id);
        if (ch === 'down') (r.down ? sim.restore(id) : sim.kill(id));
        if (ch === 'slow') sim.setSlow(id, !r.slow);
        if (ch === 'flush') sim.flush(id);
        if (ch === 'spike') sim.spike(id, 30);
        if (ch === 'bust' || ch === 'bloat') sim.flag(id, [ch, !r[ch]]);
      });
      renderChaos(); ctx.renderLive(true); ctx.save();
      if (!session.running && (ch === 'flush' || ch === 'spike')) ctx.toast(tr('Run the simulation to see the effect.', 'Поломка сработает, когда запустите симуляцию'));
    }
  });

  const palette = document.querySelector('#pal');
  function renderPalette() {
    let html = '', group = '';
    for (const [type, meta] of Object.entries(TYPES)) {
      if (meta.group !== group) {
        group = meta.group;
        html += '<p>' + esc(group) + '</p>';
      }
      html += '<button data-kind="' + esc(kindOf(type)) + '" data-type="' + esc(type) + '">' + icon(type) + esc(meta.label) + '</button>';
    }
    palette.innerHTML = html;
  }
  palette.addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b) diagram.addNode(b.dataset.type); });

  return { render, renderChaos, renderLive, renderPalette };
}

module.exports = { createInspector };
