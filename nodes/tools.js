'use strict';
// The tools an agent calls between model steps: an ordinary service that declares the tool role.
const service = require('./families/service.js');

module.exports = {
  id: 'tools',
  family: service.family,
  role: 'tool',
  label: ['Tools', 'Инструменты'],
  group: ['Controls', 'Контроль'],
  icon: 'M11 3a4 4 0 0 0-3.6 5.6L3 13l2 2 4.4-4.4A4 4 0 0 0 15 7l-2.5 2.5-2-2L13 5a4 4 0 0 0-2-2z',
  fields: service.fields(100, 400),
};
