'use strict';
// Entry points into a review, in context order. All inputs are snapshots. Building a choice never
// mutates the board, its history or the live run. The demonstration is the real bundled case.
const { tr, message, esc } = require('./format.js');
const { kindOf } = require('../sim.js');
const { getMetric } = require('../metrics/catalog.js');
const { cloneGraph, withSets, maxPoolSize, InputError } = require('../experiments/variants.js');
const { DEMO, ReviewError } = require('../experiments/review-plan.js');
const { fromLink, makePlan, linkDocument, diagramsOnly, restore } = require('../review/portable.js');

const standard = { loads: [1], stress: [0.5, 1.5, 2], slo: 'e2e95<=19,okShare>=99.5', seed: 7, seeds: 3, duration: 120, warmup: 30 };
const nodes = (g, k) => g.nodes.filter((n) => kindOf(n.type) === k);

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
function caseGoals(c) {
  const goals = [];
  for (const q of c.claims || []) {
    if (q.on !== 'b' || !getMetric(q.metric)?.slo) continue;
    if (Number.isFinite(q.max)) goals.push(q.metric + '<=' + q.max);
    if (Number.isFinite(q.min)) goals.push(q.metric + '>=' + q.min);
  }
  return goals.slice(0, 3).join(',') || 'okShare>=99';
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
        'A is the saved diagram. B is the board now. Live faults and counters stay out of both runs.',
        'A — сохранённая схема, B — текущая. Ручные сбои и счётчики живого прогона не учитываются.'
      ),
      () => ({ a: cloneGraph(graph), b: board })
    );
  if (pin) saved('pin', tr('Pinned A → current board', 'Закреплённая A → текущая схема'), pin);
  if (pair) {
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
      pair.review?.run || standard
    );
  }
  if (session.baseline?.graph)
    saved('baseline', tr('Saved baseline → current board', 'Сохранённая база → текущая схема'), session.baseline.graph);
  const demo = (slug, edited = false) => {
    const c = cases.copy(slug);
    if (!c || (!edited && !Object.hasOwn(c.variants, 'b'))) return;
    const example = slug === DEMO.slug;
    const name = edited
      ? tr('Case A → your edits', 'Кейс A → ваши правки')
      : example
        ? tr('GPU → API · example', 'GPU → API · пример')
        : c.title;
    const run = { ...standard, slo: caseGoals(c), ...(example ? DEMO : {}), ...c.run };
    add(
      example ? 'demo' : 'case',
      name,
      edited ? tr('Compare the original A with your current diagram.', 'Сравните исходный вариант A с текущей схемой.') : c.question,
      () => ({ a: open(cases.document(slug)), b: edited ? board : open(cases.document(slug, 'b')) }),
      run
    );
  };
  if (caseInfo) demo(caseInfo.slug, caseInfo.edited);
  const source = nodes(board, 'source'),
    llms = nodes(board, 'llm'),
    n = llms.length;
  if (source.length) {
    const run = source.some((s) => s.trace || s.p.profile === 'day')
      ? { ...standard, duration: null, warmup: null, stress: [] }
      : standard;
    function preset(id, name, desc, spec) {
      add(id, name, desc, () => ({ a: board, b: withSets(board, [spec]) }), run);
    }
    if (n && n < maxPoolSize(board, '@llm'))
      preset(
        'grow',
        message('LLM pool · {0} → {1} nodes', 'Ноды LLM · {0} → {1}', n, n + 1),
        tr('Is one more LLM replica worth its cost?', 'Окупится ли ещё одна реплика LLM?'),
        'pool:@llm=' + (n + 1)
      );
    if (n > 1)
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
        tr('Half the KV cache', 'Вдвое меньше KV-кеша'),
        tr(
          'B sets the cache of each LLM node to half the first node’s size.',
          'В B каждая LLM-нода получит половину размера кеша первой ноды.'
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
  const n = nodes(session.graph, 'llm').length;
  const quick =
    !pin &&
    !session.baseline &&
    !pair &&
    !caseInfo &&
    n &&
    n < maxPoolSize(session.graph, '@llm') &&
    nodes(session.graph, 'source').length;
  const title = pin
    ? tr('Compare with pinned A', 'Сравнить с закреплённой A')
    : pair?.review
      ? tr('Run shared plan', 'Запустить план из ссылки')
      : quick
        ? message('Test {0} vs {1} LLM nodes', 'Ноды LLM · сравнить {0} и {1}', n, n + 1)
        : tr('Check A/B under load', 'Проверить A/B под нагрузкой');
  return `<button type="button" class="review-entry" data-review-open aria-haspopup="dialog"><strong>${esc(title)}<span aria-hidden="true">↗</span></strong><span>${tr('Latency, success and hourly cost', 'Задержка, успех и расходы за час')}</span></button>`;
}
module.exports = { sharedReview, sharedGraph, choices, entryCard };
