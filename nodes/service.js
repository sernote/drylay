'use strict';
// A plain service: a queue, a concurrency limit, a processing time and an hourly price.
const service = require('./families/service.js');

module.exports = {
  id: 'service',
  family: service.family,
  label: ['Service', 'Сервис'],
  group: ['Orchestration', 'Оркестрация'],
  icon: 'M3 4h12v9H3zM6 16h6M9 13v3',
  fields: service.fields(100, 5),
};
