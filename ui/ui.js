'use strict';
// The editor's entry point and its one composition point. The language comes first: the node table below is localized
// when it loads. It opens the shared link or the draft, creates the live session, connects the views to it and to each
// other, and runs the frame loop.
const i18n = require('./locale.js');
const { Sim, kindOf } = require('../sim.js');
const { exportScenario, template, planOf } = require('../types.js');
const { registry } = require('../nodes/index.js');
const { inspectDocument, userInputErrors } = require('../scenario/document.js');
const { unresolvedTraceSources } = require('../scenario/trace.js');
const share = require('./share.js');
const format = require('./format.js');
const { createEditorSession } = require('./session.js');
const { withSets } = require('../experiments/variants.js');
const { getMetric } = require('../metrics/catalog.js');
const { createGraphView, caseNodeLabel } = require('./graph-view.js');
const { createInspector } = require('./inspector.js');
const { createReview } = require('./review.js');
const { sharedReview, sharedGraph } = require('./review-presets.js');
const { createResults } = require('./results.js');
const edition = require('../edition.js');
const { draftStore } = require('./storage.js');
const { createCaseCatalog } = require('./cases.js');
const { shortcutOf, shortcutRows, keysOf } = require('./shortcuts.js');
const embedding = require('./embed.js');
// The address's embedding options apply before the first render: the theme of the first frame and of the chart.
const embedOpts = embedding.embedOptions(new URL(location.href).searchParams);
const isEmbed = embedOpts.embed;
const cli = 'npx ' + document.documentElement.dataset.npm;
const THEME_KEY = 'drylay.theme';
let themePref = 'system';
function applyTheme(pref, { save = false } = {}) {
  themePref = pref === 'light' || pref === 'dark' ? pref : 'system';
  if (themePref === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = themePref;
  if (save) { try { localStorage.setItem(THEME_KEY, themePref); } catch { /* optional */ } }
}
if (embedOpts.theme) applyTheme(embedOpts.theme);
else if (!isEmbed) {
  try {
    const savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme === 'light' || savedTheme === 'dark') applyTheme(savedTheme);
  } catch { /* optional */ }
}
document.body.classList.toggle('embed', isEmbed);
// The data block build.js writes from cases/; see ui/case-pack.js.
const cases = createCaseCatalog(JSON.parse(document.querySelector('#case-data').textContent));

// Runs once: resolves the shared link or the draft, then unlocks the page and starts the frame loop.
(async () => {
const $ = (s, r = document) => r.querySelector(s);
const { tr, message, esc } = format;
// The draft of this edition and installation; see ui/storage.js.
const drafts = draftStore(edition.editionId, location.href);

const narrow = () => matchMedia('(max-width: 820px)').matches;
// A new run of a diagram: the events saved in the scenario replay themselves.
const makeSim = (g) => { const x = new Sim(g); x.plan = planOf(g); return x; };
let session = null;

// A document the user opens (JSON, link, draft): the graph, or an error with the nodes of types this build lacks. Such
// an input is refused whole: the caller keeps the open diagram and the input itself.
const unsupportedText = (errors) => errors.map((d) => message('Node "{0}" has type "{1}", which this build does not include.', 'Узел «{0}» имеет тип «{1}», которого нет в этой сборке.',
  d.nodeId != null ? d.nodeId : '—', d.type)).join(' ');
function openDocument(raw) {
  const { graph, diagnostics } = inspectDocument(raw, registry), errors = userInputErrors(diagnostics);
  if (errors.length) throw Object.assign(new Error(unsupportedText(errors)), { errors });
  return graph;
}
// The input refused at start, kept for copying apart from the diagram being edited: {what: 'link'|'tab'|'draft', text, errors}.
// keptDraft: the stored draft was refused. It stays in storage until the user changes the diagram.
let rejected = null, keptDraft = false;

// A diagram opened from a link, a share link or a bundled case, belongs to its history entry, never to the workspace:
// its edits stay in that entry and the saved draft stays as it was. openCase: {slug, variant, edited} while the diagram
// came from ?case=<slug>[&variant=b] and was not replaced since, or an undo of its replacement brought it back.
let sharedSession = false, openCase = null, sharedAB = null;
// The text of the open case's variant as the editor exports it right after opening it, kept for the comparison below.
let caseText = null;
// Whether a diagram, as exported, is the open case's variant exactly: an undo or an edit typed back is the original.
function isOriginalCase(graph) {
  const key = openCase.slug + '/' + openCase.variant;
  if (!caseText || caseText.key !== key) {
    const doc = cases.document(openCase.slug, openCase.variant);
    caseText = { key, text: doc && JSON.stringify(exportScenario(openDocument(doc))) };
  }
  return caseText.text === JSON.stringify(graph);
}
let saveT = 0;
function persistDraft() {
  clearTimeout(saveT); saveT = 0;
  const graph = exportScenario(session.graph);
  try {
    if (sharedSession) {
      // A colleague's copy belongs to this history entry, not the recipient's workspace.
      const url = new URL(location.href); url.hash = '';
      if (openCase) {
        const edited = !isOriginalCase(graph);
        if (edited !== openCase.edited) {
          openCase.edited = edited;
          // Only the card is redrawn, so a field of the run summary keeps its focus.
          const card = $('#insp .case-card');
          if (card) card.outerHTML = caseCard();
          if (edited && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('drylay:case-edited', { detail: { case: openCase.slug } }));
          }
        }
      } else if (sharedAB && !sharedAB.edited) {
        try {
          let orig;
          if (sharedAB.docB) {
            orig = JSON.stringify(exportScenario(sharedGraph(sharedAB, sharedAB.variant, openDocument)));
          } else {
            const baseG = openDocument(JSON.parse(JSON.stringify(sharedAB.baseDoc)));
            const sets = sharedAB.variant === 'b' ? sharedAB.setA.concat(sharedAB.setB) : sharedAB.setA;
            orig = JSON.stringify(exportScenario(sets.length ? withSets(baseG, sets) : baseG));
          }
          if (orig !== JSON.stringify(graph)) {
            sharedAB = { ...sharedAB, edited: true };
            const card = $('#insp .case-card');
            if (card) card.outerHTML = caseCard();
          }
        } catch { /* ignore */ }
      }
      const traceRates = {};
      for (const n of session.graph.nodes) {
        if (n.trace && typeof n.traceRate === 'number' && Number.isFinite(n.traceRate) && n.traceRate > 0) traceRates[n.id] = n.traceRate;
      }
      history.replaceState({
        ...history.state,
        drylaySharedDraft: graph,
        drylayTraceRates: Object.keys(traceRates).length ? traceRates : null,
        drylayCase: openCase,
        drylaySharedAB: sharedAB,
      }, '', url.href);
    } else {
      drafts.write(JSON.stringify({ graph }));
      keptDraft = false;
    }
  } catch {
    toast(() => tr('Could not save the draft. Export its JSON to keep your edits.', 'Не удалось сохранить черновик. Экспортируйте JSON, чтобы сохранить правки.'));
  }
}
// Every change to the diagram passes here: an edit, a new diagram, an undo or a redo. now: a committed change (a node
// or call added or removed, a card dropped, a new diagram, an undo or a redo) is saved at once, because a history
// entry written while the page unloads is lost on a reload. Typing, and the repeats of a held key, wait for a pause.
function save(now = false) {
  renderHistoryButtons(); renderRunHint();
  if (now || (sharedSession && location.hash.startsWith('#s='))) return persistDraft();
  clearTimeout(saveT);
  saveT = setTimeout(persistDraft, 300);
}
window.addEventListener('pagehide', () => { if (saveT) persistDraft(); session.cancelReplay(); });
function load() {
  try {
    const raw = JSON.parse(drafts.read() || 'null');
    if (!raw || !raw.graph) return null;
    try { return openDocument(raw.graph); } catch (e) {
      if (!e.errors && e.code !== 'document_limit') return null;
      keptDraft = true;
      if (!rejected) rejected = { what: 'draft', text: JSON.stringify(raw.graph), errors: e.errors || null, reason: e.message };
      return null;
    }
  } catch { return null; }
}

// Resolve the initial graph before any controls can talk to the simulation. The first that applies wins: a share link
// in the fragment, the edited copy this history entry keeps, a bundled case named by ?case=, the saved draft, the
// template. An unknown case or variant is reported and the draft opens.
const query = new URL(location.href).searchParams;
const defaultCase = document.querySelector('meta[name="drylay-case"]')?.content || null;
const installRoot = defaultCase ? new URL('../../', location.href).href : new URL('./', location.href).href;
const caseLink = query.has('case') ? { slug: query.get('case'), variant: query.get('variant') || 'a' }
  : defaultCase && !location.hash.startsWith('#s=') ? { slug: defaultCase, variant: query.get('variant') || 'a' } : null;
let initial = template('platform', narrow() ? 'v' : 'h');
let startMessage = '';
// A first visit: a plain visit to an installation with no saved draft yet. The page then shows how to start, at Run. A
// ?case= link, a #s= share link or the shared copy this tab keeps opens a prepared diagram, not a first visit.
const firstVisit = !isEmbed && drafts.read() == null && !caseLink && !location.hash.startsWith('#s=') && !history.state?.drylaySharedDraft;
try {
  const link = await share.read(location.hash);
  const draft = link ? link.graph : history.state?.drylaySharedDraft;
  if (!link && draft && history.state?.drylayCase && cases.has(history.state.drylayCase.slug)) openCase = { ...history.state.drylayCase };
  if (!draft && caseLink) {
    const doc = cases.document(caseLink.slug, caseLink.variant), name = format.cut(String(caseLink.slug), 60);
    if (doc) {
      initial = openDocument(doc);
      sharedSession = true;
      openCase = { slug: caseLink.slug, variant: caseLink.variant, edited: false };
      history.replaceState({ ...history.state, drylayCase: openCase }, '');
    } else {
      startMessage = cases.has(caseLink.slug)
        ? message('The case “{0}” has no variant “{1}”. Its variants: {2}.', 'У кейса «{0}» нет варианта «{1}». Есть: {2}.', name, format.cut(String(caseLink.variant), 20),
          Object.keys(cases.copy(caseLink.slug).variants).map((v) => v.toUpperCase()).join(', '))
        : message('There is no bundled case “{0}”. The Scenario menu lists the cases.', 'Встроенного кейса «{0}» нет. Список кейсов — в меню «Схема».', name);
      initial = load() || initial;
    }
  } else if (draft) {
    let g;
    try { g = openDocument(draft); } catch (e) {
      if (e.errors || e.code === 'document_limit') rejected = { what: link ? 'link' : 'tab', text: link ? link.text : JSON.stringify(draft), errors: e.errors || null, reason: e.message };
      throw e;
    }
    if (link && (g.nodes.length !== link.graph.nodes.length || g.edges.length !== link.graph.edges.length)) {
      throw new Error(tr('The link contains invalid nodes or connections.', 'В ссылке есть некорректные узлы или связи.'));
    }
    const MAX_AB_SETS = 32;
    const cleanSets = (arr) => (Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && s.length > 0 && s.length <= 256).slice(0, MAX_AB_SETS) : []);
    const cleanSide = (obj) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      const out = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === 'needAtLeast' && typeof v === 'boolean') out[k] = v;
        else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
      }
      return Object.keys(out).length ? out : null;
    };
    const cleanSummary = (s) => {
      if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
      const a = cleanSide(s.a), b = cleanSide(s.b);
      if (!a) return null;
      return {
        a, ...(b ? { b } : {}),
        duration: typeof s.duration === 'number' && Number.isFinite(s.duration) ? s.duration : 600,
        warmup: typeof s.warmup === 'number' && Number.isFinite(s.warmup) ? s.warmup : 0,
        seeds: typeof s.seeds === 'number' && Number.isFinite(s.seeds) ? Math.max(1, Math.round(s.seeds)) : 5,
      };
    };
    const savedRates = !link && history.state && history.state.drylayTraceRates;
    if (savedRates && typeof savedRates === 'object') {
      for (const n of g.nodes) {
        if (!n.trace || !Object.prototype.hasOwnProperty.call(savedRates, n.id)) continue;
        const rate = savedRates[n.id];
        if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) n.traceRate = rate;
      }
    }
    const rawAB = link && link.graph && link.graph.ab && typeof link.graph.ab === 'object' ? link.graph.ab : (!link ? history.state?.drylaySharedAB : null);
    if (link && rawAB && Object.hasOwn(rawAB, 'review')) {
      sharedAB = sharedReview(link.graph);
      g = sharedGraph(sharedAB, 'a', openDocument);
      if (sharedAB.reviewIssue) startMessage = sharedAB.reviewIssue;
    } else if (rawAB) {
      const setA = cleanSets(rawAB.setA), setB = cleanSets(rawAB.setB);
      let docB = null;
      const rawB = link ? rawAB.graphB : (rawAB.docB || rawAB.graphB);
      if (rawB && typeof rawB === 'object' && !Array.isArray(rawB)) {
        const gB = openDocument(rawB);
        if (link && (gB.nodes.length !== rawB.nodes.length || gB.edges.length !== rawB.edges.length)) {
          throw new Error(tr('The link contains invalid nodes or connections.', 'В ссылке есть некорректные узлы или связи.'));
        }
        docB = exportScenario(gB);
      }
      if (setA.length || setB.length || docB) {
        // Never trust rawAB.baseDoc from an untrusted #s= link; only restore baseDoc from this tab's history.state.
        const baseDoc = !link && rawAB.baseDoc ? rawAB.baseDoc : exportScenario(g);
        if (link && setA.length) g = withSets(g, setA);
        if (setB.length || docB) {
          sharedAB = {
            baseDoc, setA, setB, ...(docB ? { docB } : {}),
            ...(!link && rawAB.review ? { review: rawAB.review, docB: rawB } : {}),
            ...(!link && rawAB.reviewIssue ? { reviewIssue: rawAB.reviewIssue, docB: rawB } : {}),
            summary: cleanSummary(rawAB.summary),
            variant: rawAB.variant === 'b' ? 'b' : 'a',
            edited: !!rawAB.edited,
          };
        }
      }
    }
    initial = g;
    sharedSession = true;
  } else initial = load() || initial;
} catch (e) {
  sharedAB = null;
  initial = load() || initial;
  if (!e.errors && e.code !== 'document_limit') startMessage = tr('Could not open the shared scenario. ', 'Не удалось открыть схему по ссылке. ') + e.message;
}
function rejectedText() {
  if (!rejected.errors) {
    if (rejected.what === 'draft') {
      return tr('Could not open the saved draft. ', 'Не удалось открыть сохранённый черновик. ') + rejected.reason + tr('. The draft stays saved until you change the diagram. Click “Show refused JSON” to copy it.',
        '. Черновик сохранится, пока вы не измените схему. Нажмите «Показать отклонённый JSON», чтобы скопировать его.');
    }
    return tr('Could not open the shared scenario. ', 'Не удалось открыть схему по ссылке. ') + rejected.reason + tr('. Click “Show refused JSON” to copy the original.',
      '. Нажмите «Показать отклонённый JSON», чтобы скопировать исходник.');
  }
  const types = unsupportedText(rejected.errors);
  if (rejected.what === 'draft') {
    return tr('Could not open the saved draft. ', 'Не удалось открыть сохранённый черновик. ') + types + tr(' The draft stays saved until you change the diagram. Click “Show refused JSON” to copy it, or open it in a build that includes the type.',
      ' Черновик сохранится, пока вы не измените схему. Нажмите «Показать отклонённый JSON», чтобы скопировать его, или откройте его в сборке с этим типом.');
  }
  return tr('Could not open the shared scenario. ', 'Не удалось открыть схему по ссылке. ') + types + tr(' Click “Show refused JSON” to copy the original, or open it in a build that includes the type.',
    ' Нажмите «Показать отклонённый JSON», чтобы скопировать исходник, или откройте его в сборке с этим типом.');
}
// The refused input stays on offer for the life of the tab: in the start notice and in the JSON dialog, whose own text
// remains the export of the open diagram.
const showRejectedLabel = () => tr('Show refused JSON', 'Показать отклонённый JSON');
function showRejected() {
  $('#json').value = rejected.text;
  $('#json-msg').textContent = rejected.errors
    ? unsupportedText(rejected.errors) + tr(' This is the JSON as received. Copy it, or open it in a build that includes the type.', ' Это исходный JSON. Скопируйте его или откройте в сборке с этим типом.')
    : rejected.reason + tr('. This is the JSON as received. Copy it to trim or edit offline.', '. Это исходный JSON. Скопируйте его, чтобы сократить или поправить локально.');
  if (!$('#dlg-json').open) $('#dlg-json').showModal();
}

/* ---------- composition ---------- */
const CASE_BASE_KEY = 'drylay.caseBase';
function saveCaseBase() {
  try {
    if (openCase && session.baseline) {
      const base = {
        slug: openCase.slug, variant: openCase.variant,
        s: session.baseline.s, script: session.baseline.script, basis: session.baseline.basis,
      };
      const withGraph = session.baseline.graph ? { ...base, graph: exportScenario(session.baseline.graph) } : base;
      try { sessionStorage.setItem(CASE_BASE_KEY, JSON.stringify(withGraph)); }
      catch { sessionStorage.setItem(CASE_BASE_KEY, JSON.stringify(base)); }
    } else {
      sessionStorage.removeItem(CASE_BASE_KEY);
    }
  } catch { /* Storage is optional. */ }
}
function clearCaseBase() {
  try { sessionStorage.removeItem(CASE_BASE_KEY); } catch { /* Storage is optional. */ }
}
function loadCaseBase(slug) {
  try {
    const raw = JSON.parse(sessionStorage.getItem(CASE_BASE_KEY) || 'null');
    if (raw && raw.slug === slug && raw.s) return raw;
    if (raw) sessionStorage.removeItem(CASE_BASE_KEY);
  } catch { /* Storage is optional. */ }
  return null;
}
function restoreCaseBase(slug, variant) {
  const savedBase = loadCaseBase(slug);
  if (!savedBase) return;
  if (savedBase.graph) {
    try { savedBase.graph = openDocument(savedBase.graph); } catch { savedBase.graph = null; }
  }
  session.restoreBaseline(savedBase, savedBase.variant !== variant);
}
session = createEditorSession(initial, makeSim, { notify: (kind) => results.replayChanged(kind) });
if (openCase) restoreCaseBase(openCase.slug, openCase.variant);
else clearCaseBase();
let sel = null;                 // {kind:'node'|'edge', id} или {kind:'stand'}
let speed = embedOpts.speed;
const selected = () => sel;
// Dropping the selection closes the node drawer like select(null): the view a narrow drawer moved comes back. A deleted
// node and an undo or redo that removes the selected node both leave this way.
const forget = () => { sel = null; diagram.restoreView(); };
const diagram = createGraphView({
  session, selected, forget, select, narrow, save: () => save(true), toast, undoUntil, isCase: () => !!openCase,
  renderInspector: () => inspector.render(), renderLive,
});
const reviews = createReview({
  session, cases, installRoot, toast, cli, open: openDocument, embed: isEmbed,
  get caseInfo() { return openCase && { ...openCase, edited: !isOriginalCase(exportScenario(session.graph)) }; },
  get pair() { return sharedAB; },
  beforeOpen() { menu.open = false; casesMenu.open = false; if (saveT) persistDraft(); },
  refresh() { if ($('#insp .review-entry')) inspector.render(); },
});
const results = createResults({
  reviewCard: reviews.card, embed: isEmbed,
  session, setRunning, blocked: traceFilesBlock, renderLive, save, caseCard, toast,
  displayName: (name) => caseNodeLabel(name, !!openCase),
  caseSlug: () => (openCase ? openCase.slug : null),
  caseRun: () => (openCase && cases.has(openCase.slug) ? { variant: openCase.variant, ...cases.copy(openCase.slug).run } : null),
  basisNote: () => (openCase ? cases.basisNote(openCase.slug, session.graph.basisNote) : session.graph.basisNote),
  renderChaos: () => inspector.renderChaos(), onBaselineChange: saveCaseBase,
  onShareAB: () => openShareDialog({ preferAB: true }),
});
const inspector = createInspector({
  session, diagram, selected, select, forget, save, toast, narrow, renderLive,
  renderStand: () => results.renderStand(),
});

// On a small screen the node drawer moves the diagram to keep the node in view; leaving the node puts the view back.
function select(s) {
  session.sealEdit(); sel = s; diagram.markSel(); inspector.render(); renderLive(true);
  if (s && s.kind === 'node') { if (narrow()) requestAnimationFrame(() => diagram.reveal(s.id)); }
  else if (s && s.kind === 'stand' && narrow()) diagram.fitAboveDrawer();
  else diagram.restoreView();
}
// Import or a template: a new paused run of the new diagram, one undo step, returned. The step keeps the case it
// replaced, so an undo opens that case again; a new diagram is never a case, whatever it holds.
function setGraph(g, keepSel) {
  if (!g.cfg) g.cfg = { thr: 75 };
  const left = openCase && { slug: openCase.slug, variant: openCase.variant };
  openCase = null;
  sharedAB = null;
  clearCaseBase();
  const step = session.replaceGraph(g, { before: left, after: null });
  if (!keepSel) sel = null;
  diagram.forgetLink();
  renderCaseMenu(); diagram.renderNodes(); diagram.renderEdges(); inspector.render(); renderLive(true); save(true);
  return step;
}

/* ---------- undo and redo ---------- */
// The diagram after an undo or redo: an input edit was restored in place and the run goes on; a replacement made a new
// paused run, so the view fits it and the Run button follows. held: a repeat of a held key, saved after the last one.
function showHistory(result, held = false) {
  if (!result) return;
  if (result.replaced) {
    const prevSlug = openCase ? openCase.slug : null;
    openCase = result.origin ? { ...result.origin, edited: false } : null;
    if (openCase) {
      openCase.edited = !isOriginalCase(exportScenario(session.graph));
      try {
        const synced = new URL(caseHref(openCase.slug, openCase.variant), location.href).href;
        history.replaceState({ ...history.state, drylayCase: { ...openCase } }, '', synced);
      } catch { /* opaque-origin iframe */ }
    }
    if (openCase && openCase.slug === prevSlug) restoreCaseBase(openCase.slug, openCase.variant);
    else clearCaseBase();
    renderCaseMenu();
  }
  diagram.setLink(null); diagram.forgetLink();
  diagram.renderNodes(); diagram.renderEdges(); inspector.render();
  if (result.replaced) { renderRunButton(); diagram.fit(); if (sel && sel.kind === 'stand' && narrow()) diagram.fitAboveDrawer(); }
  renderLive(true); save(!held);
}
function undo(held) { showHistory(session.undo(), held); }
function redo(held) { showHistory(session.redo(), held); }
// Undoes a step that a toast offers to take back, with the steps made after it.
function undoUntil(step) { showHistory(session.undoUntil(step)); }
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
function renderHistoryButtons() {
  for (const [id, can, label, action] of [['#undo', session.canUndo, tr('Undo', 'Отменить'), 'undo'], ['#redo', session.canRedo, tr('Redo', 'Повторить'), 'redo']]) {
    const b = $(id);
    b.disabled = !can;
    b.title = `${label} (${keysOf(action, MAC)})`;
    $('#menu-' + action).disabled = !can;
  }
}
$('#undo').addEventListener('click', () => undo());
$('#redo').addEventListener('click', () => redo());
function openKeys() {
  $('#keys-list').innerHTML = shortcutRows(MAC).map((r) => `<tr><td>${esc(r.keys)}</td><td>${esc(r.text)}</td></tr>`).join('');
  if (!$('#dlg-keys').open) $('#dlg-keys').showModal();
}

/* ---------- the first-visit hint ---------- */
// Shown on a first visit while the diagram can run and has not run yet; the first run or its close button ends it.
let runHint = firstVisit;
function renderRunHint() {
  const runnable = session.graph.nodes.some((n) => kindOf(n.type) === 'source') && !unresolvedTraceSources(session.graph).length;
  const idle = runnable && !session.running && session.sim.t === 0;
  const show = runHint && idle;
  $('#run-hint').hidden = !show;
  $('#run').classList.toggle('nudge', idle);
  if (show) format.setText($('#run-hint span'), tr('Press Run to see live traffic. Select a node to change its settings or take it down.',
    'Нажмите «Пуск» и проследите за запросами. Выберите узел, чтобы настроить или отключить его.'));
}
$('#run-hint button').addEventListener('click', () => { runHint = false; renderRunHint(); });
function renderLive(force) {
  const started = session.sim.t > 0;
  $('#stage').classList.toggle('paused', !session.running); document.body.classList.toggle('started', started);
  diagram.renderLive(force, started);
  results.renderLive(force, started);
  inspector.renderLive(started);
}
// A source whose requests are only a file path has nothing to replay in the browser: refuse a start before the engine
// takes a step, and name the file.
function traceFilesBlock() {
  const missing = unresolvedTraceSources(session.graph);
  if (!missing.length) return false;
  toast(() => tr('The run did not start. ', 'Прогон не запущен. ') + missing.map((s) => {
    const n = session.graph.nodes.find((x) => x.id === s.nodeId);
    return message('"{0}" replays {1}, a trace file the browser cannot read.', '«{0}» воспроизводит {1} — файл трафика, который браузер не может прочитать.', n ? n.name : s.nodeId, s.path);
  }).join(' ') + tr(' Run this scenario with the CLI, or embed the requests in the JSON as a trace array.', ' Запустите сценарий в CLI или вставьте запросы в JSON массивом trace.'));
  return true;
}
function noticeTraceFiles() {
  if (session.graph.nodes.some((n) => typeof n.trace === 'string')) {
    toast(() => tr('This scenario uses local trace files. Run it with the CLI to replay them.', 'В схеме есть локальные файлы трафика. Для их воспроизведения запустите сценарий в CLI.'));
  }
}

/* ---------- bundled cases ---------- */
// The address of a case as a link from this page: ?case=<slug>, with &variant=b for B and, when the address names a
// language, the page's language now: a switch can change it after the page opened. Relative, so it opens in the same
// installation from disk and over HTTP.
// An embedded page keeps embed=1 and its theme now, set by the address or later by the host page.
function caseHref(slug, variant = 'a') {
  const sp = new URL(location.href).searchParams;
  const carryTheme = isEmbed || sp.has('theme');
  const q = embedding.caseQuery({
    slug, variant, lang: sp.has('lang') ? i18n.lang : null,
    embed: isEmbed, theme: carryTheme ? document.documentElement.dataset.theme : null,
  });
  return defaultCase ? new URL('?' + q, installRoot).href : '?' + q;
}
// The link of an embedded page to the full editor, on the site address the shell gives it.
const embedLink = $('#embed-link'), embedBase = embedLink.getAttribute('href');
function renderEmbedLink() {
  embedLink.href = embedding.editorHref(embedBase, openCase
    ? { slug: openCase.slug, variant: openCase.variant, lang: i18n.lang }
    : { lang: i18n.lang, hash: location.hash });
}
function renderCaseMenu() {
  renderEmbedLink();
  const html = cases.list().map((c) => `<a href="${esc(caseHref(c.slug))}" data-case="${esc(c.slug)}" title="${esc(c.question)}"${openCase && openCase.slug === c.slug ? ' aria-current="page"' : ''}>${esc(c.title)}</a>`).join('');
  $('#case-menu').innerHTML = html;
  $('#cases-pop').innerHTML = html;
  const gal = $('#cases-gallery'), sep = $('#cases-gallery-sep');
  if (gal && sep) {
    const href = defaultCase ? new URL('cases/', installRoot).href : (edition.offlineShareBase ? new URL('cases/', edition.offlineShareBase).href : null);
    gal.hidden = sep.hidden = !href;
    if (href) {
      gal.href = i18n.lang === 'ru' ? href + '?lang=ru' : href;
      if (defaultCase) { gal.removeAttribute('target'); gal.removeAttribute('rel'); }
      else { gal.target = '_blank'; gal.rel = 'noopener noreferrer'; }
    }
  }
}
const AB_META = {
  ttft95: { en: 'TTFT p95', ru: 'TTFT p95', f: (v) => format.secs(v) + tr(' s', ' с') },
  ttft50: { en: 'TTFT p50', ru: 'TTFT p50', f: (v) => format.secs(v) + tr(' s', ' с') },
  e2e95: { en: 'End-to-end p95', ru: 'Полное время p95', f: (v) => format.secs(v) + tr(' s', ' с') },
  tpot95: { en: 'TPOT p95', ru: 'TPOT p95', f: (v) => format.fixed(v, 1) + tr(' ms', ' мс') },
  tpot50: { en: 'TPOT p50', ru: 'TPOT p50', f: (v) => format.fixed(v, 1) + tr(' ms', ' мс') },
  hit: { en: 'Prompt from cache', ru: 'Промпт из кэша', f: (v) => format.pct(v) },
  perHour: { en: '$ per hour', ru: '$ в час', f: (v) => format.usd(v) },
  perReq: { en: '$ per request', ru: '$ за запрос', f: (v) => format.usd(v) },
  peak: { en: 'Peak pool load', ru: 'Пик загрузки', f: (v) => format.pct(v) },
  util: { en: 'Pool utilization', ru: 'Загрузка пула', f: (v) => format.pct(v) },
  okShare: { en: 'Successful', ru: 'Успешных', f: (v) => format.pct(v) },
  need: { en: 'Nodes needed', ru: 'Нужно нод', f: (v, side) => (side && side.needAtLeast ? '≥ ' : '') + format.fixed(v, v % 1 ? 1 : 0) },
  tokPerSec: { en: 'Output tok/s', ru: 'Выход ток/с', f: (v) => format.num(v) },
  arr: { en: 'Requests', ru: 'Запросов', f: (v) => format.num(v) },
};
function abDelta(va, vb) {
  if (va == null || vb == null || !isFinite(va) || !isFinite(vb)) return '—';
  if (va === 0) return vb === 0 ? '0%' : '—';
  const d = (vb - va) / va * 100;
  if (Math.abs(d) < 0.5) return '0%';
  return (d > 0 ? '+' : '−') + format.num(Math.abs(d)) + '%';
}
function renderABTable(a, b, { claimMetrics = [], labelA = 'A', labelB = 'B' } = {}) {
  if (!a) return '';
  const defaults = ['ttft95', 'hit', 'perHour', 'peak', 'okShare', 'need'];
  const keys = [];
  for (const k of [...claimMetrics, ...defaults]) {
    if (AB_META[k] && a[k] != null && !keys.includes(k)) keys.push(k);
    if (keys.length >= 6) break;
  }
  if (!keys.length) return '';
  const rows = keys.map((k) => {
    const m = AB_META[k], va = a[k], vb = b ? b[k] : null;
    if (!b) return `<tr><th>${esc(tr(m.en, m.ru))}</th><td>${esc(m.f(va, a))}</td></tr>`;
    let cls = '';
    const better = getMetric(k)?.better;
    if (better && va != null && vb != null && isFinite(va) && isFinite(vb) && va !== 0) {
      const x = (vb - va) / Math.abs(va);
      if (Math.abs(x) >= 0.005) cls = (x < 0) === (better === 'low') ? 'good' : 'bad';
    }
    return `<tr><th>${esc(tr(m.en, m.ru))}</th><td>${esc(m.f(va, a))}</td><td>${esc(vb == null ? '—' : m.f(vb, b))}</td><td${cls ? ` class="${cls}"` : ''}>${esc(abDelta(va, vb))}</td></tr>`;
  }).join('');
  const head = b
    ? `<tr><th></th><th>${esc(labelA)}</th><th>${esc(labelB)}</th><th>Δ</th></tr>`
    : `<tr><th></th><th>${esc(labelA)}</th></tr>`;
  return `<table class="ab case-ab"><thead>${head}</thead><tbody>${rows}</tbody></table>`;
}
// The open case (or shared A/B link) at the top of the run summary.
function caseCard() {
  if (!openCase && sharedAB && (sharedAB.setB.length || sharedAB.docB)) {
    const labelA = tr('A: baseline', 'A: база');
    const labelB = sharedAB.setB.length ? ('B: ' + format.cut(sharedAB.setB.join(', '), 34)) : tr('B: variant', 'B: вариант');
    const aBtn = sharedAB.variant === 'a' && !sharedAB.edited
      ? `<span aria-current="true">${esc(labelA)}</span>`
      : `<button type="button" data-shared-ab="a">${esc(labelA)}</button>`;
    const bBtn = sharedAB.variant === 'b' && !sharedAB.edited
      ? `<span aria-current="true">${esc(labelB)}</span>`
      : `<button type="button" data-shared-ab="b">${esc(labelB)}</button>`;
    const sm = sharedAB.summary;
    const table = sm ? renderABTable(sm.a, sm.b || null, { labelA: 'A', labelB: 'B' }) : '';
    const span = sm ? (sm.warmup ? message('{0} s after a {1} s warmup', '{0} с после прогрева {1} с', format.num(sm.duration), format.num(sm.warmup)) : message('{0} s', '{0} с', format.num(sm.duration))) : '';
    const runs = sm ? (sm.seeds === 1 ? tr('1 seed', 'сидов: 1') : message('{0} seeds', 'сидов: {0}', sm.seeds)) : '';
    return `<section class="case-card"><h3>${tr('Shared comparison: A vs B', 'Сравнение по ссылке: A и B')}</h3>
      <p class="variants">${aBtn}${bBtn}</p>
      ${sharedAB.reviewIssue ? '<p class="note">' + esc(sharedAB.reviewIssue) + '</p>' : ''}
      ${sharedAB.edited ? `<p class="note">${tr('You changed this diagram. The buttons reopen the shared variants.', 'Вы изменили схему. Кнопки вернут исходные варианты из ссылки.')}</p>` : ''}
      ${table}
      ${sm ? `<p class="note">${message('Summary from sender’s link ({0}, {1}). Press Run to verify live.', 'Числа из ссылки отправителя ({0}, {1}). Нажмите «Пуск», чтобы проверить вживую.', span, runs)}</p>` : ''}</section>`;
  }
  if (!openCase) return '';
  const c = cases.copy(openCase.slug), { duration, warmup, seeds } = c.run;
  const variants = Object.entries(c.variants).map(([id, label]) => {
    const text = esc(id.toUpperCase() + ': ' + label);
    return id === openCase.variant && !openCase.edited
      ? `<span aria-current="true">${text}</span>`
      : `<a href="${esc(caseHref(openCase.slug, id))}" data-case-variant="${esc(id)}">${text}</a>`;
  }).join('');
  const span = warmup ? message('{0} s after a {1} s warmup', '{0} с после прогрева {1} с', format.num(duration), format.num(warmup)) : message('{0} s', '{0} с', format.num(duration));
  const runs = seeds === 1 ? tr('1 seed', 'сидов: 1') : message('{0} seeds', 'сидов: {0}', seeds);
  const cmd = `${cli}${i18n.lang === 'ru' ? ' --lang ru' : ''} case run ${openCase.slug}`;
  const table = c.golden ? renderABTable(c.golden.a, c.golden.b || null, { claimMetrics: (c.claims || []).map((q) => q.metric), labelA: 'A', labelB: 'B' }) : '';
  return `<section class="case-card"><h3>${esc(message('Case: {0}', 'Кейс: {0}', c.title))}</h3><p class="q">${esc(c.question)}</p>
    <p class="variants">${variants}</p>
    ${openCase.edited ? `<p class="note">${tr('You changed this case. The variant links open the original.', 'Вы изменили кейс. Ссылки на варианты открывают исходный.')}</p>` : ''}
    <details class="case-reference" open><summary>${message('CLI reference ({0}, {1})', 'Эталон CLI ({0}, {1})', span, runs)}</summary>
    ${table}
    ${c.answer ? `<p class="note case-ans">${esc(c.answer)}</p>` : ''}
    <div class="cli-cmd"><code>${esc(cmd)}</code><button type="button" class="btn copy-cmd" data-copy-cmd="${esc(cmd)}">${tr('Copy', 'Скопировать')}</button></div></details></section>`;
}

/* ---------- управление ---------- */
function renderRunButton() {
  const button = $('#run');
  button.textContent = session.running ? tr('Pause', 'Пауза') : tr('Run', 'Пуск');
  button.setAttribute('aria-pressed', String(session.running));
}
function setRunning(v) {
  if (v && traceFilesBlock()) return;
  if (v) runHint = false;
  const { busy, target, stopped } = session.fast, hadJob = busy || target !== 0 || stopped;
  session.setRunning(v);
  // A busy job ends and the run it would have replaced is shown again.
  if (hadJob) { results.renderFastProgress(); inspector.renderChaos(); }
  renderRunButton();
  renderRunHint();
  if (v && !session.graph.nodes.some((n) => kindOf(n.type) === 'source')) toast(tr('Add a Client node to generate traffic.', 'На схеме нет клиента, поэтому запросов не будет. Добавьте узел «Клиент».'));
  renderLive(true);
}
function switchCaseVariant(nextVariant, { pushHistory = true, recordHistory = true, clearHistory = false, draft = null, edited = false } = {}) {
  if (!openCase) return false;
  let nextDoc;
  if (draft) {
    nextDoc = openDocument(draft);
  } else {
    const doc = cases.document(openCase.slug, nextVariant);
    if (!doc) return false;
    nextDoc = openDocument(doc);
  }
  if (!nextDoc.cfg) nextDoc.cfg = { thr: 75 };
  if (pushHistory && saveT) persistDraft();
  const wasRunning = session.running;
  const prevFast = !wasRunning && session.fast.target > 0 && session.fast.target <= 600 ? session.fast.target : 0;
  const keepStand = sel && sel.kind === 'stand';
  const left = { slug: openCase.slug, variant: openCase.variant };
  openCase = { slug: openCase.slug, variant: nextVariant, edited: !!edited };
  caseText = null;
  setRunning(false);
  session.replaceGraph(nextDoc, { before: left, after: { slug: openCase.slug, variant: nextVariant } }, { recordHistory, clearHistory });
  restoreCaseBase(openCase.slug, openCase.variant);
  sel = keepStand ? { kind: 'stand' } : null;
  diagram.setLink(null); diagram.forgetLink();
  renderCaseMenu();
  diagram.renderNodes(); diagram.renderEdges(); diagram.markSel(); inspector.render(); diagram.fit();
  if (keepStand && narrow()) diagram.fitAboveDrawer();
  if (pushHistory) {
    const nextUrl = new URL(caseHref(openCase.slug, nextVariant), location.href).href;
    try { history.pushState({ drylayCase: { ...openCase } }, '', nextUrl); } catch { /* opaque-origin iframe: keep in-place switch */ }
  }
  renderHistoryButtons(); renderRunButton(); renderRunHint(); renderLive(true);
  if (wasRunning) setRunning(true);
  else if (prevFast > 0 && !draft && !traceFilesBlock()) session.startReplay(prevFast);
  return true;
}
$('#insp').addEventListener('click', (ev) => {
  const varLink = ev.target.closest('a[data-case-variant]');
  if (varLink && openCase && ev.button === 0 && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey) {
    ev.preventDefault();
    if (!switchCaseVariant(varLink.dataset.caseVariant, { pushHistory: true })) location.href = varLink.href;
    return;
  }
  const abBtn = ev.target.closest('[data-shared-ab]');
  if (abBtn && sharedAB) {
    try {
      const next = abBtn.dataset.sharedAb === 'b' ? 'b' : 'a';
      const nextG = sharedGraph(sharedAB, next, openDocument);
      sharedAB = { ...sharedAB, variant: next, edited: false };
      setRunning(false);
      session.replaceGraph(nextG, { before: null, after: null });
      diagram.forgetLink(); diagram.renderNodes(); diagram.renderEdges(); diagram.fit(); inspector.render();
      renderLive(true); save(true);
    } catch {
      toast(tr('Could not apply the shared variant override.', 'Не удалось применить правку варианта из ссылки.'));
    }
    return;
  }
});
$('#run').addEventListener('click', () => setRunning(!session.running));
$('#reset').addEventListener('click', () => { setRunning(false); session.restart(); renderRunHint(); inspector.renderChaos(); renderLive(true); });
document.querySelectorAll('.seg button').forEach((x) => x.setAttribute('aria-pressed', String(+x.dataset.sp === speed)));
document.querySelector('.seg').addEventListener('click', (ev) => {
  const b = ev.target.closest('button'); if (!b) return; speed = +b.dataset.sp;
  document.querySelectorAll('.seg button').forEach((x) => x.setAttribute('aria-pressed', x === b ? 'true' : 'false'));
});
inspector.renderPalette();

const menu = $('#menu'), casesMenu = $('#cases-menu');
menu.addEventListener('toggle', () => { if (menu.open) casesMenu.open = false; });
casesMenu.addEventListener('toggle', () => { if (casesMenu.open) menu.open = false; });
menu.addEventListener('click', (ev) => {
  const b = ev.target.closest('.pop button'); if (!b) return; menu.open = false;
  if (b.dataset.tpl != null) {
    const prev = session.graph; setRunning(false);
    const step = setGraph(b.dataset.tpl ? template(b.dataset.tpl, narrow() ? 'v' : 'h') : { dir: narrow() ? 'v' : 'h', basis: 'assumed', cfg: { thr: 75 }, nodes: [], edges: [] }); diagram.fit();
    // The replaced diagram stays one step back: the toast and Ctrl+Z both bring it back.
    if (prev.nodes.length) toast(() => tr('Diagram replaced', 'Схема заменена'), () => tr('Undo', 'Вернуть прежнюю'), () => undoUntil(step));
  } else if (b.id === 'menu-undo') undo();
  else if (b.id === 'menu-redo') redo();
  else if (b.id === 'menu-fit') { diagram.fit(); if (sel && sel.kind === 'stand' && narrow()) diagram.fitAboveDrawer(); }
  else if (b.id === 'menu-theme') {
    const order = ['system', 'light', 'dark'];
    applyTheme(order[(order.indexOf(themePref) + 1) % order.length], { save: true });
    if (!isEmbed) {
      const u = new URL(location.href);
      if (u.searchParams.has('theme')) {
        u.searchParams.delete('theme');
        try { history.replaceState(history.state, '', u.href); } catch { /* ignore */ }
      }
    }
    labelThemeButton();
    results.drawChart();
    renderCaseMenu();
    const card = $('#insp .case-card');
    if (card) card.outerHTML = caseCard();
  }
  else if (b.dataset.dlg === 'json') openJSON();
  else if (b.dataset.dlg === 'model') $('#dlg-model').showModal();
  else if (b.dataset.dlg === 'keys') openKeys();
  else if (b.dataset.stand != null) select({ kind: 'stand' });
});
document.addEventListener('pointerdown', (ev) => {
  if (menu.open && !menu.contains(ev.target)) menu.open = false;
  if (casesMenu.open && !casesMenu.contains(ev.target)) casesMenu.open = false;
});
const exportJSON = () => JSON.stringify(exportScenario(session.graph), null, 1);
function openJSON() { $('#json').value = exportJSON(); $('#json-msg').textContent = ''; $('#json-rejected').hidden = !rejected; $('#dlg-json').showModal(); }
$('#json-copy').addEventListener('click', async () => {
  const ta = $('#json'); ta.select();
  try { await navigator.clipboard.writeText(ta.value); $('#json-copy').textContent = tr('Copied', 'Скопировано'); }
  catch (e) {
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (e2) { /* reported below */ }
    if (copied) $('#json-copy').textContent = tr('Copied', 'Скопировано');
    else $('#json-msg').textContent = tr('Copy failed. The text is selected so you can copy it manually.', 'Не получилось скопировать. Текст выделен: скопируйте его вручную.');
  }
  setTimeout(() => { $('#json-copy').textContent = tr('Copy', 'Скопировать'); }, 1600);
});
const MAX_MANUAL_JSON_CHARS = 16 * 1024 * 1024;
$('#json-load').addEventListener('click', () => {
  try {
    const rawText = $('#json').value;
    if (rawText.length > MAX_MANUAL_JSON_CHARS) throw new Error(tr('The JSON is too large to load in the editor.', 'JSON слишком большой для загрузки в редакторе.'));
    const g = openDocument(JSON.parse(rawText)); if (!g.nodes.length) throw new Error(tr('The JSON contains no recognized nodes', 'В JSON нет ни одного узла известного типа')); setRunning(false); setGraph(g); diagram.fit(); $('#dlg-json').close(); noticeTraceFiles();
  }
  catch (e) {
    $('#json-msg').textContent = tr('Could not load the diagram. ', 'Не удалось загрузить: ') + (e instanceof SyntaxError ? tr('Invalid JSON. Check the brackets and commas.', 'это не JSON. Проверьте скобки и запятые.')
      : e.errors ? unsupportedText(e.errors) + tr(' The diagram on the canvas is unchanged. Open this JSON in a build that includes the type.', ' Схема на холсте не изменилась. Откройте этот JSON в сборке с этим типом.') : e.message);
  }
});
$('#json-rejected').addEventListener('click', showRejected);
async function copyCommand(btn) {
  const text = btn.dataset.copyCmd;
  if (!text) return;
  let copied = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
    document.body.append(ta); ta.select();
    try { copied = document.execCommand('copy'); } catch { copied = false; } finally { ta.remove(); }
  }
  btn.textContent = copied ? tr('Copied', 'Скопировано') : tr('Copy failed', 'Не удалось скопировать');
  clearTimeout(btn._copyT);
  btn._copyT = setTimeout(() => { btn.textContent = tr('Copy', 'Скопировать'); }, 1600);
}
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-copy-cmd]');
  if (b) copyCommand(b);
});
// About: in the header on a wide screen, on the canvas on a narrow one. Escape or Close returns focus to the opener.
let aboutOpener = null;
document.querySelectorAll('[data-about]').forEach((b) => b.addEventListener('click', () => { menu.open = false; casesMenu.open = false; aboutOpener = b; $('#dlg-about').showModal(); }));
$('#dlg-about').addEventListener('close', () => { if (aboutOpener && aboutOpener.offsetParent) aboutOpener.focus(); aboutOpener = null; });
document.querySelectorAll('dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

let toastT = 0, refreshToast = null;
function toast(text, action, fn) {
  const box = $('#toast');
  const resolve = (value) => typeof value === 'function' ? value() : value;
  function hide() {
    box.classList.remove('show');
    refreshToast = null;
  }
  function render() {
    box.innerHTML = '<span>' + esc(resolve(text)) + '</span>' + (action ? '<button>' + esc(resolve(action)) + '</button>' : '');
    if (action) box.querySelector('button').addEventListener('click', () => { hide(); fn(); });
  }
  render();
  refreshToast = typeof text === 'function' ? render : hide;
  box.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(hide, action ? 9000 : 4500);
}
function labelThemeButton() {
  const b = $('#menu-theme');
  if (!b) return;
  b.textContent = themePref === 'dark' ? tr('Theme: Dark', 'Тема: тёмная')
    : themePref === 'light' ? tr('Theme: Light', 'Тема: светлая')
      : tr('Theme: Auto', 'Тема: авто');
}
labelThemeButton();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (!isEmbed && themePref === 'system') results.drawChart();
});
const errBox = document.querySelector('.kpi.errs');
if (errBox) {
  const showErrs = () => { if (errBox.dataset.fullErrs) toast(errBox.dataset.fullErrs); };
  errBox.addEventListener('click', showErrs);
  errBox.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); showErrs(); } });
}
$('#insp').addEventListener('change', () => { if (saveT) persistDraft(); });
$('#insp').addEventListener('focusout', () => { if (saveT) persistDraft(); });

function refreshUILocale() {
  format.refresh();
  labelThemeButton();
  renderCaseMenu();
  inspector.renderPalette();
  renderRunButton();
  renderHistoryButtons();
  renderRunHint();
  if ($('#dlg-keys').open) openKeys();
  diagram.renderNodes();
  diagram.renderEdges();
  inspector.render();
  renderLive(true);
  const from = diagram.linking;
  diagram.setLink(from && session.graph.nodes.some((n) => n.id === from) ? from : null);
  if (refreshToast) refreshToast();
}

// The editor's keys act outside text fields and dialogs; a field keeps its own editing keys, Ctrl+Z included.
document.addEventListener('keydown', (ev) => {
  const tag = (ev.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target.isContentEditable || document.querySelector('dialog[open]')) return;
  const action = shortcutOf(ev);
  if (action === 'escape') { if (menu.open || casesMenu.open) { menu.open = false; casesMenu.open = false; } else if (diagram.linking) diagram.setLink(null); else if (sel) select(null); }
  else if (action === 'delete' && sel) { ev.preventDefault(); diagram.removeSel(); }
  else if (action === 'run' && !ev.defaultPrevented) {
    // Tab selects an SVG node. Space still controls the simulation there, but belongs to other controls.
    if (ev.target.matches('button, summary, a, [role="button"]:not(#nodes .node)')) return;
    ev.preventDefault();
    if (!ev.repeat) setRunning(!session.running);
  }
  else if (action === 'duplicate' && sel) { ev.preventDefault(); diagram.duplicate(); }
  else if (action === 'undo' || action === 'redo') { ev.preventDefault(); session.sealEdit(); (action === 'undo' ? undo : redo)(ev.repeat); }
  else if (action === 'help') { ev.preventDefault(); openKeys(); }
});

const languageButton = $('#language');
const nextLanguage = () => i18n.lang === 'en' ? 'ru' : 'en';
function labelLanguageButton() {
  // The spoken action uses the current locale. Keep the visible destination code in the name.
  languageButton.textContent = nextLanguage().toUpperCase();
  languageButton.setAttribute('aria-label', languageButton.textContent + ' · ' + languageButton.title);
}
labelLanguageButton();
// The built-in templates, whose names follow the language while the diagram is the template exactly as the editor wrote it.
const TEMPLATES = ['platform', 'gateway', 'rag', 'agent', 'day'];
languageButton.addEventListener('click', () => {
  const lang = nextLanguage();
  // Each built-in template in both directions, in the language before the switch. A diagram renamed below is one of
  // them exactly, the open one or one the undo history keeps; a changed name, value or position keeps every name. A
  // diagram from a link keeps its names too.
  const written = !sharedSession && !location.hash && TEMPLATES.flatMap((name) => ['h', 'v'].map((dir) => ({ name, dir, text: JSON.stringify(exportScenario(template(name, dir))) })));
  i18n.set(lang);
  let renamedOpen = false;
  if (written) {
    session.relabel((g) => {
      const text = JSON.stringify(exportScenario(g)), found = written.find((t) => t.text === text);
      if (!found) return;
      const localized = template(found.name, found.dir);
      for (const n of g.nodes) n.name = localized.nodes.find((other) => other.id === n.id).name;
      if (g === session.graph) renamedOpen = true;
    });
  }
  if (renamedOpen && !keptDraft) save();
  try { localStorage.setItem('drylay.lang', lang); } catch { /* Storage is optional. */ }
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) {
    if (url.protocol === 'file:') history.replaceState({ ...history.state, drylayLang: lang }, '');
    else {
      url.searchParams.set('lang', lang);
      history.replaceState(history.state, '', url.href);
    }
  }
  labelLanguageButton();
  refreshUILocale();
});

$('#my-diagram').hidden = !sharedSession;
$('#my-diagram').addEventListener('click', () => {
  if (saveT) persistDraft();
  const current = new URL(location.href);
  const url = defaultCase ? new URL(current.protocol === 'file:' ? 'index.html' : './', installRoot) : new URL(current.href);
  url.hash = '';
  url.searchParams.delete('case'); url.searchParams.delete('variant');
  // From disk a language switch leaves the address as it was; the draft opens in the language chosen last.
  if (current.searchParams.has('lang')) url.searchParams.set('lang', i18n.lang);
  if (defaultCase) { location.assign(url.href); return; }
  history.pushState(null, '', url.href);
  location.reload();
});

const pickABMetrics = (s) => {
  if (!s) return null;
  const out = {};
  for (const k of Object.keys(AB_META)) {
    if (typeof s[k] === 'number' && Number.isFinite(s[k])) out[k] = s[k];
  }
  if (typeof s.needAtLeast === 'boolean') out.needAtLeast = s.needAtLeast;
  return Object.keys(out).length ? out : null;
};

let shareState = { base: null, hash: '', hasBaselineDiff: false, isCleanCase: false, ready: false, seq: 0 };

function updateShareEmbed() {
  const details = $('#share-embed'), code = $('#share-embed-code'), copy = $('#share-embed-copy'), msg = $('#share-embed-msg');
  if (!details || !code) return;
  const includeAB = shareState.hasBaselineDiff && $('#share-ab-toggle').checked;
  const useCase = !!(openCase && shareState.isCleanCase && !includeAB);
  const available = !!(shareState.base && shareState.ready && (useCase || shareState.hash));
  details.hidden = !available;
  if (!available) {
    details.open = false;
    code.value = '';
    if (copy) copy.disabled = true;
    if (msg) msg.textContent = '';
    return;
  }
  const theme = $('#share-embed-theme').value === 'dark' ? 'dark' : 'light';
  const autorun = $('#share-embed-auto').checked;
  const src = useCase
    ? embedding.embedUrl(shareState.base, { slug: openCase.slug, variant: openCase.variant, lang: i18n.lang === 'ru' ? 'ru' : null, theme, autorun })
    : embedding.embedUrl(shareState.base, { lang: i18n.lang === 'ru' ? 'ru' : null, theme, autorun, hash: shareState.hash });
  const title = useCase ? cases.copy(openCase.slug).title : 'Drylay';
  code.value = embedding.embedSnippet(src, { title });
  if (copy) copy.disabled = false;
  if (msg) msg.textContent = '';
}

async function refreshShareLink() {
  const field = $('#share-url'), status = $('#share-msg'), copy = $('#share-copy');
  if (!shareState.base) return;
  const seq = ++shareState.seq;
  shareState.hash = '';
  shareState.ready = false;
  updateShareEmbed();
  field.value = ''; copy.disabled = true; status.textContent = '';
  try {
    const includeAB = shareState.hasBaselineDiff && $('#share-ab-toggle').checked;
    const isCleanCase = !!(openCase && isOriginalCase(exportScenario(session.graph)));
    shareState.isCleanCase = isCleanCase;
    if (isCleanCase && !includeAB) {
      const baseUrl = new URL(shareState.base);
      const hasStaticCases = Boolean(defaultCase) || (baseUrl.origin === 'https://drylay.tech' && baseUrl.protocol === 'https:'); // rename: keep
      const url = hasStaticCases && baseUrl.protocol !== 'file:'
        ? new URL(`cases/${encodeURIComponent(openCase.slug)}/`, shareState.base)
        : new URL(shareState.base);
      if (!(hasStaticCases && baseUrl.protocol !== 'file:')) url.searchParams.set('case', openCase.slug);
      if (openCase.variant === 'b') url.searchParams.set('variant', 'b');
      if (i18n.lang === 'ru') url.searchParams.set('lang', 'ru');
      shareState.ready = true;
      field.value = url.href;
      copy.disabled = false;
      updateShareEmbed();
      field.focus(); field.select();
      return;
    }
    const url = new URL(shareState.base);
    // A link made in Russian opens in Russian; English is the default and needs no query.
    if (i18n.lang === 'ru') url.searchParams.set('lang', 'ru');
    let payload;
    if (includeAB) {
      const docA = exportScenario(session.baseline.graph);
      const docB = exportScenario(session.graph);
      let summary = null;
      if (!session.baselineStale && session.sim.t > 0) {
        const sB = session.sim.summary(session.graph.cfg.thr, true);
        const B = session.baseline.s;
        if (Math.abs(sB.T - B.T) <= Math.max(1, B.T * 0.02)) {
          const a = pickABMetrics(B), b = pickABMetrics(sB);
          if (a && b) summary = { a, b, duration: Math.round(B.T), warmup: 0, seeds: 1 };
        }
      }
      payload = { ...docA, ab: { graphB: docB, ...(summary ? { summary } : {}) } };
    } else {
      payload = exportScenario(session.graph);
    }
    const hash = await share.encode(payload);
    if (seq !== shareState.seq) return;
    shareState.hash = hash;
    shareState.ready = true;
    url.hash = hash;
    field.value = url.href;
    if (url.href.length > 8000) status.textContent = tr('If your chat cuts off this link, send the JSON file instead.', 'Если чат обрежет ссылку, отправьте схему в JSON.');
    copy.disabled = false;
    updateShareEmbed();
    field.focus(); field.select();
  } catch (e) {
    if (seq !== shareState.seq) return;
    shareState.hash = '';
    shareState.ready = false;
    updateShareEmbed();
    status.textContent = e.message;
  }
}

async function openShareDialog({ preferAB = false } = {}) {
  const field = $('#share-url'), status = $('#share-msg'), copy = $('#share-copy'), json = $('#share-json');
  const abRow = $('#share-ab-row'), abToggle = $('#share-ab-toggle'), embedBox = $('#share-embed');
  // A page opened from disk links to the address of its edition. An edition without one hands over JSON instead.
  const base = share.linkBase(installRoot, edition.offlineShareBase);
  const hasBaselineDiff = !!(session.baseline && session.baseline.graph
    && JSON.stringify(exportScenario(session.baseline.graph)) !== JSON.stringify(exportScenario(session.graph)));
  const isCleanCase = !!(openCase && isOriginalCase(exportScenario(session.graph)));
  shareState = { base, hash: '', hasBaselineDiff, isCleanCase, ready: false, seq: shareState.seq + 1 };
  field.value = ''; copy.disabled = true; status.textContent = '';
  field.hidden = copy.hidden = base == null; json.hidden = base != null;
  if (abRow && abToggle) {
    abRow.hidden = !(base != null && hasBaselineDiff);
    abToggle.checked = !!(base != null && hasBaselineDiff && (preferAB || !isCleanCase));
  }
  if (embedBox) {
    embedBox.open = false;
    const isDark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
    $('#share-embed-theme').value = isDark ? 'dark' : 'light';
    $('#share-embed-auto').checked = false;
    $('#share-embed-msg').textContent = '';
  }
  updateShareEmbed();
  $('#dlg-share').showModal();
  if (base == null) {
    status.textContent = tr('This copy has no web address for links. Export the scenario as JSON and send the file: it opens in the same edition.',
      'У этой копии нет веб-адреса для ссылок. Экспортируйте схему в JSON и отправьте файл: он откроется в той же редакции.');
    json.focus();
    return;
  }
  await refreshShareLink();
}

$('#share').addEventListener('click', () => openShareDialog());
$('#share-ab-toggle')?.addEventListener('change', () => refreshShareLink());
$('#share-embed-theme')?.addEventListener('change', updateShareEmbed);
$('#share-embed-auto')?.addEventListener('change', updateShareEmbed);
$('#share-embed-copy')?.addEventListener('click', async () => {
  const code = $('#share-embed-code'), msg = $('#share-embed-msg');
  try {
    await navigator.clipboard.writeText(code.value);
    msg.textContent = tr('Embed code copied.', 'Код скопирован.');
    if (typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('drylay:share-copied'));
  } catch {
    code.focus(); code.select();
    msg.textContent = tr('Copy the selected code.', 'Скопируйте выделенный код.');
  }
});
$('#share-copy').addEventListener('click', async () => {
  const field = $('#share-url');
  try {
    await navigator.clipboard.writeText(field.value);
    $('#share-msg').textContent = i18n.t('Link copied.', 'Ссылка скопирована.');
    if (typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('drylay:share-copied'));
  } catch {
    field.focus(); field.select();
    $('#share-msg').textContent = i18n.t('Copy the selected link.', 'Скопируйте выделенную ссылку.');
  }
});
$('#share-json').addEventListener('click', () => { $('#dlg-share').close(); openJSON(); });
window.addEventListener('hashchange', () => { clearTimeout(saveT); saveT = 0; location.reload(); });
window.addEventListener('popstate', () => {
  clearTimeout(saveT); saveT = 0;
  const q = new URL(location.href).searchParams;
  const slug = q.has('case') ? q.get('case') : (defaultCase && !location.hash.startsWith('#s=') ? defaultCase : null);
  const variant = q.get('variant') || 'a';
  if (openCase && slug === openCase.slug && !location.hash.startsWith('#s=')) {
    const st = history.state;
    if (st?.drylaySharedDraft && st?.drylayCase?.slug === slug) {
      try {
        if (switchCaseVariant(st.drylayCase.variant || variant, { pushHistory: false, recordHistory: false, clearHistory: true, draft: st.drylaySharedDraft, edited: !!st.drylayCase.edited })) return;
      } catch { /* fall back to reload */ }
    } else if (switchCaseVariant(variant, { pushHistory: false, recordHistory: false, clearHistory: true })) {
      return;
    }
  }
  location.reload();
});

/* ---------- запуск ---------- */
renderCaseMenu(); renderHistoryButtons(); renderRunHint();
diagram.renderNodes(); diagram.renderEdges(); inspector.render(); diagram.fit(); renderLive(true);
// On a narrow screen the run summary is a drawer shown for a selection: a case link opens it with the case card. An
// embedded page shows the diagram first: a tap on a node opens the drawer.
if ((openCase || sharedAB?.review) && narrow() && !isEmbed) select({ kind: 'stand' });
if (embedOpts.autorun) setRunning(true);
// The host page of an embedded copy switches its theme: the colours, the chart and the links that carry the theme.
window.addEventListener('message', (ev) => {
  if (!isEmbed || ev.source !== window.parent) return;
  const theme = embedding.themeMessage(ev.data);
  if (!theme) return;
  document.documentElement.dataset.theme = theme;
  results.drawChart();
  renderCaseMenu();
  const card = $('#insp .case-card');
  if (card) card.outerHTML = caseCard();
});
if (rejected) toast(() => (startMessage ? startMessage + ' ' : '') + rejectedText(), showRejectedLabel, showRejected);
else if (startMessage) toast(startMessage);
else noticeTraceFiles();
new ResizeObserver(() => results.drawChart()).observe($('#chart'));
let lastCvW = 0, lastCvH = 0;
let lastTs = 0, lastLive = 0, fitted = diagram.measured;
new ResizeObserver(() => {
  const r = $('#cv').getBoundingClientRect();
  if (!r.width || !r.height) return;
  const first = !fitted;
  if (first) fitted = true;
  if (diagram.userMoved) return;
  if (!first && narrow() && sel && sel.kind === 'node') return;
  if (!first && Math.abs(r.width - lastCvW) < 1 && Math.abs(r.height - lastCvH) < 1) return;
  lastCvW = r.width; lastCvH = r.height;
  diagram.fit();
  if (sel && sel.kind === 'stand' && narrow()) diagram.fitAboveDrawer();
}).observe($('#cv'));
if (document.fonts) {
  const refit = () => session.graph.nodes.forEach(diagram.fitName);
  document.fonts.ready.then(refit);
  document.fonts.addEventListener('loadingdone', refit);
}
// Frame timing and the step limit of the live run belong to the page.
function frame(ts) {
  const dt = Math.min(0.1, (ts - lastTs) / 1000 || 0); lastTs = ts;
  if (!fitted && diagram.measured) { fitted = true; diagram.fit(); if (sel && sel.kind === 'stand' && narrow()) diagram.fitAboveDrawer(); }
  if (session.running) session.sim.advance(dt * speed, 90);
  if (ts - lastLive > 160) { lastLive = ts; if (session.running) renderLive(false); }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
document.body.inert = false;
window.__drylay = { get sim() { return session.sim; }, get G() { return session.graph; }, setRunning, select, fit: diagram.fit, refreshUILocale };
})();
