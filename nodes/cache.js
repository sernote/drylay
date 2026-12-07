'use strict';
// A response cache. A lookup takes its own time; then a share of the requests is answered from the cache with no
// generation, and the rest go to the current children. The lookup time is read at the call; the hit rate and the
// children when the lookup ends. The hit decision reads the run's shared generator once per lookup.
// The core owns the epoch and the single finish: a cache that went down during a lookup still calls its children,
// and its caller gets down once.
const field = require('./field.js');

function onRequest(ctx, node, state, req, finish) {
  state.cLook++;
  ctx.after(node.p.ms / 1000 * ctx.slowFactor(state), () => {
    if (req.dead) return finish(false, 'timeout');
    if (ctx.random() < node.p.hitPct / 100) { state.cHit++; req.tft = ctx.now(); req.tpot = null; return finish(true); }
    if (!ctx.children(node.id).length) return finish(false, 'no_upstream');
    ctx.callChildren(node, req, finish);
  });
}

module.exports = {
  id: 'cache',
  family: Object.freeze({ id: 'cache', behavior: () => ({ onRequest }) }),
  label: ['Response cache', 'Кэш ответов'],
  group: ['Data', 'Данные'],
  icon: 'M10 2L4 10h4l-1 6 6-8H9z',
  fields: [
    field('hitPct', ['Cache hit rate, %', 'Доля попаданий, %'], 20, { min: 0, max: 100 }),
    field('ms', ['Lookup time, ms', 'Время поиска, мс'], 3, { min: 0 }),
  ],
};
