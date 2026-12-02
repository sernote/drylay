'use strict';
// Finds similar vectors: an ordinary service with its own defaults.
const service = require('./families/service.js');

module.exports = {
  id: 'vectordb',
  family: service.family,
  label: ['Vector database', 'Векторная БД'],
  group: ['Data', 'Данные'],
  icon: 'M3 5c0-1.7 2.7-3 6-3s6 1.3 6 3-2.7 3-6 3-6-1.3-6-3zM3 5v8c0 1.7 2.7 3 6 3s6-1.3 6-3V5M3 9c0 1.7 2.7 3 6 3s6-1.3 6-3',
  fields: service.fields(64, 10),
};
