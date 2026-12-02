'use strict';
// A service that blocks a share of the requests it has checked. The decision reads the run's shared generator once
// per finished check, at 0 and 100 % too, so the random numbers of every other node stay where they were.
const service = require('./families/service.js');
const field = require('./field.js');

module.exports = {
  id: 'guardrails',
  family: service.family,
  label: 'Guardrails',
  group: ['Controls', 'Контроль'],
  icon: 'M9 2l6 2v5c0 3.5-2.5 6-6 7-3.5-1-6-3.5-6-7V4z',
  fields: service.fields(32, 30, [field('blockPct', ['Requests blocked, %', 'Блокирует, % запросов'], 1, { min: 0, max: 100 })]),
  afterService: (ctx, node) => (ctx.random() < node.p.blockPct / 100 ? 'blocked' : undefined),
};
