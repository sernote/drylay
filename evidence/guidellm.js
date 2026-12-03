'use strict';
// Convert a GuideLLM benchmarks.json report into observations for one LLM node.
const { InputError } = require('../experiments/variants.js');

const positive = (x) => Number.isFinite(x) && x > 0;
const isGuideReport = (doc) => doc != null && Object.hasOwn(doc, 'benchmarks');

function guideObservations(report) {
  const decode = [], prefill = [];
  const version = report.metadata?.version;
  if (version !== undefined && version !== 1 && version !== 2) throw new InputError('guidellm_version', { version });
  if (!Array.isArray(report.benchmarks)) throw new InputError('guidellm_points');
  for (const run of report.benchmarks) {
    const concurrency = run?.metrics?.request_concurrency?.total;
    const itl = run?.metrics?.inter_token_latency_ms?.successful;
    // Idle gaps reduce the time-averaged concurrency even for a strictly serial run.
    const serial = concurrency?.max === 1 && positive(concurrency.mean) && concurrency.mean <= 1;
    const n = serial ? 1 : concurrency?.mean;
    // GuideLLM v0.8.1 includes a zero for missing streaming timings. A positive
    // mean in a distribution containing such zeros can still understate ITL.
    if ((serial || (Number.isFinite(n) && n > 1)) && positive(itl?.mean) &&
        (itl.count === undefined || positive(itl.count)) && (itl.min === undefined || positive(itl.min))) {
      decode.push({ concurrency: n, tpot_ms: itl.mean });
    }
    if (!serial || !Array.isArray(run.requests?.successful)) continue;
    for (const req of run.requests.successful) {
      if (!Number.isSafeInteger(req?.prompt_tokens) || !Number.isSafeInteger(req.cached_tokens) ||
          req.cached_tokens < 0 || req.cached_tokens >= req.prompt_tokens || !positive(req.time_to_first_token_ms)) continue;
      const firstToken = req.info?.timings?.first_token_iteration;
      if (Number.isFinite(run.start_time) && Number.isFinite(run.end_time) &&
          !(Number.isFinite(firstToken) && firstToken >= run.start_time && firstToken <= run.end_time)) continue;
      prefill.push({ uncached_tokens: req.prompt_tokens - req.cached_tokens, ttft_ms: req.time_to_first_token_ms });
    }
  }
  // A single loaded concurrency level cannot identify single-request speed or slowdown.
  const levels = new Set(decode.map((p) => p.concurrency));
  if (levels.size === 1 && !levels.has(1)) decode.length = 0;
  if (new Set(prefill.map((p) => p.uncached_tokens)).size < 2) prefill.length = 0;
  if (!decode.length && !prefill.length) throw new InputError('guidellm_points');
  return { decode, prefill };
}

module.exports = { isGuideReport, guideObservations };
