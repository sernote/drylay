'use strict';
// Case directories for the CLI: finds a case by path or bundled slug, reads its description in the output language,
// the scenario, the variants and the proof files its evidence needs. Unreadable input stops with Fail, and so does a
// scenario node of a type this build does not include: a case runs and records the whole graph.
const fs = require('fs'), path = require('path');
const locale = require('../i18n.js');
const { getMetric } = require('../metrics/catalog.js');
const { msg, die } = require('./message.js');
const { loadMeasured, loadScenario, readJSON } = require('./load-scenario.js');

const BUNDLED = path.join(__dirname, '..', 'cases');

// Explicit paths always refer to the caller's filesystem. A local slug wins over the packaged example.
function caseDirectory(input) {
  if (fs.existsSync(input) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input)) return input;
  const bundled = path.join(BUNDLED, input);
  return fs.existsSync(path.join(bundled, 'case.json')) ? bundled : input;
}

// Case directories under root, sorted. Without a root: ./cases if it exists, else the bundled cases.
function caseDirectories(root) {
  const dir = root || (fs.existsSync('cases') ? 'cases' : BUNDLED); if (!fs.existsSync(dir)) die(msg("Directory {0} was not found", dir));
  const dirs = fs.readdirSync(dir).map((d) => path.join(dir, d)).filter((d) => fs.existsSync(path.join(d, 'case.json'))).sort();
  if (!dirs.length) die(msg("No cases in {0}", dir));
  return dirs;
}

// Authored display strings in the output language, when the case translates them.
function caseCopy(c) {
  const dictionary = c.translations && c.translations[locale.lang];
  if (!dictionary) return c;
  const translate = (value) => typeof value === 'string' && Object.hasOwn(dictionary, value) ? dictionary[value] : value;
  const variants = Object.fromEntries(Object.entries(c.variants || {}).map(([key, v]) => [key, { ...v, label: translate(v.label) }]));
  return { ...c, title: translate(c.title), question: translate(c.question), answer: translate(c.answer),
    variants, claims: (c.claims || []).map((q) => ({ ...q, text: translate(q.text) })) };
}

// parse: { duration(text) → seconds | null, events(list) → events } with the command line's rules.
// Returns { dir, file, c, g, warn, a, b, o, calibration, observed }. The calibration measurements are read unless the
// scenario is assumed, the observed file only for validated evidence; a missing file is null. Each file the case reads
// is named in the list of inputs by its role, with its name in the case joined to the case directory.
function loadCase(dir, parse) {
  const file = path.join(dir, 'case.json'); if (!fs.existsSync(file)) die(msg("No case.json in {0}", dir));
  const c = caseCopy(readJSON(file, { role: 'case', base: dir, reference: 'case.json' })); if (!c.title || !c.question) die(msg("{0}: title and question are required", file));
  const scenario = c.scenario || 'scenario.json', { g, warn } = loadMeasured(path.join(dir, scenario), { input: { base: dir, reference: scenario } });
  // The scenario's note on its evidence is authored text too; the case may translate it
  const dictionary = c.translations && c.translations[locale.lang];
  if (dictionary && typeof g.basisNote === 'string' && Object.hasOwn(dictionary, g.basisNote)) g.basisNote = dictionary[g.basisNote];
  const norm = (v, d) => ({ label: (v && v.label) || d, set: (v && v.set) || [], events: parse.events((v && v.events) || []) });
  const v = c.variants || {}, run = c.run || {};
  const o = { duration: parse.duration(run.duration), warmup: run.warmup != null ? parse.duration(run.warmup) : null, seed: run.seed != null ? +run.seed : 7, seeds: run.seeds != null ? Math.max(1, +run.seeds) : 5 };
  const a = norm(v.a, 'A'), b = v.b ? norm(v.b, 'B') : null;
  for (const q of c.claims || []) if (!getMetric(q.metric)) die(msg("{0}: unknown claim metric {1}", file, q.metric));
  const present = (name) => name && fs.existsSync(path.join(dir, name)), cal = c.calibration;
  const calibration = g.basis !== 'assumed' && cal && present(cal.obs) ? { node: cal.node || '@llm', observations: readJSON(path.join(dir, cal.obs), { role: 'calibration', base: dir, reference: cal.obs }) } : null;
  const observed = g.basis === 'validated' && present(c.observed) ? { observations: readJSON(path.join(dir, c.observed), { role: 'observed', base: dir, reference: c.observed }) } : null;
  return { dir, file, c, g, warn, a, b, o, calibration, observed };
}

// The cases this build carries, by name: [{slug, dir, title, question, basis}] with the text in the output language and
// the evidence the scenario claims. Trace files are not read.
function bundledCases() {
  return caseDirectories(BUNDLED).map((dir) => {
    const c = caseCopy(readJSON(path.join(dir, 'case.json'), { role: 'case' }));
    const { g } = loadScenario(path.join(dir, c.scenario || 'scenario.json'), { noTraces: true });
    return { slug: path.basename(dir), dir, title: c.title, question: c.question, basis: g.basis };
  });
}
const bundledNames = () => caseDirectories(BUNDLED).map((dir) => path.basename(dir));

module.exports = { caseDirectory, caseDirectories, caseCopy, loadCase, bundledCases, bundledNames };
