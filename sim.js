/* drylay — движок симуляции. Не зависит от DOM.
   Фасад: new Sim(graph, seed) запускает ядро со штатным каталогом нод и сохраняет прежние экспорты. */
const { Simulator, STEP, HOUR, DAY } = require('./core/sim.js');
const { registry, kindOf } = require('./nodes/index.js');

class Sim extends Simulator {
  constructor(graph, seed) { super(graph, seed, registry); }
}

module.exports = { Sim, kindOf, STEP, HOUR, DAY };
