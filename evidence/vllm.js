'use strict';
// Raw vLLM classic histogram buckets and counters from the Prometheus HTTP API.
const { InputError } = require('../experiments/variants.js');

const histograms = new Map([
  ['vllm:time_to_first_token_seconds_bucket', ['ttft', 1]],
  ['vllm:e2e_request_latency_seconds_bucket', ['e2e', 1]],
  ['vllm:request_time_per_output_token_seconds_bucket', ['tpot', 1000]],
]);
const generated = 'vllm:generation_tokens_total';
const cacheHits = 'vllm:prefix_cache_hits_total', cacheQueries = 'vllm:prefix_cache_queries_total';
const counters = new Set([generated, cacheHits, cacheQueries]);
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const invalid = (code, series) => { throw new InputError(code, { series }); };

function samples(series, times, name) {
  if (!Array.isArray(series.values) || series.values.length < 2 || series.histograms != null)
    invalid('vllm_samples', name);
  const timestamps = [], counts = [];
  for (const sample of series.values) {
    if (!Array.isArray(sample) || sample.length !== 2) invalid('vllm_counter', name);
    const [time, value] = sample;
    // Prometheus encodes Unix seconds to millisecond precision. Subtract integer milliseconds to retain that precision.
    const millis = Math.round(time * 1000);
    if (!Number.isFinite(time) || !Number.isSafeInteger(millis) || (timestamps.length && millis <= timestamps.at(-1)))
      invalid('vllm_timestamps', name);
    if (typeof value !== 'string' || !decimal.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 0)
      invalid('vllm_counter', name);
    if (counts.length && Number(value) < counts.at(-1)) invalid('vllm_reset', name);
    timestamps.push(millis);
    counts.push(Number(value));
  }
  if (times && (timestamps.length !== times.length || timestamps.some((t, i) => t !== times[i])))
    invalid('vllm_alignment', name);
  return { timestamps, counts };
}

function bucketBound(le, name) {
  if (le === '+Inf') return Infinity;
  const n = Number(le);
  if (typeof le !== 'string' || !decimal.test(le) || !Number.isFinite(n) || n < 0)
    invalid('vllm_bound', name);
  return n;
}

const increase = (counts) => counts.at(-1) - counts[0];

function histogramFacts(buckets, name, metrics) {
  const sorted = [...buckets].sort(([a], [b]) => a - b);
  if (sorted.length < 2 || sorted.at(-1)[0] !== Infinity)
    invalid('vllm_buckets', name);
  // Each upper bucket includes all observations of the lower one, in every scrape interval.
  for (let i = 1; i < sorted.length; i++) {
    const lower = sorted[i - 1][1], upper = sorted[i][1];
    if (upper.some((n, j) => n < lower[j] || (j && n - upper[j - 1] < lower[j] - lower[j - 1])))
      invalid('vllm_cumulative', name);
  }
  const total = increase(sorted.at(-1)[1]);
  if (!total) return;
  const [key, scale] = histograms.get(name);
  for (const pct of [50, 95]) {
    const rank = total * pct / 100;
    let previousBound = 0, previousCount = 0;
    for (const [bound, counts] of sorted) {
      const count = increase(counts);
      if (count >= rank) {
        if (!Number.isFinite(bound)) invalid('vllm_unbounded', name);
        const q = previousBound + (bound - previousBound) * ((rank - previousCount) / (count - previousCount));
        if (!Number.isFinite(q * scale)) invalid('vllm_bound', name);
        metrics[key + pct] = q * scale;
        break;
      }
      previousBound = bound;
      previousCount = count;
    }
  }
}

const isPrometheus = (doc) => (doc?.status === 'success' && doc.data?.resultType != null)
  || (doc?.status === 'error' && doc.errorType != null);

// Drylay observations pass through. A Prometheus HTTP result supplies its own measured window.
function observedWindow(doc, duration) {
  if (!isPrometheus(doc)) return doc;
  if (doc.status !== 'success') invalid('vllm_response');
  if (doc.data?.resultType !== 'matrix' || !Array.isArray(doc.data.result)) invalid('vllm_matrix');
  if (doc.warnings?.length) invalid('vllm_warnings');
  let times, population;
  const deltas = new Map(), buckets = new Map(), metrics = {};
  for (const series of doc.data.result) {
    const labels = series?.metric, name = labels?.__name__;
    if (!counters.has(name) && !histograms.has(name)) continue;
    const identity = JSON.stringify(Object.entries(labels).filter(([k]) => k !== '__name__' && k !== 'le').sort());
    if (population != null && identity !== population) invalid('vllm_population');
    population = identity;
    const { timestamps, counts } = samples(series, times, name);
    times = timestamps;
    if (counters.has(name)) {
      if (deltas.has(name)) invalid('vllm_duplicate', name);
      deltas.set(name, increase(counts));
    } else {
      if (!buckets.has(name)) buckets.set(name, new Map());
      const group = buckets.get(name), bound = bucketBound(labels.le, name);
      if (group.has(bound)) invalid('vllm_duplicate', name);
      group.set(bound, counts);
    }
  }
  if (!times) invalid('vllm_empty');
  const seconds = (times.at(-1) - times[0]) / 1000;
  if (duration != null && duration !== seconds) invalid('vllm_duration', seconds);
  if (deltas.has(generated)) metrics.tokPerSec = deltas.get(generated) / seconds;
  if (deltas.has(cacheHits) || deltas.has(cacheQueries)) {
    const hits = deltas.get(cacheHits), queries = deltas.get(cacheQueries);
    if (hits == null || queries == null || hits > queries) invalid('vllm_cache');
    if (queries) metrics.hit = hits / queries;
  }
  for (const [name, group] of buckets) histogramFacts(group, name, metrics);
  if (!Object.keys(metrics).length) invalid('vllm_empty');
  return { duration: seconds, metrics };
}

module.exports = { isPrometheus, observedWindow };
