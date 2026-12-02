'use strict';
// Turns text into vectors: an ordinary service with its own defaults.
const service = require('./families/service.js');

module.exports = {
  id: 'embedder',
  family: service.family,
  label: ['Embedder', 'Эмбеддер'],
  group: ['Models', 'Модели'],
  icon: 'M3 5h.01M3 9h.01M3 13h.01M7 9h8M12 6l3 3-3 3',
  fields: service.fields(32, 15),
};
