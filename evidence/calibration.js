'use strict';
// Node measurements → fitted LLM parameters. The caller reads the file and words the diagnostics; unusable measurements
// are an InputError with a code. Decode fits time per token against concurrency, prefill fits TTFT against prompt length.
const T = require('../types.js');
const { InputError, selectNodes } = require('../experiments/variants.js');
const { isGuideReport, guideObservations } = require('./guidellm.js');

const fail = (code, details = {}) => { throw new InputError(code, details); };

// Least squares y = a + b·x with R². A single x gives the mean with no slope and no R².
function linfit(xs, ys, nonnegativeSlope = false) {
  const n = xs.length, mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0, sxy = 0, syy = 0; for (let i = 0; i < n; i++) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (ys[i] - my); syy += (ys[i] - my) ** 2; }
  if (sxx === 0) return { a: my, b: 0, r2: null, n };
  const b = sxy / sxx;
  if (nonnegativeSlope && b < 0) return { a: my, b: 0, r2: 0, n };
  return { a: my - b * mx, b, r2: syy === 0 ? 1 : (sxy * sxy) / (sxx * syy), n };
}

// Settings copied as measured when they are finite numbers.
const CONFIG_KEYS = ['maxSeqs', 'costHour', 'cacheK', 'warmup', 'queueMax', 'maxBatchedTokens'];

// Measurements → { fitted, sets, diagnostics }. fitted holds the parameters and fit quality, sets the ordered
// [field, value] overrides, diagnostics the facts and warnings about the fit in report order.
function fitNode(obs) {
  const guide = isGuideReport(obs);
  if (guide) obs = guideObservations(obs);
  const fitted = {}, sets = [], diagnostics = [];
  if (Array.isArray(obs.decode) && obs.decode.length) {
    const pts = obs.decode.map((p) => ({ n: +p.concurrency, y: p.tpot_ms != null ? +p.tpot_ms : p.tok_per_sec ? 1000 / +p.tok_per_sec : NaN })).filter((p) => p.n >= 1 && p.y > 0);
    if (!pts.length) fail('decode_points');
    const f = linfit(pts.map((p) => p.n - 1), pts.map((p) => p.y), guide);
    if (!(f.a > 0)) fail('decode_intercept');
    fitted.decodeTps = +(1000 / f.a).toFixed(2);
    sets.push(['decodeTps', fitted.decodeTps]);
    if (guide && f.r2 == null) {
      diagnostics.push({ code: 'decode_baseline', decodeTps: fitted.decodeTps });
    } else {
      fitted.batchPenalty = +Math.max(0, 100 * f.b / f.a).toFixed(3);
      diagnostics.push({ code: 'decode_fit', points: f.n, decodeTps: fitted.decodeTps, batchPenalty: fitted.batchPenalty, r2: f.r2 });
      sets.push(['batchPenalty', fitted.batchPenalty]);
      // Concurrent decode measurements already include real-server prefill contention: disable synthetic chunked-prefill
      // contention unless explicitly configured in observations, avoiding double counting.
      if (pts.some((p) => p.n > 1) && obs.maxBatchedTokens == null) {
        fitted.maxBatchedTokens = 0;
        sets.push(['maxBatchedTokens', 0]);
      }
    }
    fitted.decodeR2 = f.r2; fitted.decodePoints = f.n;
    if (f.n < 3) diagnostics.push({ code: 'decode_few_points', points: f.n });
    if (f.r2 != null && f.r2 < 0.9) diagnostics.push({ code: 'decode_poor_fit', r2: f.r2 });
  }
  if (Array.isArray(obs.prefill) && obs.prefill.length) {
    const pts = obs.prefill.map((p) => ({ x: +p.uncached_tokens, y: +p.ttft_ms })).filter((p) => p.x > 0 && p.y > 0);
    if (pts.length < 2) fail('prefill_points');
    const f = linfit(pts.map((p) => p.x), pts.map((p) => p.y));
    if (!(f.b > 0)) fail('prefill_slope');
    fitted.prefillTps = Math.round(1000 / f.b); fitted.fixedTtftMs = +f.a.toFixed(1); fitted.prefillR2 = f.r2; fitted.prefillPoints = f.n;
    diagnostics.push({ code: 'prefill_fit', points: f.n, prefillTps: fitted.prefillTps, r2: f.r2 }, { code: 'fixed_ttft', ms: fitted.fixedTtftMs });
    if (f.r2 != null && f.r2 < 0.9) diagnostics.push({ code: 'prefill_poor_fit', r2: f.r2 });
    sets.push(['prefillTps', fitted.prefillTps]);
  }
  for (const k of CONFIG_KEYS) if (obs[k] != null && isFinite(+obs[k])) { fitted[k] = +obs[k]; sets.push([k, +obs[k]]); }
  if (guide) for (const [key, value] of sets) {
    const field = T.TYPES.llm.fields.find((f) => f.k === key);
    if (!Number.isFinite(value) || T.clamp(value, field) !== value) fail('guidellm_range', { key, value });
  }
  return { fitted, sets, diagnostics };
}

// Whether the measurements confirm the selected nodes: the reasons they do not, empty when they do. The decode or
// prefill fit must give at least one model field, every fitted model field must be a finite number (a fit of tiny
// measurements can overflow), the selector must pick nodes, and each such node must hold a finite value of every fitted
// model field within 5 % of the fit. Settings outside the model fields are not compared.
// Reasons: { code: 'calibration_unfitted' } | { code: 'calibration_overflow', key, fitted } |
// { code: 'calibration_no_nodes', node } | { code: 'calibration_missing', node, key, fitted } |
// { code: 'calibration_mismatch', node, key, value, fitted }.
function calibrationProof(g, selector, sets) {
  const fields = sets.filter(([key]) => T.MODEL_KEYS.includes(key));
  if (!fields.length) return [{ code: 'calibration_unfitted' }];
  const out = fields.filter(([, v]) => !Number.isFinite(v)).map(([key, v]) => ({ code: 'calibration_overflow', key, fitted: v }));
  const nodes = selectNodes(g, selector);
  if (!nodes.length) return [...out, { code: 'calibration_no_nodes', node: selector }];
  for (const n of nodes) {
    const type = T.TYPES[n.type];
    for (const [key, v] of fields.filter(([, x]) => Number.isFinite(x))) {
      const field = type && type.fields.find((f) => f.k === key);
      const value = field && field.calibration ? n.p[key] : undefined;
      if (typeof value !== 'number' || !Number.isFinite(value)) out.push({ code: 'calibration_missing', node: n.name, key, fitted: v });
      else if (Math.abs(value - v) > 0.05 * Math.abs(v) + 1e-9) out.push({ code: 'calibration_mismatch', node: n.name, key, value, fitted: v });
    }
  }
  return out;
}

module.exports = { linfit, fitNode, calibrationProof };
