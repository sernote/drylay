'use strict';
// What the run shows as numbers: the clock, the KPI strip with the evidence level, the TTFT chart, the run summary
// with its cost and capacity, the A/B baseline and the fast-forward job. Totals come from the run's own snapshot
// and summary; the metric catalog gives each metric its display unit and better direction.
const { BASIS, BASIS_HINT, exportScenario } = require('../types.js');
const { DAY } = require('../sim.js');
const { getMetric } = require('../metrics/catalog.js');
const { tr, message, esc, fixed, num, rate, secs, percent, pct, metric, metricPct, usd, dot, clock, setText, setHTML } = require('./format.js');

// The same columns describe a saved run, a shared comparison and a reference with only A.
function comparisonHead(a, b) {
  const change = b == null ? '' : `<th>${esc(b)}</th><th aria-label="${tr('Change, %', 'Изменение, %')}">Δ</th>`;
  return `<thead><tr><th>${tr('Metric', 'Метрика')}</th><th>${esc(a)}</th>${change}</tr></thead>`;
}

function errorLabel(k) {
  switch (k) {
    case '429': return tr('gateway limit', 'лимит шлюза');
    case 'api_429': return tr('API limit', 'лимит API');
    case 'queue_full': return tr('queue full', 'очередь полна');
    case 'kv_oom': return tr('KV cache full', 'не хватает KV-памяти');
    case 'timeout': return tr('timeout', 'таймаут');
    case 'down': return tr('node down', 'узел лежит');
    case 'blocked': return 'guardrails';
    case 'no_upstream': return tr('no upstream', 'некуда слать');
    default: return k;
  }
}

// ctx: session; setRunning(value); blocked(): a start is refused and the user told why; renderLive(force);
// renderChaos(); save(); caseCard(): the HTML of the open bundled case, or ''; basisNote(): the open diagram's evidence
// note in the language of the page. The page passes the session's fast-forward reports to replayChanged(kind).
function createResults(ctx) {
  const { session } = ctx;
  const $ = (s) => document.querySelector(s);

  function renderStand() {
    const G = session.graph;
    const scope = G.basis === 'validated' && G.basisNote ? `<p class="note basis-scope">${esc(ctx.basisNote())}</p>` : '';
    const cr = ctx.caseRun ? ctx.caseRun() : null;
    const caseAction = cr ? `<div class="row case-run"><button class="btn primary" data-fast="${cr.duration}">${esc(message('Run {0} · {1} s', 'Прогнать {0} · {1} с', cr.variant.toUpperCase(), num(cr.duration)))}</button><span class="note">${esc(message('1 run, seed {0}', 'Один прогон, seed {0}', cr.seed ?? 7))}</span></div>` : '';
    const fast600 = cr && cr.duration === 600 ? '' : `<button class="btn" data-fast="600">${tr('10 minutes', '10 минут')}</button>`;
    $('#insp').innerHTML = `<h2>${tr('Run summary', 'Стенд')}<button class="x" data-act="close" aria-label="${tr('Close', 'Закрыть')}">×</button></h2>${ctx.caseCard()}${ctx.reviewCard()}${caseAction}${scope}
    <h3>${tr('Fast-forward', 'Быстрый прогон')}</h3><div class="row fast-row">${fast600}<button class="btn" data-fast="${DAY}">${tr('One day in 48 simulated minutes', 'Сутки, сжатые в 48 минут')}</button></div>
    <p class="note" id="st-prog"></p>
    <h3 id="st-title"></h3><dl id="st-traffic"></dl><p id="st-outstanding" class="note"></p>
    <dl class="kv" id="st-money"></dl>
    <details class="cost-note"><summary>${tr('How costs are calculated', 'Как считаются расходы')}</summary>
      <p class="note" id="st-perreq"></p><p class="note" id="st-even"></p>
    </details>
    <h3>${tr('LLM capacity', 'Мощность LLM')}</h3><dl class="kv" id="st-cap"></dl><dl class="kv" id="st-tpot"></dl><p class="note" id="st-need"></p>
    <div class="fields"><label class="fld numf"><span>${tr('Target peak utilization, %', 'Порог закупки, % загрузки в пике')}</span><input type="number" inputmode="decimal" id="cfg-thr" min="10" max="100" value="${session.graph.cfg.thr}"></label></div>
    <div id="st-batch"></div>
    <div id="st-clients"></div>
    <section id="st-before"><h3>${tr('Single-run comparison', 'Сравнение по одному прогону')}</h3><div id="st-ab"></div><div class="row" id="st-ab-btn"></div></section>
    <details class="how"><summary>${tr('Build a diagram', 'Как собрать стенд')}</summary><ol>
      <li>${tr('Select a node type to add it to the canvas.', 'Нажмите узел в списке, и он появится на холсте.')}</li>
      <li>${tr('Drag the dot on a node to another node to connect them. The arrow shows which node makes the call.', 'Потяните за точку на краю узла к другому узлу. Стрелка означает вызов.')}</li>
      <li>${tr('Click Run and select a node to see its settings, view live metrics or inject a fault.', 'Нажмите «Пуск» и выберите узел: появятся его параметры, живые метрики и поломки.')}</li></ol></details>`;
    renderStandLive(true);
    renderFastProgress();
  }
  let standT = 0;
  function renderStandLive(force) {
    if (!$('#st-money')) return;
    const now = performance.now(); if (!force && now - standT < 700) return; standT = now;
    const sim = session.sim, G = session.graph, s = sim.summary(G.cfg.thr, true), started = sim.t > 0;
    // Keep the reference available while measured values occupy the visible part of the
    // inspector. A manual toggle takes precedence until the next run/reset boundary.
    const reference = $('#insp .case-reference');
    if (reference && reference.dataset.running !== String(started)) {
      reference.open = !started;
      reference.dataset.running = String(started);
    }
    const scopeEl = $('#insp .basis-scope');
    if (scopeEl && (G.basis !== 'validated' || !G.basisNote)) scopeEl.remove();
    const kv = (rows) => rows.map((x) => `<dt>${x[0]}</dt><dd>${x[1]}</dd>`).join('');
    const models = G.nodes.filter((n) => sim.kind(n.type) === 'llm');
    setText($('#st-title'), started ? tr('My run', 'Мой прогон') : tr('On the canvas', 'На схеме'));
    const traffic = started ? [
      [tr('Arrivals', 'Входящие'), s.arr], [tr('Succeeded', 'Успешные'), s.ok], [tr('Failed', 'Ошибки'), s.fail],
    ] : [
      [tr('Clients', 'Клиенты'), G.nodes.filter((n) => sim.kind(n.type) === 'source').length],
      [tr('LLM nodes', 'LLM-ноды'), models.length], [tr('Slots', 'Слоты'), models.reduce((total, n) => total + n.p.maxSeqs, 0)],
    ];
    setHTML($('#st-traffic'), traffic.map(([label, count]) => `<div><dt>${label}</dt><dd>${num(count)}</dd></div>`).join(''));
    const pending = s.arr - s.ok - s.fail;
    setText($('#st-outstanding'), started && pending > 0 ? message('Still in flight · {0}', 'Ещё в работе · {0}', num(pending)) : '');
    $('#st-before').hidden = !started && !session.baseline && !session.fast.busy;
    const warming = started && session.running && s.T < 25 && s.ok < 20;
    const apiNodes = G.nodes.filter((n) => n.type === 'api');
    const apiCalls = apiNodes.reduce((a, n) => a + (session.reading(n.id)?.received || 0), 0);
    const apiCost = apiNodes.reduce((a, n) => a + (session.reading(n.id)?.cost || 0), 0);
    setHTML($('#st-money'), !started ? '' : kv([
      [tr('TTFT p50 / p95', 'TTFT p50 / p95'), secs(s.ttft50) + ' / ' + secs(s.ttft95) + tr(' s', ' с')],
      [tr('End-to-end p95', 'Полное время p95'), secs(s.e2e95) + tr(' s', ' с')],
      [tr('Success among finished', 'Успех среди завершённых'), metricPct('okShare', s.okShare)],
      [message('Spent in {0}', 'Потрачено за {0}', clock(s.T)), usd(s.cost)], [tr('Per hour', 'В час'), usd(s.perHour)], [tr('Per year at this load', 'В год при такой нагрузке'), warming ? '—' : usd(s.perYear)],
      [tr('Per successful request', 'За успешный запрос'), warming ? '—' : usd(s.perReq)], [tr('Per million output tokens', 'За млн токенов ответа'), warming ? '—' : usd(s.perMTok)],
      ...(apiNodes.length ? [[tr('External API calls', 'Вызовов внешнего API'), num(apiCalls)], [tr('External API spend', 'Расход на внешний API'), usd(apiCost)]] : []),
      ...(s.nOwn ? [[tr('Idle time on owned GPUs', 'Своё железо простаивает'), num(s.ownIdleDay) + tr(' GPU-hours/day', ' GPU-ч в сутки')]] : [])]));
    setHTML($('#st-perreq'), !started ? '' : warming
      ? tr('Warming up… Unit costs appear once enough requests finish or 25 s elapse.', 'Мало данных: цена запроса появится после 20 завершений или 25 с.')
      : s.perReq == null ? '' : tr(
        'Cost per successful request divides total spend by successful completions during the run. Failed and unfinished requests also incur costs, which can skew the result early in a run or when requests take a long time.',
        '«За успешный запрос» — все расходы за прогон, делённые на успешные завершения за то же время. Неуспешные запросы и те, что ещё в работе, тоже стоят денег: в начале прогона и на длинных запросах число смещено.'
      ));
    let breakEven = '';
    const ev = s.even;
    if (started && ev) {
      const apiLabel = ctx.displayName ? ctx.displayName(ev.apiName) : ev.apiName;
      const api = message('“{0}”', '«{0}»', esc(apiLabel));
      const estimate = ev.u <= 1
        ? message(
          'Across the pool, self-hosted LLM nodes cost less than {0} above {1} utilization.',
          'В среднем по пулу свои LLM-ноды дешевле {0}, когда пул загружен больше чем на {1}.',
          api, pct(ev.u)
        )
        : message(
          'At these prices, the self-hosted pool costs more than {0} even at full utilization.',
          'В среднем по пулу при таких ценах свои LLM-ноды дороже {0} даже при полной загрузке.',
          api
        );
      const callCost = message(
        'A call now costs {0} on the pool. The same tokens would cost {1} through {2}, assuming the same share of prompt tokens came from cache.',
        'Вызов на своих нодах сейчас стоит {0}. Те же токены через {2} стоили бы {1}, если бы провайдер брал из кэша ту же долю промпта, что свои ноды.',
        usd(ev.ownCall), usd(ev.apiCall), api
      );
      breakEven = estimate + ' ' + callCost;
      if (ev.nApi > 1) breakEven += message(
        ' Prices come from the first of {0} external APIs in the diagram.',
        ' Цены взяты у первого из {0} внешних API на схеме.', ev.nApi
      );
    }
    setHTML($('#st-even'), breakEven);
    $('#insp .cost-note').hidden = !breakEven && !$('#st-perreq').textContent;
    let capacity = '';
    if (started) {
      capacity = s.util == null
        ? '<div class="idle">' + tr('This diagram has no LLM nodes.', 'На схеме нет LLM-нод.') + '</div>'
        : kv([
          [tr('Utilization during billed hours', 'Загрузка оплаченных часов'), metricPct('util', s.util)],
          [tr('Limiting resource', 'Что держит'), s.bind === 'kv' ? tr('KV cache', 'KV-память') : s.bind === 'pre' ? 'prefill' : tr('decode slots', 'слоты decode')],
          [tr('Peak one-minute pool utilization', 'Пик всего пула за минуту'), metricPct('peak', s.peak)],
        ]);
    }
    setHTML($('#st-cap'), capacity);
    const ms = (k) => metric(k, s[k], (v) => fixed(v, 2));
    setHTML($('#st-tpot'), !started || (s.tpot50 == null && s.tpot95 == null) ? '' : kv([
      [tr('TPOT p50 / p95, ms/token', 'TPOT p50 / p95, мс на токен'), ms('tpot50') + ' / ' + ms('tpot95')],
    ]));
    // A saturated pool and requests too large for any node can happen together: both notes, neither hides the other.
    let need = '';
    if (started && s.need != null && (s.saturated || !s.kvUnfit)) {
      if (s.needAtLeast) {
        need = message('The pool reached capacity at {0} peak utilization', 'Пул упёрся в потолок: загрузка в пике {0}', metricPct('peak', s.peak));
        if (s.shed) need += tr(', with requests rejected or timing out in node queues', ', ноды отказывали в месте или запросы истекали в их очереди');
        need += message(
          '. Excess demand is invisible in the utilization figures. The pool needs at least {0} nodes',
          '. Лишний спрос не виден в загрузке, поэтому точное число нод отсюда не вычислить: нужно не меньше {0}', s.need
        );
        if (s.need > s.nLlm) need += message(' and has {0}', ', а есть {0}', s.nLlm);
        need += tr(
          '. To size the pool, vary the node count or run <code>capacity --find nodes</code> in the CLI.',
          '. Точное число даст подбор: прогоны с разным числом нод или в CLI <code>capacity --find nodes</code>.'
        );
      } else {
        need = message('Nodes needed at {0} target peak utilization: {1}. Available: {2}.',
          'При пороге {0} в пике нужно нод: {1}. На схеме: {2}.', percent(G.cfg.thr), s.need, s.nLlm);
        if (s.need < s.nLlm) need += message(' Spare nodes: {0}.', ' Лишних: {0}.', s.nLlm - s.need);
        else if (s.need > s.nLlm) need += message(' Additional nodes needed: {0}.', ' Не хватает: {0}.', s.need - s.nLlm);
        else need += tr(' No spare nodes.', ' Лишних нет.');
      }
    }
    if (started && s.kvUnfit) {
      need += (need ? ' ' : '') + tr(
        'Requests whose prompt and answer exceed one node\'s KV cache (<code>cacheK</code>) fail with <code>kv_oom</code>. Adding or removing nodes will not make them fit: increase <code>cacheK</code> or shorten prompts.',
        'Запросы, у которых промпт и ответ вместе больше KV-памяти одной ноды (<code>cacheK</code>), завершаются ошибкой <code>kv_oom</code>. Число нод тут не поможет: увеличьте <code>cacheK</code> или сократите промпты.'
      );
    }
    setHTML($('#st-need'), need);
    setHTML($('#st-batch'), !s.bArr ? '' : `<h3>${tr('Batch requests', 'Пакетные запросы')}</h3><dl class="kv">` + kv([[tr('Completed', 'Выполнено'), message('{0} of {1}', '{0} из {1}', num(s.bOk), num(s.bArr))], [tr('Missed deadline', 'Не успели к сроку'), num(s.bFail)], [tr('Average wait', 'Среднее ожидание'), secs(s.bWait) + tr(' s', ' с')]]) + '</dl>');
    const sources = G.nodes.filter((n) => sim.kind(n.type) === 'source');
    setHTML($('#st-clients'), !started || sources.length < 2 || !s.bySource ? ''
      : `<h3>${tr('By client', 'По клиентам')}</h3><table class="ab clients"><thead><tr><th>${tr('Client', 'Клиент')}</th><th>${tr('OK', 'Усп.')}</th><th>TTFT</th><th>E2E</th><th>${tr('$/task', '$/зад.')}</th></tr></thead><tbody>`
        + sources.map((n) => {
          const c = s.bySource[n.id] || {};
          const label = ctx.displayName ? ctx.displayName(n.name) : n.name;
          return `<tr><th title="${esc(label)}">${esc(label)}</th><td>${metricPct('okShare', c.okShare)}</td><td>${secs(c.ttft95)}</td><td>${secs(c.e2e95)}</td><td>${warming ? '—' : usd(c.perReq)}</td></tr>`;
        }).join('')
        + `</tbody></table><p class="note">${tr('p95 latencies in seconds; batch clients show —.', 'Задержки p95 в секундах; у пакетных клиентов — прочерк.')}</p>`);
    renderAB(s);
  }
  function renderAB(s) {
    const base = session.baseline;
    let h, b;
    if (!base && session.runEdited && !session.fast.busy) {
      h = `<p class="note">${tr(
        'The diagram changed. Repeat the run before saving. Scheduled events will repeat, manual faults will not.',
        'Схема изменилась. Перед сохранением повторите прогон. Учтём запланированные события, ручные сбои не повторятся.'
      )}</p>`;
      b = `<button class="btn" data-ab="refresh">${tr('Run for the same duration', 'Прогнать столько же')}</button>`;
    } else if (!base) {
      h = `<p class="note">${tr('Save this run to test a change on the same traffic.', 'Сохраните прогон, чтобы проверить изменение на том же трафике.')}</p>`;
      // A busy fast-forward is partial: it cannot become the baseline.
      b = `<button class="btn" data-ab="save" ${session.sim.t > 0 && !session.fast.busy ? '' : 'disabled'}>${tr('Save this run', 'Запомнить прогон')}</button>`;
    } else {
      const B = base.s, stale = session.baselineStale, same = !stale && Math.abs(s.T - B.T) <= Math.max(1, B.T * 0.02);
      // The better direction of each metric comes from the catalog.
      const row = (label, f, k) => {
        const a = B[k], c = stale ? null : s[k], show = (v) => metric(k, v, f), better = getMetric(k).better; let d = '—', cls = '';
        if (!stale && a != null && c != null && a !== 0) {
          const x = (c - a) / Math.abs(a);
          d = Math.abs(x) < 0.005 ? percent(0) : (x > 0 ? '+' : '−') + percent(Math.abs(x) * 100);
          if (better && Math.abs(x) >= 0.005) cls = (x < 0) === (better === 'low') ? 'good' : 'bad';
        }
        return `<tr><th>${label}</th><td>${show(a)}</td><td>${stale ? '—' : show(c)}</td><td class="${cls}">${d}</td></tr>`;
      };
      h = `<table class="ab">${comparisonHead(tr('Saved', 'Было'), tr('Current', 'Сейчас'))}<tbody>${
        row(tr('Requests', 'Запросов'), num, 'arr') + row(tr('Successful', 'Успешных'), percent, 'okShare') + row(tr('$ per successful request', '$ за успешный запрос'), usd, 'perReq') + row(tr('$ per hour', '$ в час'), usd, 'perHour')
        + row('TTFT p95', secs, 'ttft95') + row(tr('End-to-end p95', 'Ответ p95'), secs, 'e2e95') + row(tr('TPOT p95, ms/token', 'TPOT p95, мс на токен'), (v) => fixed(v, 2), 'tpot95') + row(tr('Utilization', 'Загрузка'), percent, 'util') + row(tr('Cached prompt share', 'Из кэша'), percent, 'hit')}</tbody></table>`;
      if (stale) {
        h += `<p class="note">${session.staleReason === 'fault'
          ? tr('A fault was injected after you saved the run. Click “Run for the same duration” to replay it on the same traffic and compare.', 'После сохранения вы добавили сбой. Нажмите «Прогнать столько же», чтобы повторить прогон со сбоем на том же трафике.')
          : tr('The diagram changed since the last run. Click “Run for the same duration” to compare.', 'Схема изменилась после прогона. Нажмите «Прогнать столько же», чтобы сравнить честно.')}</p>`;
      } else if (!same) {
        h += `<p class="note">${message('The saved run lasted {0} and this one lasted {1}. Click “Run for the same duration” to compare equal intervals.', 'Сохранённый прогон длился {0}, текущий — {1}. Нажмите «Прогнать столько же», чтобы сравнить одинаковые интервалы.', clock(B.T), clock(s.T))}</p>`;
      } else {
        // Money is a forecast only when both sides stand on measured evidence; either side assumed makes it illustrative.
        const known = (b) => (b && BASIS[b] ? b : 'assumed');
        const assumed = known(session.graph.basis) === 'assumed' || known(base.basis) === 'assumed';
        const eff = (B.perHour - s.perHour) * 8760;
        // Saturation or lost requests only: a target that asks for more nodes is not an overloaded pool. Without kvUnfit,
        // needAtLeast is a saturated pool.
        const degraded = !!(s.kvUnfit || s.needAtLeast || (s.okShare != null && s.okShare < 0.99));
        let verdict;
        if (Math.abs(eff) < 1) {
          const prShift = B.perReq != null && s.perReq != null && B.perReq > 0 ? (s.perReq - B.perReq) / B.perReq : 0;
          if (Math.abs(prShift) >= 0.02) {
            const delta = (prShift > 0 ? '+' : '−') + percent(Math.abs(prShift) * 100);
            const okShifted = B.okShare != null && s.okShare != null && Math.abs(s.okShare - B.okShare) >= 0.005;
            verdict = okShifted
              ? message('Hourly spend stayed the same, but cost per successful request changed by {0} because success rate shifted.', 'Почасовой расход тот же, но цена успешного запроса сдвинулась на {0}, потому что изменилась доля успешных.', delta)
              : message('Hourly spend stayed the same, while cost per successful request changed by {0}.', 'Почасовой расход не изменился, но цена успешного запроса изменилась на {0}.', delta);
          } else {
            verdict = tr('Spending stayed the same.', 'Расход не изменился.');
          }
        } else if (eff > 0) {
          if (degraded) {
            verdict = message('Hourly spend is {0}/year lower, but the pool is overloaded or dropping requests (not a valid saving).', 'Почасовой расход ниже на {0} в год, но пул перегружен или теряет запросы — это не экономия.', usd(eff));
          } else if (assumed) {
            verdict = message('Illustrative difference on assumed prices: {0}/year (compare variants, not a budget forecast).', 'Условная разница при условных ценах: {0} в год (сравнение вариантов, не прогноз бюджета).', usd(eff));
          } else {
            verdict = dot(message('Annual savings at this load: {0}', 'Экономия за год при такой нагрузке: {0}', usd(eff)));
          }
        } else {
          verdict = dot(message('Annual spending would rise by {0}', 'Расход за год вырастет на {0}', usd(-eff)));
        }
        h += `<p class="note">${verdict}${
          Math.abs(s.arr - B.arr) > B.arr * 0.02 ? tr(' Request counts differ, so traffic volume accounts for part of the change.', ' Запросов пришло разное число, поэтому часть разницы даёт объём, а не схема.') : ''}</p>`;
      }
      const canShareAB = !!(base.graph && JSON.stringify(exportScenario(base.graph)) !== JSON.stringify(exportScenario(session.graph)));
      b = `<button class="btn" data-ab="rerun">${tr('Run for the same duration', 'Прогнать столько же')}</button>`;
      if (base.graph && !ctx.embed)
        b += `<button class="btn" data-review-open="baseline" aria-haspopup="dialog">${tr('Test under load', 'Проверить под нагрузкой')}</button>`;
      if (canShareAB) b += `<button class="btn" data-ab="share">${tr('Share A/B', 'Поделиться A/B')}</button>`;
      b += `<button class="btn" data-ab="drop">${tr('Forget run', 'Забыть прогон')}</button>`;
    }
    setHTML($('#st-ab'), h); setHTML($('#st-ab-btn'), b);
  }
  function renderFastProgress() {
    const { busy, target, stopped } = session.fast;
    let text = '';
    if (busy) {
      text = message('Simulating {0} of {1}…', 'Считаю: {0} из {1}…', clock(session.sim.t), clock(target));
    } else if (stopped) {
      text = tr('Fast-forward stopped. Start it again for a complete result.', 'Быстрый прогон остановлен. Запустите его снова, чтобы получить полный итог.');
    } else if (target) {
      text = message('Finished. Simulated time: {0}.', 'Готово: {0} модельного времени.', clock(target));
    }
    setText($('#st-prog'), text);
  }
  // A new run of the diagram, stepped by the session in chunks so the page stays responsive. start() starts it.
  function fastRun(start) {
    if (ctx.blocked()) return;
    ctx.setRunning(false);
    chunks = 0;
    start();
  }
  // A report of the job that owns the session: every chunk shows its progress and keeps Save this run disabled, every
  // sixth also its numbers. When it finishes or is cancelled, the run shown changes: the finished one or the run it
  // would have replaced, and the panel is drawn again for it.
  let chunks = 0;
  function replayChanged(kind) {
    renderFastProgress();
    if (kind === 'progress') {
      const save = $('#insp [data-ab="save"]'); if (save) save.disabled = true;
      if (++chunks % 6 === 0) ctx.renderLive(true);
      return;
    }
    chunks = 0;
    ctx.renderChaos(); ctx.renderLive(true);
    if (kind === 'done' && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('drylay:run-complete', { detail: { case: ctx.caseSlug ? ctx.caseSlug() : null } }));
    }
  }

  const insp = $('#insp');
  insp.addEventListener('input', (ev) => {
    if (ev.target.id !== 'cfg-thr') return;
    const v = parseFloat(ev.target.value); if (!isFinite(v)) return;
    // The target only sizes the pool: the run and the baseline's traffic stay comparable.
    session.editInputs((G) => { G.cfg.thr = Math.min(100, Math.max(10, v)); }, { key: 'cfg:thr', layoutOnly: true });
    renderStandLive(true); ctx.save();
  });
  insp.addEventListener('click', (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    if (b.dataset.fast) return fastRun(() => session.startReplay(+b.dataset.fast));
    if (b.dataset.ab === 'save' || b.dataset.ab === 'drop') {
      if (b.dataset.ab === 'save') {
        if (!session.saveBaseline()) return renderStandLive(true);
      } else session.dropBaseline();
      ctx.onBaselineChange?.();
      // A saved diagram changes which pair the shortcut at the top runs.
      const entry = insp.querySelector('.review-entry');
      if (entry) entry.outerHTML = ctx.reviewCard();
      return renderStandLive(true);
    }
    if (b.dataset.ab === 'refresh' && !session.fast.busy) return fastRun(() => session.startReplay(session.sim.t));
    if (b.dataset.ab === 'rerun') return fastRun(() => session.rerun());
    if (b.dataset.ab === 'share') return ctx.onShareAB?.();
  });

  function drawChart() {
    const sim = session.sim, c = $('#chart'), w = c.clientWidth, h = c.clientHeight; if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1; if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const x = c.getContext('2d'), cs = getComputedStyle(document.documentElement), col = (v) => cs.getPropertyValue(v).trim();
    x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
    // The last `span` seconds of the run. A shorter run fills the width with what it has (at least 10 s), so the line
    // spans the chart from its first samples instead of a sliver at the left.
    const day = sim.dayMode(), fastSpan = !day && !session.fast.busy && session.fast.target > 180 && session.fast.target <= 600 ? session.fast.target : 180;
    const span = day ? DAY : fastSpan, t1 = Math.max(10, sim.t), t0 = Math.max(0, t1 - span), shown = t1 - t0, X = (t) => (t - t0) / shown * w;
    const H = sim.hist.filter((p) => p.t >= t0); let max = 0, maxR = 0; for (const p of H) { if (p.ttft95 > max) max = p.ttft95; if (p.rps > maxR) maxR = p.rps; }
    const top = max <= 0 ? 1 : [0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300].find((v) => v >= max * 1.15) || max * 1.2;
    const y0 = 20, Y = (v) => h - 3 - (v / top) * (h - y0 - 3), bw = Math.max(1, w / shown);
    if (maxR > 0) {                          // фон: входящий трафик
      x.fillStyle = col('--ink-2'); x.globalAlpha = 0.16; x.beginPath(); x.moveTo(X(H[0].t), h);
      const sm = day ? 30 : 5; let acc = 0, q = [];
      for (const p of H) { q.push(p.rps); acc += p.rps; if (q.length > sm) acc -= q.shift(); x.lineTo(X(p.t), h - (acc / q.length) / (maxR * 1.1) * (h - y0)); }
      x.lineTo(X(H[H.length - 1].t), h); x.closePath(); x.fill(); x.globalAlpha = 1;
    }
    x.fillStyle = col('--bad'); for (const p of H) if (p.failShare > 0) { const bh = Math.max(2, p.failShare * (h - y0)); x.globalAlpha = 0.3; x.fillRect(X(p.t) - bw, h - bh, Math.max(1.5, bw), bh); } x.globalAlpha = 1;
    x.strokeStyle = col('--ink-2'); x.lineWidth = 1; x.setLineDash([3, 3]);
    for (const e of sim.events) if (e.t >= t0) { x.beginPath(); x.moveTo(X(e.t), y0 - 2); x.lineTo(X(e.t), h); x.stroke(); }
    x.setLineDash([]); x.strokeStyle = col('--flow'); x.lineWidth = 1.8; x.lineJoin = 'round'; x.beginPath(); let pen = false;
    for (const p of H) { if (p.ttft95 == null) { pen = false; continue; } const px = X(p.t), py = Y(p.ttft95); if (pen) x.lineTo(px, py); else x.moveTo(px, py); pen = true; }
    x.stroke();
    const last = sim.events[sim.events.length - 1], scale = message('TTFT p95, scale to {0} s', 'TTFT p95, шкала до {0} с', top < 1 ? fixed(top, 2) : num(top));
    setText($('#ch-label'), last && sim.t - last.t < 20 ? `${scale}. ${clock(last.t)} ${last.text}` : message('{0} · traffic in gray', '{0}; серым трафик', scale));
  }

  // The clock, the KPI strip, the chart and the run summary.
  function renderLive(force, started) {
    const sim = session.sim, G = session.graph;
    const day = sim.dayMode(), hod = sim.hourOfDay();
    setText($('#clock'), day ? message('day {0}, {1}:{2}', 'сутки {0}, {1}:{2}', Math.floor(sim.t / DAY) + 1, String(Math.floor(hod)).padStart(2, '0'), String(Math.floor(hod % 1 * 60)).padStart(2, '0')) : clock(sim.t));
    const bs = G.basis && BASIS[G.basis] ? G.basis : 'assumed', bk = $('#k-basis');
    setText(bk, BASIS[bs]); bk.parentNode.className = 'kpi basis b-' + bs; bk.parentNode.title = BASIS_HINT[bs] + (G.basisNote ? '. ' + ctx.basisNote() : '');
    const s = sim.snapshot();
    setText($('#k-rps'), started ? rate(s.rps) : '—');
    setText($('#k-ok'), started ? metricPct('okShare', s.okShare) : '—'); $('#k-ok').parentNode.classList.toggle('bad', s.okShare != null && s.okShare < 0.99);
    setText($('#k-ttft'), started ? secs(s.ttft50) + ' / ' + secs(s.ttft95) : '—');
    setText($('#k-e2e'), started ? secs(s.e2e95) : '—');
    setText($('#k-tok'), started ? num(s.tok) : '—');
    setText($('#k-hit'), started ? metricPct('hit', s.hit) : '—');
    const run = sim.summary(G.cfg.thr, false);
    setText($('#k-cost'), started ? usd(run.perReq) : '—');
    setText($('#k-util'), started ? metricPct('util', run.util) : '—');
    const errEntries = Object.entries(s.errs).sort((a, b) => b[1] - a[1]);
    const fullErrs = errEntries.map(([k, v]) => `${errorLabel(k)}: ${num(v)}`).join(', ');
    const shortErrs = errEntries.length ? `${errorLabel(errEntries[0][0])}: ${num(errEntries[0][1])}${errEntries.length > 1 ? ` +${errEntries.length - 1}` : ''}` : '';
    const errEl = $('#k-err');
    setText(errEl, started ? (shortErrs || tr('none', 'нет')) : '—');
    errEl.parentNode.classList.toggle('bad', !!shortErrs);
    errEl.parentNode.title = fullErrs || tr('Errors in the last 10 s', 'Ошибки за последние 10 с');
    errEl.parentNode.dataset.fullErrs = fullErrs;
    drawChart(s);
    renderStandLive(force === true);
  }

  return { renderStand, renderStandLive, renderFastProgress, replayChanged, renderLive, drawChart };
}

module.exports = { createResults, comparisonHead };
