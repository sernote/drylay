'use strict';
// Reproduce the InferenceX comparison from upstream result files without network or GPU access.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { caseDirectories, loadCase } = require('../cli/case-files.js');
const { parseDuration, runOnce } = require('../experiments/run.js');
const { evaluateCase } = require('../experiments/cases.js');

const cases = path.join(__dirname, '..', 'cases');
const dir = path.join(cases, 'inferencex-glm5-decode');
const hashes = {
  4: '50acfed7962549f779b3ca7d48f30f0dd3f520128525efdbb277cdb6fe4a16fa',
  8: '1650122e1f07d6693eb65d72903beb03cebff73bb31092b16e0d5e8ed29ce66d',
  16: '323123b465916079ad888266e7028bee6b1ba713fe5dd3ae1c5c9a705a321955',
  32: '13152a596d66aaa9f01c4610fd12570fd176f7fda94956e9ed97e9aee39cee6e',
  48: 'b8f516383476afc6d970958c251ad7f4a61ea445ee37ce15eedf7e9c74c9e7cb',
  64: '8e75063516a675ae7439ec443737fb99f1dbf7710505bd97bc0e6ced10cc5c6d',
};

function measurement(concurrency) {
  const name = `glm5_fp8_vllm_tp8_isl1024_osl128_conc${concurrency}.json`;
  const bytes = fs.readFileSync(path.join(dir, 'upstream', name));
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), hashes[concurrency], name);
  return JSON.parse(bytes);
}

test('the public case fits its training runs and reproduces held-out decode time on the benchmark workload', (t) => {
  assert.ok(caseDirectories(cases).includes(dir), 'bundled InferenceX case');
  const k = loadCase(dir, { duration: parseDuration, events: (events) => events });
  const training = [4, 8, 32].map(measurement);
  const heldOut = measurement(16);
  assert.deepEqual(k.calibration.observations.decode, training.map((run) => ({
    concurrency: run.max_concurrency, tpot_ms: run.median_tpot * 1000,
  })));
  assert.deepEqual(k.observed.observations, { metrics: { tpot50: heldOut.median_tpot * 1000 } });
  const client = k.g.nodes.find((node) => node.type === 'source');
  const llm = k.g.nodes.find((node) => node.type === 'llm');
  assert.equal(llm.p.maxSeqs, heldOut.max_concurrency);
  assert.equal(client.trace.length, heldOut.num_prompts);
  assert.ok(client.trace.every((row, i) => row.t === 8 * Math.floor(i / 16) && row.prompt === 1024 && row.out === 128));
  assert.equal(heldOut.total_input_tokens, client.trace.length * 1024);
  assert.equal(heldOut.total_output_tokens, client.trace.length * 128);

  const result = evaluateCase({ case: k.c, graph: k.g, a: k.a, b: k.b, run: k.o, calibration: k.calibration, observed: k.observed });
  assert.equal(result.basis, 'validated');
  assert.equal(result.ok, true, JSON.stringify(result.proof));
  assert.equal(result.a.runs[0].s.ok, heldOut.completed);
  const { fact, model, error } = result.fact.metrics.tpot50;
  assert.ok(Math.abs(error) <= 0.15, `model ${model}, observed ${fact} ms/token`);
  t.diagnostic(`16 concurrent: ${model.toFixed(2)} ms/token simulated, ${fact.toFixed(2)} observed (${(100 * error).toFixed(1)}%)`);

  // Report extrapolation using the same fit. These runs lie outside the validated interval.
  for (const cap of [48, 64]) {
    const run = measurement(cap);
    const g = structuredClone(k.g);
    const node = g.nodes.find((n) => n.type === 'llm');
    node.p.maxSeqs = cap;
    node.p.queueMax = run.num_prompts;
    const source = g.nodes.find((n) => n.type === 'source');
    source.p.timeout = 300;
    source.trace = Array.from({ length: run.num_prompts }, (_, i) => ({ ...client.trace[0], t: 30 * Math.floor(i / cap) }));
    const { s } = runOnce(g, { ...k.o, duration: 300, events: [] });
    assert.equal(s.ok, run.completed);
    const observed = run.median_tpot * 1000;
    t.diagnostic(`${cap} concurrent: ${s.tpot50.toFixed(2)} ms/token simulated, ${observed.toFixed(2)} observed (${(100 * (s.tpot50 / observed - 1)).toFixed(1)}%)`);
  }
});
