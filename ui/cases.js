'use strict';
// The bundled cases in the editor: their copy in the page's language and, for a slug and a variant, the scenario
// document the editor opens. The records come from ui/case-pack.js at build time. A variant is built the way case run
// builds it: its overrides on the case scenario, then its events after the scenario's own. A variant event names its
// node by ID once the overrides have made the graph, so renaming the node later keeps the event.
const i18n = require('../i18n.js');
const { inspectDocument, exportScenario } = require('../scenario/document.js');
const { registry } = require('../nodes/index.js');
const { withSets } = require('../experiments/variants.js');

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function createCaseCatalog(records) {
  const bySlug = new Map(records.map((r) => [r.slug, r]));
  const find = (slug) => (typeof slug === 'string' && SLUG.test(slug) && bySlug.get(slug)) || null;
  const copyOf = (r) => r.copy[i18n.lang] || r.copy.en;
  return {
    // [{slug, title, question}] in directory order.
    list: () => records.map((r) => ({ slug: r.slug, title: copyOf(r).title, question: copyOf(r).question })),
    has: (slug) => !!find(slug),
    // {title, question, answer, variants: {a: label, b?: label}, claims?, reviewSlo?, golden?, basisNote?, run: {duration, warmup, seed?, seeds}} or null.
    copy(slug) {
      const r = find(slug);
      const golden = r && r.golden ? { a: { ...r.golden.a }, ...(r.golden.b ? { b: { ...r.golden.b } } : {}) } : null;
      return r && { ...copyOf(r), ...(r.reviewSlo ? { reviewSlo: r.reviewSlo } : {}), ...(golden ? { golden } : {}), run: { ...r.run } };
    },
    // A diagram's evidence note in the language of the page when it is the case scenario's own note, else note as is.
    basisNote(slug, note) {
      const r = find(slug);
      return r && note && r.copy.en.basisNote === note ? copyOf(r).basisNote || note : note;
    },
    // The scenario document of a variant, a new object at every call; null for an unknown case or variant.
    document(slug, variant = 'a') {
      const r = find(slug), v = r && typeof variant === 'string' && Object.hasOwn(r.variants, variant) ? r.variants[variant] : null;
      if (!v) return null;
      const g = withSets(inspectDocument(JSON.parse(JSON.stringify(r.scenario)), registry).graph, v.set);
      // An override of a calibrated parameter leaves the numbers assumed, as basisOf reports them in the CLI.
      if (g.lowered) { g.basis = 'assumed'; delete g.basisNote; }
      const node = (ref) => (g.nodes.find((n) => n.id === ref) || g.nodes.find((n) => n.name === ref) || { id: ref }).id;
      g.events = (g.events || []).concat(v.events.map((e) => ({ ...e, node: node(e.node) })));
      return exportScenario(g);
    },
  };
}

module.exports = { createCaseCatalog };
