'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { main } = require('../cli.js');

const start = 1700000000;
function series(name, counts, labels = {}) {
  return {
    metric: { __name__: 'vllm:' + name, engine: '0', instance: 'vllm:8000', model_name: 'example-model', ...labels },
    values: counts.map((n, i) => [start + 10 * i, String(n)]),
  };
}
const bucket = (name, le, counts) => series(name + '_bucket', counts, { le });
const matrix = (...result) => ({ status: 'success', data: { resultType: 'matrix', result } });
const generated = () => series('generation_tokens_total', [5000, 5040, 5060]);

function backtest(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-vllm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const graph = path.join(dir, 'scenario.json'), obs = path.join(dir, 'observed.json');
  fs.copyFileSync(path.join(__dirname, '..', 'scenarios', 'gateway.json'), graph);
  const run = (doc, ...options) => {
    fs.writeFileSync(obs, JSON.stringify(doc));
    return JSON.parse(main(['backtest', graph, '--obs', obs, '--seeds', '1', '--warmup', '0', '--json', ...options]));
  };
  return { run, graph };
}

test('backtest derives facts from a vLLM Prometheus window and preserves native units', (t) => {
  const ttft = 'time_to_first_token_seconds', e2e = 'e2e_request_latency_seconds';
  const tpot = 'request_time_per_output_token_seconds';
  const doc = matrix(
    generated(),
    series('prefix_cache_queries_total', [300, 340, 400]),
    series('prefix_cache_hits_total', [20, 30, 45]),
    bucket(ttft, '+Inf', [100, 105, 110]), bucket(ttft, '2', [90, 95, 100]), bucket(ttft, '1', [80, 82, 85]),
    bucket(e2e, '10', [10, 13, 20]), bucket(e2e, '+Inf', [12, 15, 22]),
    bucket(tpot, '0.1', [60, 65, 70]), bucket(tpot, '+Inf', [100, 105, 110]),
    series('inter_token_latency_seconds_bucket', [90, 92, 95], { le: '1' }),
    series('request_success_total', [50, 52, 55], { finished_reason: 'stop' }),
  );
  const result = backtest(t).run(doc);
  assert.equal(result.duration, 20);
  const facts = Object.fromEntries(Object.entries(result.metrics).map(([k, row]) => [k, row.fact]));
  assert.deepEqual(facts, { tokPerSec: 3, hit: 0.25, ttft50: 1, ttft95: 1.9, e2e50: 5, e2e95: 9.5, tpot50: 50, tpot95: 95 });
});

test('invalid vLLM windows fail before backtest --mark changes the scenario', (t) => {
  const { run, graph } = backtest(t), before = fs.readFileSync(graph);
  const ttft = 'time_to_first_token_seconds', both = matrix(generated());
  const staggered = series('prefix_cache_hits_total', [5, 6, 7]);
  staggered.values[2][0] += 1;
  for (const [label, doc, pattern] of [
    ['API error', { status: 'error', errorType: 'timeout', error: 'query timed out' }, /successful Prometheus/i],
    ['instant result', { status: 'success', data: { resultType: 'vector', result: [] } }, /matrix/i],
    ['partial result', { ...both, warnings: ['partial response'] }, /warning/i],
    ['one scrape', matrix(series('generation_tokens_total', [22])), /samples/i],
    ['counter reset inside the window', matrix(series('generation_tokens_total', [20, 1, 30])), /reset/i],
    ['zero-length sample interval', matrix({ ...generated(), values: [[start, '2'], [start, '3']] }), /timestamp/i],
    ['different windows', matrix(generated(), staggered), /timestamp|window/i],
    ['mixed engines', matrix(generated(), series('generation_tokens_total', [10, 20, 30], { engine: '1' })), /engine|label/i],
    ['duplicate series', matrix(generated(), generated()), /duplicate/i],
    ['incomplete histogram', matrix(bucket(ttft, '1', [1, 2])), /\+Inf/i],
    ['non-cumulative window counts', matrix(bucket(ttft, '1', [5, 8]), bucket(ttft, '+Inf', [10, 11])), /cumulative/i],
    ['unbounded percentile', matrix(bucket(ttft, '1', [0, 1]), bucket(ttft, '+Inf', [0, 10])), /unbounded|finite bucket/i],
    ['impossible cache hits', matrix(series('prefix_cache_queries_total', [30, 31]), series('prefix_cache_hits_total', [2, 5])), /cache/i],
    ['no observations', matrix(bucket(ttft, '1', [2, 2]), bucket(ttft, '+Inf', [5, 5])), /no .*measurement/i],
    ['unsupported family', matrix(series('inter_token_latency_seconds_count', [7, 9])), /no .*measurement/i],
    ['invalid counter value', matrix(series('generation_tokens_total', [10, 'NaN', 30])), /counter/i],
    ['missing cache denominator', matrix(generated(), series('prefix_cache_hits_total', [0, 3, 5])), /cache/i],
  ]) {
    assert.throws(() => run(doc, '--mark'), pattern, label);
    assert.deepEqual(fs.readFileSync(graph), before, label);
  }
  assert.throws(() => run(both, '--duration', '10', '--mark'), /duration|window/i);
  assert.deepEqual(fs.readFileSync(graph), before);
});

test('a case verifies the same vLLM evidence used to mark its calibrated scenario', (t) => {
  const { run, graph } = backtest(t), dir = path.dirname(graph);
  fs.copyFileSync(path.join(__dirname, '..', 'examples', 'observed-node.json'), path.join(dir, 'node.json'));
  main(['calibrate', '--obs', path.join(dir, 'node.json'), '--apply', graph]);
  run(matrix(series('generation_tokens_total', [5000, 26000, 47000])), '--mark');
  assert.equal(JSON.parse(fs.readFileSync(graph)).basis, 'validated');
  const evaluate = (duration) => {
    fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify({
      title: 'Engine window', question: 'Does the model reproduce throughput?',
      calibration: { obs: 'node.json', node: '@llm' }, observed: 'observed.json',
      run: { duration, seed: 7, seeds: 1, warmup: 0 }, variants: { a: {} },
    }));
    return JSON.parse(main(['case', 'run', dir, '--json']));
  };
  assert.deepEqual(evaluate(20).proof, []);
  const shifted = evaluate(10);
  assert.equal(shifted.ok, false);
  assert.match(shifted.proof.join(' '), /duration|window/i);
});

test('native observations may carry metadata from another data source', (t) => {
  const result = backtest(t).run({ duration: 10, metrics: { okShare: 100 }, data: { resultType: 'summary' } });
  assert.equal(result.metrics.okShare.fact, 1);
});
