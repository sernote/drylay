'use strict';
// Entry points into a review, in context order. All inputs are snapshots. Building a choice never
// mutates the board, its history or the live run. The demonstration is the real bundled case.
const { tr, message, esc } = require('./format.js');
const { kindOf } = require('../sim.js');
const { cloneGraph, withSets, InputError } = require('../experiments/variants.js');
const { addReplica, replicaOptions } = require('../experiments/review-replicas.js');
const { DEMO, ReviewError } = require('../experiments/review-plan.js');
const { fromLink, makePlan, linkDocument, diagramsOnly, restore } = require('../review/portable.js');

const standard = Object.freeze({
  loads: Object.freeze([1]),
  stress: Object.freeze([0.5, 1.5, 2]),
  slo: 'e2e95<=19,okShare>=99.5',
  seed: 7,
  seeds: 3,
  duration: 120,
  warmup: 30,
});
const nodes = (g, k) => g.nodes.filter((n) => kindOf(n.type) === k);
// Recorded traces and daily profiles plan their own natural window instead of a fixed 120 s slice.
const hasNaturalWindow = (...graphs) =>
  graphs.some((g) => g && Array.isArray(g.nodes) && nodes(g, 'source').some((s) => s.trace || s.p?.profile === 'day'));
const defaultRun = (...graphs) =>
  (hasNaturalWindow(...graphs) ? { ...standard, duration: null, warmup: null, stress: [] } : standard);
function sharedDefaultRun(pair, board, open) {
  if (hasNaturalWindow(pair.baseDoc, pair.edited ? board : pair.docB)) {
    return { ...standard, duration: null, warmup: null, stress: [] };
  }
  const sets = [...(pair.setA || []), ...(pair.edited ? [] : pair.setB || [])];
  if (!sets.some((s) => /\.profile\s*=\s*day\b/.test(s))) return standard;
  try {
    return defaultRun(sharedGraph(pair, 'a', open), pair.edited ? board : sharedGraph(pair, 'b', open));
  } catch (e) {
    if (e instanceof ReviewError || e instanceof InputError) return standard;
    throw e;
  }
}

// Transfer only validated graphs and settings. Unknown AB metadata (including a precomputed
// summary or a sender-selected variant) is not a verdict and is not part of a review.
function sharedReview(input) {
  let doc, review, reviewIssue;
  try {
    const plan = fromLink(input);
    doc = makePlan(plan.a, plan.b, plan.run, plan.buildId);
    review = linkDocument(doc).ab.review;
  } catch (e) {
    if (!(e instanceof ReviewError || e instanceof InputError)) throw e;
    doc = diagramsOnly(input);
    reviewIssue = tr(
      'Both diagrams opened. This build cannot use the shared settings. Choose targets and loads locally.',
      'Обе схемы открыты. Настройки из ссылки не подходят этой сборке. Задайте цели и нагрузки заново.'
    );
  }
  return {
    baseDoc: doc.a,
    docB: doc.b,
    ...(review ? { review } : { reviewIssue }),
    setA: [],
    setB: [],
    summary: null,
    variant: 'a',
    edited: false,
  };
}
function sharedGraph(pair, id, open) {
  if (pair.reviewIssue) return restore(id === 'a' ? pair.baseDoc : pair.docB, id);
  if (pair.review) {
    const plan = fromLink({ ...pair.baseDoc, ab: { graphB: pair.docB, review: pair.review } });
    return plan[id];
  }
  if (pair.docB) return open(id === 'b' ? pair.docB : pair.baseDoc);
  return withSets(open(pair.baseDoc), id === 'b' ? pair.setA.concat(pair.setB) : pair.setA);
}
function choices(ctx, pin, imported) {
  const { session, cases, open, caseInfo, pair } = ctx;
  const board = cloneGraph(session.graph);
  const items = [];
  function add(id, name, description, get, run = standard) {
    items.push({ id, name, description, get, run });
  }
  const saved = (id, name, graph) =>
    add(
      id,
      name,
      tr(
        'Both diagrams start from zero, without live counters or manually injected faults.',
        'Обе схемы стартуют с нуля, без счётчиков и ручных сбоев из прогона.'
      ),
      () => ({ a: cloneGraph(graph), b: board }),
      defaultRun(graph, board)
    );
  if (pin) saved('pin', tr('Pinned A → current board', 'Закреплённая A → текущая схема'), pin);
  if (pair) {
    const sharedRun = pair.review?.run || sharedDefaultRun(pair, board, open);
    add(
      'shared',
      pair.edited ? tr('Shared A → your edits', 'A по ссылке → ваши правки') : tr('Shared A → B', 'A → B по ссылке'),
      pair.reviewIssue ||
        (pair.review
          ? tr(
              'The link carries a plan. Run it here to verify the result.',
              'В ссылке сохранён план. Запустите проверку, чтобы получить результат.'
            )
          : tr('Both diagrams will run again with these settings.', 'Обе схемы будут запущены заново с этими настройками.')),
      () => ({
        a: sharedGraph(pair, 'a', open),
        b: pair.edited ? board : sharedGraph(pair, 'b', open),
        buildId: pair.review?.buildId,
      }),
      sharedRun
    );
  }
  if (session.baseline?.graph)
    saved('baseline', tr('Saved run’s diagram → current board', 'Схема из прогона → текущая схема'), session.baseline.graph);
  const demo = (slug, edited = false) => {
    const c = cases.copy(slug);
    if (!c || (!edited && !Object.hasOwn(c.variants, 'b'))) return;
    const example = slug === DEMO.slug;
    const name = edited
      ? tr('Case A → your edits', 'Кейс A → ваши правки')
      : example
        ? tr('GPU → API · example', 'GPU → API · пример')
        : c.title;
    // Case claims describe the lesson (sometimes a failure). Review checks editable service targets.
    const run = { ...standard, ...(example ? DEMO : {}), ...c.run, slo: c.reviewSlo || 'okShare>=99' };
    add(
      example ? 'demo' : 'case',
      name,
      edited ? tr('Compare the original A with your current diagram.', 'Сравните исходный вариант A с текущей схемой.') : c.question,
      () => ({ a: open(cases.document(slug)), b: edited ? board : open(cases.document(slug, 'b')) }),
      run
    );
  };
  if (caseInfo) demo(caseInfo.slug, caseInfo.edited);
  const source = nodes(board, 'source');
  const { models: llms, grow, shrink, direct } = replicaOptions(board);
  const n = llms.length;
  if (source.length) {
    const run = defaultRun(board);
    function preset(id, name, desc, spec) {
      add(id, name, desc, () => ({ a: board, b: withSets(board, [spec]) }), run);
    }
    if (grow)
      add(
        'grow',
        direct
          ? tr('Router + second LLM', 'Роутер и вторая LLM')
          : message('LLM pool · {0} → {1} nodes', 'Ноды LLM · {0} → {1}', n, n + 1),
        direct
          ? tr('In B a router sends each call to one of two replicas.', 'В B роутер направляет каждый вызов на одну из двух реплик.')
          : tr('Is one more LLM replica worth its cost?', 'Окупится ли ещё одна реплика LLM?'),
        () => ({ a: board, b: addReplica(board) }),
        run
      );
    if (shrink)
      preset(
        'shrink',
        message('LLM pool · {0} → {1} nodes', 'Ноды LLM · {0} → {1}', n, n - 1),
        tr(
          'Can a smaller pool still meet the targets? B drops the last LLM node.',
          'Хватит ли меньшего пула? В B убираем последнюю LLM-ноду.'
        ),
        'pool:@llm=' + (n - 1)
      );
    const routers = nodes(board, 'router');
    if (routers.length) {
      const strategy = routers.every((x) => x.p.strategy === 'least') ? 'rr' : 'least';
      preset(
        'route',
        strategy === 'least' ? tr('Route by load', 'Выбор по нагрузке') : tr('Round-robin routing', 'Распределение по очереди'),
        tr('B switches all routers to ', 'Все роутеры в B переключатся в режим ') + strategy + '.',
        '@router.strategy=' + strategy
      );
    }
    if (n)
      preset(
        'kv',
        tr('Half the KV cache', 'Вдвое меньше KV-кэша'),
        tr(
          'B sets the cache of each LLM node to half the first node’s size.',
          'В B каждая LLM-нода получит половину объёма кэша первой ноды.'
        ),
        '@llm.cacheK=' + Math.round(llms[0].p.cacheK / 2)
      );
    if (!items.length)
      preset(
        'traffic',
        tr('Double the request rate', 'Удвоить входящий поток'),
        tr('Traffic differs by design. Judge B against the targets.', 'У вариантов разный трафик. Сверьте B с целями.'),
        'traffic=2'
      );
  }
  if (imported)
    add(
      'import',
      tr('Imported plan', 'План из файла'),
      tr('Recompute both graphs without replacing your board.', 'Обе схемы запускаются отдельно. Ваша схема останется на месте.'),
      () => imported,
      imported.run
    );
  if (!items.length)
    add(
      'empty',
      tr('Current board', 'Текущая схема'),
      tr('Add a client or choose the GPU → API example.', 'Добавьте клиента или выберите пример GPU → API.'),
      () => ({ a: board, b: cloneGraph(board) })
    );
  if (caseInfo?.slug !== DEMO.slug && cases.has(DEMO.slug)) demo(DEMO.slug);
  return items;
}

function entryCard(ctx, pin) {
  const { pair, caseInfo, session } = ctx;
  const { grow, direct, models } = replicaOptions(session.graph);
  const n = models.length;
  const quick =
    !pin &&
    !session.baseline &&
    !pair &&
    !caseInfo &&
    grow &&
    nodes(session.graph, 'source').length;
  const title = pin
    ? tr('Compare with pinned A', 'Сравнить с закреплённой A')
    : pair?.review
      ? tr('Run shared plan', 'Запустить план из ссылки')
      : quick
        ? direct
          ? tr('Test a router + second LLM', 'Проверить роутер и вторую LLM')
          : message('Test {0} vs {1} LLM nodes', 'Ноды LLM · сравнить {0} и {1}', n, n + 1)
        : tr('Check A/B under load', 'Проверить A/B под нагрузкой');
  const label = !pin && !pair && session.baseline?.graph
    ? tr('Compare with the saved run’s diagram', 'Сравнить со схемой из прогона')
    : title;
  return `<button type="button" class="review-entry" data-review-open aria-haspopup="dialog"><strong>${esc(label)}<span aria-hidden="true">↗</span></strong><span>${tr('Latency, success and hourly cost', 'Задержка, успех и расходы за час')}</span></button>`;
}
module.exports = { sharedReview, sharedGraph, choices, entryCard };
