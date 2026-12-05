# v1 Node Audit P0 + P1 Polish — Design Spec

Date: 2026-12-05
Base: `origin/feat/vllm-node-physics` (`c49d616`, PR #4)
Branch: `feat/v1-node-polish`

## 1. Intent and Why

A pre-v1 audit of all 14 built-in node types confirmed that the 20/80 feature scope across the catalog is sound, but surfaced one critical reporting defect introduced alongside PR #4's unified KV pool (`cacheK`), plus five high-leverage P1 completeness and honesty fixes:

1. **P0 — KV utilization blind spot:** `cacheK` now limits admission into LLM batches, yet `util`, `peak`, `bind`, and `need` only measure `slot` and `pre`. Under KV-cache saturation (e.g. `cases/agent-tight-cache` variant B, or long-context low-concurrency pools), utilization and `Nodes needed` paradoxically *drop* while the pool collapses or queues for minutes.
2. **P1.1 — Service-family utilization blank in CLI:** The 6 `service`-family node types (`service`, `embedder`, `reranker`, `vectordb`, `guardrails`, `tools`) lack `report()`, so `drylay run`'s per-node table always prints `—` for `Utilization, %` and `Bottleneck` even when a downstream service is 100% saturated and bottlenecking the entire pipeline. Also fix `routeInfo().demand` reading empty `state.active.length` instead of `state.busy`.
3. **P1.2 — `MODEL.md` / `MODEL.ru.md` accuracy & honesty:** Align documentation with actual engine behavior in four places (vLLM `max_num_batched_tokens` defaults + manual double-counting warning; hosted API session cache prefix rule; API prompt-independent `ttftMs`; in-flight timers completing after `kill` on `agent`/`gateway`/`classifier`/`cache`).
4. **P1.3 — No-op `spike` on trace-backed sources:** `source.js` ignores `rate()` for trace replays, so scheduling `spike` on a trace source silently does nothing while `ui/graph-view.js` draws a false `3× spike` badge.
5. **P1.4 — `api.routeInfo()`:** `nodes/api.js` lacks `routeInfo()`, causing `least` routing with `burst: false` to treat an external API as `capacity: 1000, saturated: false`.
6. **P1.5 — Reconcile browser & CLI bottleneck labels (`bind` vs `preBound`):** Keep card badges and CLI/summary bottleneck labels consistent across `slot`, `pre`, and `kv`.

## 2. Goals, Non-Goals, and Constraints

### Goals
- Add active KV reservation (`state.kvPinned / kvCap`) as the third utilization dimension alongside `slot` and `pre` across `nodes/llm/serve.js`, `nodes/llm.js`, `core/sim.js`, CLI (`cli.js`, `cli.ru.json`), and browser UI (`ui/session.js`, `ui/results.js`, `ui/graph-view.js`).
- Restore a true utilization/capacity story in `cases/agent-tight-cache` (variant B utilization > variant A, higher `need`, no metric inversion).
- Add `slotT` / `paidT` utilization reporting (`report()`) and fix `routeInfo().demand` in `nodes/families/service.js` without touching LLM pool aggregation (`summary()`, `nLlm`, `util`, `peak`, `need`, `even`).
- Add `routeInfo()` to `nodes/api.js`, warn on `spike` for trace-backed sources (`scenario/document.js`, `ui/graph-view.js`), reconcile `bind` vs `preBound`, and update `docs/MODEL.md` / `docs/MODEL.ru.md`.
- Keep all 20 summary metric keys/units/order in `metrics/catalog.js` intact (`test/metrics.js` contract).

### Non-Goals
- Do NOT add `epoch` checks to `agent`, `gateway`, `classifier`, or `cache` (pinned in `test/engine-contract.js`; deferred to v1.1+).
- Do NOT add TPM rate limits, per-attempt timeouts, `costHour` on `gateway`/`cache`, weighted split routing, health-check lag, or prompt-dependent API TTFT (deferred to v1.1+).
- Do NOT include inactive LRU prefix cache (`kvUsed`) in utilization/peak calculations.

## 3. Detailed Design

### 3.1 P0 — KV Utilization Dimension (`slot` / `pre` / `kv`)

**Why `kvPinned` and NOT `kvUsed`:**
A healthy, lightly loaded LLM node quickly fills its inactive LRU prefix cache (`kvUsed == cacheK * 1000`), which is desirable reuse, not saturation. Only **actively pinned KV memory** (`state.kvPinned`) blocks admission of queued requests and represents real memory pressure requiring more replicas.

1. **`nodes/llm/serve.js` (`step`):**
   - When `cap > 0`, accumulate `const kvShare = cap > 0 ? Math.min(1, (state.kvPinned || 0) / cap) * dt : 0; state.kvT += kvShare; state.dKv += kvShare;` right alongside `slotShare` (before dropping dead jobs, matching `slotShare`).
2. **`nodes/llm.js`:**
   - Define/export a small pure helper `bindOf(slot, pre, kv, chunked)` (or keep the exact tie-break shared with `ui/graph-view.js`):
     - Let `kvActive = kv != null && kv > slot && kv > pre`.
     - If `kvActive` → `'kv'`; else if `pre > slot || (chunked && pre >= 0.7)` → `'pre'`; else `'slot'`.
     - Verify whether `chunked && pre >= 0.7` affects any healthy baseline scenario unexpectedly; if `pre < 0.7` in normal traffic and `pre >= 0.7` under chunked prefill saturation (e.g. `bloat` in `test/browser/layout.mjs`), both CLI and browser agree cleanly!
   - `onSecond(ctx, node, state)`:
     - Update `state.eKv = state.eKv * 0.8 + state.dKv * 0.2;`
     - Compute `kvCap = node.p.cacheK * 1000`
     - Return `{ busy: state.dSlot * node.p.maxSeqs, slots: node.p.maxSeqs, prefill: state.dPre * node.p.prefillTps, prefillCap: node.p.prefillTps, kv: state.dKv * kvCap, kvCap }`
     - Reset `state.dSlot = state.dPre = state.dKv = 0`.
   - `load(node, state)`:
     - If `!(state.paidT > 0)` return `null`.
     - `slot = state.slotT / state.paidT`, `pre = state.preT / state.paidT`, `hasKv = node.p.cacheK > 0`, `kv = hasKv ? state.kvT / state.paidT : null`.
     - `v = Math.max(slot, pre, kv || 0)`, `by = bindOf(slot, pre, kv || 0, (node.p.maxBatchedTokens || 0) > 0)`.
     - Return `{ v, slot, pre, kv, by }`.
   - `report(ctx, node, state)`:
     - Include `kv: state.kvT * (p.cacheK * 1000), kvCap: state.paidT * (p.cacheK * 1000)` inside `pool`. (When `p.cacheK === 0`, both are `0`, so pool `kv` stays disabled.)
3. **`core/sim.js`:**
   - `R(id)`: initialize `kvT: 0, dKv: 0, eKv: 0`.
   - `resetStats()`: zero `r.kvT = 0` alongside `r.slotT = r.preT = 0`.
   - `second()`: accumulate `kv += c.kv || 0; kvCap += c.kvCap || 0;`. Push `[sl / sc / el, pr / pc / el, kvCap > 0 ? kv / kvCap / el : 0]` into `this.ring`. When `this.ring.length >= 20`, average `(a, b, k)` and pick `v = Math.max(a, b, k)`, `by = k > a && k > b ? 'kv' : (b > a ? 'pre' : 'slot')`.
   - `summary()`: accumulate `kvW += pool.kv || 0; capK += pool.kvCap || 0;`. Compute `kv = capK > 0 ? kvW / capK : null`, `util = slot == null ? null : Math.max(slot, pre, kv || 0)`. Set `bind` consistently (`'kv'` if `kv != null && kv > slot && kv > pre`, else `pre > slot` or `bindOf` — if using `chunked` rule in `summary()` too, check `hasChunked` across LLM nodes or keep `pre > slot` in `summary()` and inspect `layout.mjs` + goldens!).
   - Keep `nodeReport()` backwards-compatible with `test/engine-contract.js` and `cli.js` (add `kv` only if harmless or keep `load`, `slot`, `prefill`, `bind`).
4. **CLI & UI labels for `'kv'`:**
   - `cli.js:273`: map `n.bind === 'kv'` to `msg("KV cache")`, add `"KV cache": "KV-память"` to `cli.ru.json`.
   - `ui/results.js:93`: map `s.bind === 'kv'` to `tr('KV cache', 'KV-память')`.
   - `ui/session.js`: include `eKv: r.eKv` in `FAMILY.llm(r, n)`.
   - `ui/graph-view.js`: add `'kv'` case to `boundText(kind)` (`['KV bound', 'упор: KV']` + EN/RU hover description), include `r.eKv` in `top = Math.max(r.eSlot, r.ePre, r.eKv || 0)`, and use the exact reconciled bottleneck rule (`bindOf`).

### 3.2 P1.1 — Service Family `report()` & `routeInfo().demand`
- **`nodes/families/service.js`:**
  - Add `onStep(ctx, node, state, dt)`:
    - `if (state.down) return;`? Wait: even if `down`, `core/sim.js` charges `costHour` continuously for non-`billsOwnHours` nodes, and `T = this.t - this.t0` in `nodeReport()`. Tracking `state.paidT += dt;` unconditionally in `onStep` ensures `paidT === T` (exact denominator matching `llm`'s owned continuous time, zeroed by `resetStats()`!). And `if (state.busy > 0) state.slotT += Math.min(1, state.busy / Math.max(1, node.p.conc)) * dt;`.
  - Add `report(ctx, node, state)`:
    - If `!(state.paidT > 0)` return `null`.
    - `const slot = state.slotT / state.paidT;`
    - Return `{ load: { v: slot, slot, pre: null, by: 'slot' } }`. (No `pool`, no `tokens`, no `prices`.)
  - Fix `routeInfo`: replace `state.active.length` with `state.busy` in `busy = state.busy + state.queue.length + state.hop`.
  - Export `{ onRequest, onStep, routeInfo, report }` from `behavior`.

### 3.3 P1.2 — Four Precision Edits in `docs/MODEL.md` & `docs/MODEL.ru.md`
1. Correct vLLM `max_num_batched_tokens` default description (`2,048` is the baseline `SchedulerConfig` fallback; `OPENAI_API_SERVER` on H100/B200 defaults to `8,192–16,384`) + warn that manually entering `decodeTps` from concurrent benchmarks while leaving `maxBatchedTokens > 0` double-counts prefill contention.
2. Correct hosted API cache wording: explain that the API session cache credits up to the stored session length until TTL expiry without re-validating prefix/shared-length changes (unlike owned LLM nodes).
3. Add to `Limits`: External API `ttftMs` does not scale with prompt length or cache hits.
4. Add to `Limits`: `kill` on `agent`, `gateway`, `classifier`, or `cache` does not cancel timers/steps already scheduled before the failure, so in-flight calls still reach and bill downstream nodes.

### 3.4 P1.3 — Flag No-Op `spike` on Trace-Backed Sources
- **`scenario/document.js` (`eventProblemOf`):**
  - Look up node `n` first; if `e.do === 'spike'` and `n.trace !== undefined` (`typeof n.trace === 'string' || Array.isArray(n.trace)`), return localized warning (`Event spike at ${e.t} s has no effect on "${n.name}" because it replays a traffic trace` / `Событие spike на ${e.t} с ничего не меняет у «${n.name}»: источник воспроизводит запись трафика`).
- **`ui/graph-view.js:69`:**
  - Only show `, 3× spike` / `, всплеск ×3` when `!n.trace`.

### 3.5 P1.4 — `routeInfo()` on `nodes/api.js`
- **`nodes/api.js`:**
  - Add `routeInfo(ctx, node, state)`:
    ```js
    function routeInfo(ctx, node, state) {
      const p = node.p, capacity = Math.max(1, p.limit > 0 ? p.limit : 1000);
      const busy = state.busy + state.hop;
      const saturated = p.limit > 0 && state.bucket != null && state.bucket < 1;
      return { capacity, load: busy / capacity, busy, saturated, demand: busy, sleeps: false };
    }
    ```
  - Include `routeInfo` in `behavior`.

### 3.6 Cases, Artifacts & Tests
- Update `cases/agent-tight-cache/case.json` to restore a `util` ratio claim (verifying variant B utilization rises well above A and `need` increases rather than inverting), re-record `cases/agent-tight-cache` and any affected case goldens (`case check`), and update `cases/agent-tight-cache/README.md`, `cases/README.md`, `cases/README.ru.md`, `README.md`, `README.ru.md` if numbers shifted.
- Inspect any deltas in `test/engine-contract.js`, `test/cli-regressions/expected.json`, `test/scale-baseline.json` carefully before updating snapshots (verify changes match KV utilization, service `report()`, or `api.routeInfo()`).
- Add unit tests in `test/model.js`, `test/engine-contract.js`, `test/scenario-input.js` covering:
  - KV-bound `util`, `peak`, `bind: 'kv'`, `need`, and that a warm inactive prefix cache on an idle node does NOT inflate `util`.
  - Service-family `report()` showing saturation in `nodeReport()` / CLI without affecting `summary()` LLM pool fields, plus `routeInfo().demand` using `state.busy`.
  - `api.routeInfo()` balancing and saturation with `burst: false`.
  - `eventProblem` rejecting/warning `spike` on trace-backed sources.
- Rebuild `drylay.html` (`node build.js`), verify `node build.js --check`, `schema` diffs for EN/RU, full `npm test` (31/31), and `node test/browser.mjs` (if Playwright/Chromium is installed).
