'use strict';
// The browser and CLI share one transfer format, independently of the file or URL carrying it.
const { t } = require('../i18n.js');
const { registry } = require('../nodes/index.js');
const { inspectDocument, exportScenario, EVENTS } = require('../scenario/document.js');
const { settings, prepare, basis, invalid, checkGraph } = require('../experiments/review-plan.js');
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// Runtime trace speed is not an ordinary scenario parameter. Keep it in this format only.
// File-backed traces are never packed implicitly, even when the CLI has resolved the path.
function snapshot(g) {
  if (g.nodes.some((n) => n.traceFile || typeof n.trace === 'string'))
    invalid(
      'trace',
      t(
        'Plan export needs embedded trace rows. Local traffic files stay private.',
        'Для экспорта плана встройте строки трафика в JSON. Локальные файлы не пересылаются.'
      ),
      'trace_unavailable'
    );
  const doc = exportScenario(g);
  doc.basis = basis(g);
  if (doc.basis === 'assumed') delete doc.basisNote;
  for (const [i, n] of g.nodes.entries()) if (n.trace && n.traceRate && n.traceRate !== 1) doc.nodes[i].traceRate = n.traceRate;
  return doc;
}
// The regular editor can recover inputs by dropping a malformed event or clamping thr.
// In a decision we must catch those repairs before the scenario reader normalizes them.
function validateScenario(doc, field) {
  const bad = (en, ru) => invalid(field, t(en, ru), 'invalid_scenario');
  if (!object(doc) || !Array.isArray(doc.nodes) || (doc.edges !== undefined && !Array.isArray(doc.edges)))
    bad('Check the scenario nodes and edges.', 'Проверьте списки узлов и связей.');
  if (doc.cfg !== undefined && !object(doc.cfg)) bad('Expected an object in cfg.', 'В cfg должен быть объект.');
  const target = doc.cfg?.thr;
  if (target !== undefined && (!Number.isFinite(target) || target < 10 || target > 100))
    bad('Set cfg.thr between 10 and 100.', 'Задайте cfg.thr в диапазоне от 10 до 100.');
  if (doc.events === undefined) return;
  if (!Array.isArray(doc.events)) bad('Expected a list of events.', 'В events должен быть список событий.');
  for (const [i, e] of doc.events.entries()) {
    if (
      !object(e) ||
      !Number.isFinite(e.t) ||
      e.t < 0 ||
      typeof e.do !== 'string' ||
      !Object.hasOwn(EVENTS, e.do) ||
      e.node == null ||
      (e.sec !== undefined && (e.do !== 'spike' || !Number.isFinite(e.sec) || e.sec <= 0))
    )
      bad(
        'Check t, do, node and sec in events[' + i + ']. Only spike accepts a duration in seconds.',
        'Проверьте t, do, node и sec в events[' + i + ']. Длительность в секундах задаётся только для spike.'
      );
  }
}
function restore(doc, field) {
  if (!object(doc) || !Array.isArray(doc.nodes) || !Array.isArray(doc.edges))
    invalid(field, t('Expected two scenario documents.', 'Нужны две схемы.'));
  if (doc.nodes.some((n) => typeof n?.trace === 'string' || n?.traceFile != null))
    invalid(
      field,
      t('A portable plan cannot read a local traffic file.', 'План для повтора не может читать локальные файлы.'),
      'trace_unavailable'
    );
  validateScenario(doc, field);
  let input;
  try {
    input = inspectDocument(doc, registry);
  } catch (e) {
    invalid(field, e.message);
  }
  const { graph, diagnostics } = input;
  if (diagnostics.length) invalid(field, diagnostics[0].message || diagnostics[0].path, 'invalid_scenario');
  for (const [i, n] of graph.nodes.entries()) {
    const rate = doc.nodes[i].traceRate;
    if (rate === undefined) continue;
    if (!Array.isArray(n.trace) || !Number.isFinite(rate) || rate <= 0)
      invalid(field, t('Invalid trace speed.', 'Неверная скорость повтора трафика.'), 'invalid_trace_speed');
    n.traceRate = rate;
  }
  checkGraph(graph, field);
  return graph;
}
function makePlan(a, b, options, buildId) {
  const doc = { kind: 'drylay-review', v: 1, ...(buildId ? { buildId } : {}), a: snapshot(a), b: snapshot(b), run: settings(options) };
  // Refuse a lossy export, e.g. an override that exceeded the portable scenario bounds.
  readPlan(doc);
  return doc;
}
function readPlan(doc) {
  if (doc?.kind !== 'drylay-review' || doc.v !== 1 || !object(doc.run) || (doc.buildId != null && typeof doc.buildId !== 'string')) {
    invalid('plan', t('Expected a drylay-review v1 file.', 'Ожидается файл drylay-review v1.'));
  }
  const a = restore(doc.a, 'a'),
    b = restore(doc.b, 'b'),
    run = settings(doc.run);
  prepare(a, b, run);
  return { a, b, run, buildId: doc.buildId || null };
}

// A regular board link can open the two graphs too. Only a receiver that knows v1 can run a review.
function linkDocument(plan) {
  const { a, b, v, buildId, run } = plan;
  return { ...a, ab: { graphB: b, review: { v, buildId, run } } };
}
function fromLink(doc) {
  const { ab, ...a } = doc;
  const { v, buildId, run } = ab.review || {};
  return readPlan({ kind: 'drylay-review', v, buildId, run, a, b: ab.graphB });
}
// A recipient with a different set of limits can still inspect both validated diagrams.
// Retain playback rates, reject local paths and never recover sender-supplied results.
function diagramsOnly(doc) {
  return { a: snapshot(restore(doc, 'a')), b: snapshot(restore(doc.ab.graphB, 'b')) };
}
module.exports = { makePlan, readPlan, linkDocument, fromLink, validateScenario, diagramsOnly, restore };
