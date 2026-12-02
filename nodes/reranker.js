'use strict';
// Reorders retrieved passages: an ordinary service with its own defaults.
const service = require('./families/service.js');

module.exports = {
  id: 'reranker',
  family: service.family,
  label: ['Reranker', 'Реранкер'],
  group: ['Models', 'Модели'],
  icon: 'M3 4h12M3 9h8M3 14h4',
  fields: service.fields(16, 40),
};
