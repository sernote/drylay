'use strict';
// An agent. Each step waits its own latency, then calls the model exits in diagram order; between steps it calls the
// exits whose type has the tool role, never after the final step. An intermediate step answers stepOut tokens and
// grows the context by that answer and toolTokens. Only the final answer has a TPOT. A failed step hands the request
// back with its answer length, prompt and TPOT as the agent got them. The exits and their roles are read once per
// request. The agent has no epoch check: a step scheduled before the agent went down still calls its exits.
const field = require('./field.js');

function onRequest(ctx, node, state, req, finish) {
  const p = node.p; const N = Math.max(1, Math.round(p.steps));
  const out0 = req.out, prompt0 = req.prompt, own = req.session == null, tp0 = req.tpot;   // tp0: an outer retry sees the TPOT from before the agent
  if (own) req.session = req.id;
  let s = 0;
  const restore = () => { req.out = out0; req.prompt = prompt0; req.tpot = tp0; };
  const ks = ctx.children(node.id), tools = ks.filter((e) => ctx.role(e.to) === 'tool'), model = ks.filter((e) => ctx.role(e.to) !== 'tool');
  if (!model.length) return finish(false, 'no_upstream');   // no model exit, tools only included: no answer
  const inOrder = (edges, done) => {
    let i = 0;
    const next = () => (i >= edges.length ? done(true) : ctx.callEdge(edges[i++], req, (ok, err) => (ok ? next() : done(false, err))));
    next();
  };
  const step = () => {
    const last = s >= N - 1;
    req.out = last ? out0 : Math.max(1, p.stepOut); req.tpot = null;   // neither generation before the agent nor intermediate steps count
    ctx.after(p.ms / 1000 * ctx.slowFactor(state), () => inOrder(model, (ok, err) => {
      if (!ok) { restore(); return finish(false, err); }
      if (last) return finish(true);
      inOrder(tools, (ok2, err2) => {
        if (!ok2) { restore(); return finish(false, err2); }
        s++;
        req.prompt += req.out + p.toolTokens;
        step();
      });
    }));
  };
  step();
}

module.exports = {
  id: 'agent',
  family: Object.freeze({ id: 'agent', behavior: () => ({ onRequest }) }),
  label: ['Agent', 'Агент'],
  group: ['Orchestration', 'Оркестрация'],
  icon: 'M14.5 6.5A6 6 0 1 0 15 11M15 2.5v4h-4',
  fields: [
    field('steps', ['Steps per request', 'Шагов на запрос'], 6, { min: 1, max: 50 }),
    field('stepOut', ['Tokens per tool call', 'Токенов на вызов инструмента'], 80, { min: 1 }),
    field('toolTokens', ['Tokens per tool response', 'Токенов в ответе инструмента'], 600, { min: 0 }),
    field('ms', ['Processing latency per step, ms', 'Своя задержка на шаг, мс'], 20, { min: 0 }),
  ],
};
