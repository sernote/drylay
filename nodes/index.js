'use strict';
// The stock node catalog: the one ordered list of built-in types. Its order is the palette and the schema order.
// The facades sim.js and types.js and the editor use this registry; a test may build its own from the same list.
// Each built-in type is one module, nodes/<type>.js, and one line below.
const { createRegistry } = require('../core/registry.js');

const definitions = [
  require('./source.js'),
  require('./gateway.js'),
  require('./router.js'),
  require('./classifier.js'),
  require('./agent.js'),
  require('./service.js'),
  require('./llm.js'),
  require('./api.js'),
  require('./embedder.js'),
  require('./reranker.js'),
  require('./vectordb.js'),
  require('./cache.js'),
  require('./guardrails.js'),
  require('./tools.js'),
];
const registry = createRegistry(definitions);
// The family of a type. A type outside the catalog counts as a service, as it did before the catalog.
const kindOf = (type) => { const t = registry.get(type); return t ? t.family : 'service'; };

module.exports = { definitions: Object.freeze(definitions), registry, kindOf };
