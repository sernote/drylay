'use strict';
// The run metrics of a simulation summary, in the order the CLI reports them. The simulator computes each value; this
// table says how it is stored, shown and folded across seeds. Labels, decimals and the locale belong to each client.
//   unit / displayUnit  stored value and what a person reads; displayScale converts one into the other (share → %)
//   nullable            the summary may have no value: no sample, no LLM node or an empty window. Zero is a value.
//   better              'low', 'high' or null when neither direction is an improvement
//   slo                 accepted in an SLO condition
const share = { unit: 'share', displayUnit: '%', displayScale: 100 };
const same = (unit) => ({ unit, displayUnit: unit, displayScale: 1 });
const def = (key, units, nullable, better) => Object.freeze({ key, ...units, nullable, better, slo: true });

const METRICS = Object.freeze([
  def('arr', same('requests'), false, null),
  def('okShare', share, true, 'high'),
  def('ttft50', same('s'), true, 'low'),
  def('ttft95', same('s'), true, 'low'),
  def('e2e50', same('s'), true, 'low'),
  def('e2e95', same('s'), true, 'low'),
  def('tpot50', same('ms/token'), true, 'low'),
  def('tpot95', same('ms/token'), true, 'low'),
  def('perHour', same('USD/h'), true, 'low'),
  def('perReq', same('USD/request'), true, 'low'),
  def('perYear', same('USD/year'), true, 'low'),
  def('perMTok', same('USD/1M output tokens'), true, 'low'),
  def('util', share, true, null),
  def('peak', share, true, null),
  def('need', same('nodes'), true, null),
  def('nLlm', same('nodes'), false, null),
  def('hit', share, true, 'high'),
  def('tokPerSec', same('tokens/s'), true, null),
  def('bOk', same('requests'), false, null),
  def('bFail', same('requests'), false, 'low'),
]);
const BY_KEY = new Map(METRICS.map((m) => [m.key, m]));

const getMetric = (key) => BY_KEY.get(key);
function known(key) {
  const m = BY_KEY.get(key);
  if (!m) throw new Error(`Unknown metric ${key}`);
  return m;
}
// Only a number that is finite is a value. Text, booleans and boxed numbers are not converted: the client that reads
// them parses them first. Anything else is missing.
const finite = Number.isFinite;

// Mean, min and max over the seeds that have a finite value. A missing value is skipped, not counted as zero.
function summarizeMetric(key, values) {
  known(key);
  const v = values.filter(finite);
  if (!v.length) return { mean: null, min: null, max: null };
  return { mean: v.reduce((a, b) => a + b, 0) / v.length, min: Math.min(...v), max: Math.max(...v) };
}
const toDisplay = (key, value) => { const m = known(key); return finite(value) ? value * m.displayScale : null; };
const fromDisplay = (key, value) => { const m = known(key); return finite(value) ? value / m.displayScale : null; };

module.exports = { METRICS, getMetric, summarizeMetric, toDisplay, fromDisplay };
