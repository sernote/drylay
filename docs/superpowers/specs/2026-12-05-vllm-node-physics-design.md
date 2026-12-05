# vLLM Node Physics & Advanced Settings — Design Spec

Date: 2026-12-05
Status: Approved (revised after Claude Opus 5 high review)

## 1. Intent and Why

Drylay’s `llm` node (`nodes/llm.js`, `nodes/llm/serve.js`, `nodes/llm/cache.js`) currently models continuous batching with two simplifying assumptions that diverge from how a real vLLM server behaves:

1. **Prefill and decode run on independent resources.** A 20k-token prompt or a prefix-cache miss does not slow concurrent streaming decode (TPOT stays flat during heavy prefill).
2. **Active in-flight requests consume zero KV cache memory.** `cacheK` only limits the inactive prefix cache, so 32 concurrent 30k-token requests can run simultaneously inside a 20k-token `cacheK` node without queueing, cache pressure, or OOM rejection.

The goal is to make the single `llm` node behave like a real vLLM (V1) replica out of the box, while keeping the mechanics minimal (Occam’s razor / Pareto 80/20) and placing tuning knobs in an expandable **Advanced settings** section so users can tune a node to their serving setup.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **GPU contention between prefill and decode (chunked prefill):** heavy prefill slows concurrent decode (increasing TPOT), controlled by a single vLLM knob `maxBatchedTokens` (default `2048`; `0` disables contention).
- **Honest calibration contract:** when `calibrate` fits `decodeTps`/`batchPenalty` from concurrent benchmarks (which already contain real-server prefill contention), `fitNode` emits `maxBatchedTokens = 0` (unless overridden in observations) so `calibrate --apply` never double-counts prefill contention.
- **Unified KV cache pool (`cacheK`):** active requests reserve `prompt + out` in `cacheK` at admission (deduplicating concurrent shared prefixes), dynamically shrinking the inactive prefix cache, gating admission from queues, updating router `routeInfo` (`load`, `saturated`, `demand`), and rejecting single requests that exceed `cacheK` with non-retryable `kv_oom`.
- **Clean two-tier inspector UI:** show primary fields immediately (`maxSeqs`, `prefillTps`, `decodeTps`, `cacheK`, `costHour`, `billing`) and partition tuning fields (`maxBatchedTokens`, `batchPenalty`, `queueMax`, `warmup`, `sleepAfter`, `batchCap`) into a collapsible `<details>` section (`advanced: true`) at render time, preserving `<details>` open state across re-renders and keeping JSON/CLI flat.
- **Zero core bloat:** keep `core/sim.js`, `metrics/catalog.js`, and `nodes/router.js` untouched.

### Non-Goals
- No separate engine node types (`vllm` / `sglang` / `trtllm`) or engine brand selector.
- No mid-decode LIFO preemption / recomputation (reserving `prompt + out` at admission makes `kvPinned <= kvCap` a hard invariant without preemption).
- No block-level / radix-tree prefix cache eviction (keep entry-level LRU in `cache.js`).
- No nonlinear / roofline decode curve (`batchPenalty` stays linear).
- No new pool utilization axis (`bind: 'kv'`) in `core/sim.js` `summary()` / `ring[]` / CLI metrics.
- No new demo cases under `cases/`; existing demo cases and README excerpts are updated where default vLLM physics moves numbers, while `cases/inferencex-glm5-decode` sets `maxBatchedTokens: 0` to remain `validated`.

### Anti-Goals
- Turning `nodes/llm/serve.js` into a complex multi-regime vLLM clone.
- Breaking `cacheK = 0` semantics ("no prefix caching and no KV capacity limit").
- Breaking exact legacy behavior for pure decode, pure prefill, single-request runs, or `maxBatchedTokens = 0`.
- Breaking offline zero-dependency bundling (`node build.js` → `drylay.html`) or `cli.js schema` documentation sync.

## 3. Constraints

- **Runtime:** Node.js ≥ 18, zero runtime dependencies, deterministic execution.
- **Engine tick:** `STEP = 0.01` s; O(active) tiny work per step, no unnecessary allocations in hot loop.
- **Schema / CLI compatibility:** flat `node.p.*` keys; preserve existing `nodes/llm.js` field order so `maxSeqs` remains first (`schema --json` `set:` unchanged).
- **Existing conventions:**
  - `cacheK = 0` → prefix caching and KV capacity limit disabled.
  - `maxBatchedTokens = 0` → prefill/decode GPU contention disabled (matches disaggregated prefill/decode, concurrent-benchmark calibration, and legacy behavior).
  - `flush(id)` in `core/sim.js` clears `r.cache` and sets `r.cacheUsed = 0` directly; active KV state must stay consistent across `flush()`.

## 4. Approaches Considered

1. **Separate engine nodes (`vllm`, `sglang`, `trtllm`):** duplicates palette entries, breaks `@llm` selectors, hardcodes fast-moving engine defaults. *Rejected.*
2. **Full vLLM physics (LIFO preemption + `bind: 'kv'` in `core/sim.js` + `refs` inside `cache.js`):** high blast radius and fragile TTFT/TPOT edge cases on preempted jobs. *Cut via Occam/Pareto.*
3. **Minimal vLLM physics with `prompt + out` KV reservation and calibration-aware `maxBatchedTokens` (Selected):** captures ~80–90% of real vLLM behavior with a hard `kvPinned <= kvCap` invariant, exact single-request/legacy fidelity, honest calibration, and no edits to `core/sim.js`, `metrics/catalog.js`, or `nodes/router.js`.

## 5. Detailed Design

### 5.1 Mechanism A — Shared GPU for Prefill and Decode (`maxBatchedTokens`)

Add field to `nodes/llm.js` (keeping `maxSeqs` first and original field order intact):
- `maxBatchedTokens`: `['Token budget per step (0 to disable)', 'Бюджет токенов на шаг (0 — выкл.)']`, default `2048`, `{ min: 0, max: 65536, advanced: true }`.
- Add `max: 1000` to `batchPenalty` so `decRate` cannot degenerate to near-zero and stall prefill.

In `nodes/llm/serve.js` `step(ctx, node, state, dt)`:
1. Compute `preCap = p.prefillTps / slow`, `decRate = p.decodeTps / slow / (1 + p.batchPenalty / 100 * Math.max(0, a.length - 1))`, and `slotShare = Math.min(1, a.length / Math.max(1, p.maxSeqs)) * dt` **before** removing dead jobs (exact legacy parity for `maxBatchedTokens = 0` and `replicas.js`).
2. Drop dead (`req.dead`) jobs from `state.active` (`drop(state, i)` + `j.fin(false, 'timeout')`).
3. Count `nPre` (remaining active jobs with `j.pre > 0`) and `nDec = a.length - nPre`.
4. Compute prefill GPU share cap:
   - If `p.maxBatchedTokens > 0 && nPre > 0 && nDec > 0`:
     - `chunk = Math.max(1, p.maxBatchedTokens - nDec)`
     - `tPre = chunk / preCap`
     - `tDec = 1 / decRate`
     - `preShareCap = tPre / (tPre + tDec)` (strictly in `(0, 1)`)
   - Else: `preShareCap = 1`.
5. **Pass 1 (Prefill):**
   - `preRate = (preCap * preShareCap) / Math.max(1, nPre)`.
   - Track `preUsed = 0`. For each active job `j` with `j.pre > 0`:
     - `need = j.pre / preRate`.
     - If `need > dt`: `j.pre -= preRate * dt`; `preUsed += preRate * dt`; `j._preDoneAt = -1`.
     - Else: `preUsed += j.pre`; `j.pre = 0`; `j._preDoneAt = need`; write shared prefix to cache using `cacheBudget(state, kvCap, pk, req.shared)`.
   - For jobs that were already in decode (`j.pre === 0` before Pass 1): `j._preDoneAt = null`.
6. **Compute decode GPU time for this step:**
   - `tPreUsed = preUsed / preCap` (`0 <= tPreUsed <= dt`).
   - `dtDec = p.maxBatchedTokens > 0 ? Math.max(0, dt - tPreUsed) : dt`.
7. **Pass 2 (Decode, iterating backward so `drop(state, i)` is safe):**
   - Skip jobs still in prefill (`j.pre > 0`).
   - If `j._preDoneAt != null` (just finished prefill in Pass 1):
     - `wall = dt - j._preDoneAt`
     - `left = p.maxBatchedTokens > 0 ? Math.min(dtDec, wall) : wall`
     - `effFirstRate = wall > 1e-12 && left > 1e-12 ? decRate * (left / wall) : decRate`
     - `req.tft = now - wall + 1 / effFirstRate`
     - `effRate = wall > 1e-12 && left > 1e-12 ? decRate * (left / wall) : decRate`
   - Else (was already decoding at start of step):
     - `wall = dt`
     - `left = dtDec`
     - `effRate = dt > 1e-12 && left > 1e-12 ? decRate * (left / dt) : decRate`
   - If `left > 0`:
     - `gen = Math.min(j.dec, decRate * left)`; `j.dec -= gen`; `state.cTok += gen`; `state.tOut += gen`.
     - TPOT accounting: use `msPerToken = 1000 / effRate` for `tokensAfterFirst = Math.min(gen, j.n - j.dec - 1)`.
     - Update `j.paused0` once `j.n - j.dec >= 1 - 1e-9`.
   - If `j.dec <= 1e-9`:
     - `drop(state, i)` (releases KV pin and decrements `kvPinned`), compute `req.tpot`, write session/unshared cache entry with `cacheBudget(state, kvCap)`, call `j.fin(true)`.
   - Clear temporary `j._preDoneAt = null`.
8. Record `preShare = preUsed / preCap` into `state.preT` and `state.dPre`.
9. Drain `state.queue` and `state.bq` (checking slots + KV admission), then self-heal if `!state.active.length`: `state.kvPinned = 0; if (state.pin) state.pin.clear();`.

**Exactness verification:**
- Single request (`nDec = 0`): `preShareCap = 1`, `tPreUsed = need`, `dtDec = dt - need = wall`, `left = wall`, `effFirstRate = decRate`, `effRate = decRate` → bit-for-bit identical to legacy `serve.js`.
- `need === dt` (`wall = 0`): guarded (`wall > 1e-12`), `effFirstRate = decRate`, zero `NaN`.
- Pure decode (`nPre = 0`): `tPreUsed = 0`, `dtDec = dt`, `effRate = decRate` → bit-for-bit identical.
- `maxBatchedTokens = 0`: `preShareCap = 1`, `dtDec = dt`, `left = wall` → bit-for-bit identical.

### 5.2 Mechanism B — Unified KV Cache Pool (`cacheK`) with `prompt + out` Reservation

**Convention:**
- `kvCap = p.cacheK * 1000`.
- When `kvCap === 0`: prefix caching and KV enforcement are both disabled.

**Hard invariant:** `0 <= state.kvPinned <= kvCap` whenever `kvCap > 0` (barring live editor reduction of `cacheK` below current `kvPinned`, which drains naturally as active jobs finish).

**State (lazily initialized on `state` inside `serve.js`, reset in `onKill` and on sleep in `nodes/llm.js`):**
- `state.kvPinned` (integer, default `0`)
- `state.pin` (`Map<pk, { lens: number[], len: number }>`, lazily created)

**Per-job KV accounting (always tracked cleanly on `admit`/`drop`, enforced when `kvCap > 0`):**
- On `admit(state, job, kvCap)`:
  - `pk = req.shared > 0 && !req.noCache ? 'P' + req.src + ':' + req.prefix : null`
  - `plen = pk ? Math.min(req.shared, req.prompt) : 0`
  - `kvOwn = req.prompt + req.out - plen` (constant for the job's entire lifetime!)
  - `job.pk = pk; job.plen = plen; job.kvOwn = kvOwn;`
  - `state.kvPinned = (state.kvPinned || 0) + kvOwn;`
  - If `pk`:
    - Add `plen` to `state.pin.get(pk).lens` (creating `{ lens: [], len: 0 }` if absent).
    - `oldMax = entry.len; if (plen > oldMax) { entry.len = plen; state.kvPinned += plen - oldMax; }`
  - If `kvCap > 0`: shrink inactive cache with `cache.evict(state, cacheBudget(state, kvCap), null, state.pin)`.
- On `drop(state, i)`:
  - `state.kvPinned = Math.max(0, (state.kvPinned || 0) - j.kvOwn);`
  - If `j.pk && state.pin && state.pin.has(j.pk)`:
    - Remove one occurrence of `j.plen` from `entry.lens` (`idx = entry.lens.indexOf(j.plen); if (idx >= 0) entry.lens.splice(idx, 1);`).
    - `oldMax = entry.len; const newMax = entry.lens.length ? Math.max(...entry.lens) : 0;`
    - If `!entry.lens.length` delete `j.pk` from `state.pin`; else `entry.len = newMax`.
    - `state.kvPinned = Math.max(0, state.kvPinned - (oldMax - newMax));`
- Self-heal: when `state.active.length === 0`, `state.kvPinned = 0; if (state.pin) state.pin.clear();`.

**Incremental KV check (`kvNeed` / `canFitKv`):**
- Single-request impossible check: `kvCap > 0 && req.prompt + req.out > kvCap` → reject immediately with `fin(false, 'kv_oom')`. Do **NOT** increment `state.nShed` (misconfigured context size is not pool saturation).
- Incremental KV needed to admit `req`:
  - `pk = req.shared > 0 && !req.noCache ? 'P' + req.src + ':' + req.prefix : null`
  - `plen = pk ? Math.min(req.shared, req.prompt) : 0`
  - `curPin = pk && state.pin && state.pin.get(pk) ? state.pin.get(pk).len : 0`
  - `need = (req.prompt + req.out - plen) + Math.max(0, plen - curPin)`
- `canFitKv(state, req, kvCap)`: `!(kvCap > 0) || (state.kvPinned || 0) + kvNeed(state, req) <= kvCap`.
- Queue drain (`state.queue` and `state.bq`): strict FCFS — drop `req.dead` (`timeout`, `nShed++`), reject `kvCap > 0 && req.prompt + req.out > kvCap` (`kv_oom`, no `nShed`), `break` if `!canFitKv`, else `shift()` and `admit()`.

**Cache overlap & eviction (`nodes/llm/cache.js`):**
- `pinnedCacheOverlap(state)`: sum over `[pk, p]` in `state.pin` of `e ? Math.min(e.size, p.len) : 0` where `e = state.cache.get(pk)`.
- `cacheBudget(state, kvCap, extraKey, extraSize)`:
  - Starts with `overlap = pinnedCacheOverlap(state)`.
  - If `extraKey && state.pin && state.pin.has(extraKey)`: add `Math.max(0, Math.min(extraSize, pin.len) - prevOv)` so a newly written pinned prefix is never rejected by `e.size > cap`.
  - Returns `Math.max(0, kvCap - (state.kvPinned || 0) + overlap)`.
- `evict(state, cap, keep, pin)` in `nodes/llm/cache.js`: single pass `for (const k of state.cache.keys())` skipping `k === keep` and `pin && pin.has(k)` — guaranteed termination, zero infinite loops.
- `kvUsed(state, kvCap)`: `kvCap > 0 ? Math.min(kvCap, (state.kvPinned || 0) + Math.max(0, state.cacheUsed - pinnedCacheOverlap(state))) : state.cacheUsed`.

**Error classification & labels:**
- `core/limits.js`: add `'kv_oom'` to `NORETRY` (deterministic per-node failure; gateway does not retry).
- `nodes/router.js`: allow router `failover` to try another exit on `'kv_oom'` (bounded by the per-request `tried` set), supporting heterogeneous-`cacheK` pools and external API failover.
- `cli.js` (`ERRN`) & `ui/results.js` (`errorLabel`): localized labels for `'kv_oom'` (`KV cache full` / `не хватает KV-памяти`).

**Router & Autoscaler (`nodes/llm.js` `routeInfo`):**
- `kvCap = node.p.cacheK * 1000`
- `kvLoad = kvCap > 0 ? Math.min(1, (state.kvPinned || 0) / kvCap) : 0`
- `load = Math.max(busy / Math.max(1, capacity), kvLoad)`
- `saturated = (state.active.length + state.hop >= capacity) || (kvCap > 0 && kvLoad >= 0.95)` (does NOT trigger on `queue.length > 0`, preserving `test/engine-contract.js:780` and burst routing semantics!)
- `demand = Math.max(busy + Math.min(state.bq.length, capacity), kvCap > 0 ? Math.ceil(kvLoad * capacity) : 0)` (autoscaler wakes sleeping replicas under KV pressure).
- `onKill` and `sleepAfter` reset `state.kvPinned = 0; if (state.pin) state.pin.clear();`.

**Known documented limitations (accepted per Pareto):**
- Session cache entries (`S<session>`) are not deduplicated against active `kvOwn` of a running turn of the same session (small bounded overcount on active multi-turn sessions).
- After `flush()`, active requests retain their pinned KV until completion while newly arriving requests miss the cleared prefix cache.

### 5.3 Calibration Contract (`evidence/calibration.js`)

- Add `'maxBatchedTokens'` to `CONFIG_KEYS`.
- When `fitNode(obs)` fits `decode` with any concurrency point above 1 (`pts.some((p) => p.n > 1)`) and `obs.maxBatchedTokens == null`:
  - Set `fitted.maxBatchedTokens = 0` and push `['maxBatchedTokens', 0]` to `sets` so `calibrate --apply` disables chunked-prefill contention that is already embedded in concurrent GuideLLM/vLLM TPOT measurements.
  - Note: `maxBatchedTokens` is not in `MODEL_KEYS` (`calibration: true` is false), so `calibrationProof` remains unaffected for scenarios calibrated earlier.
- Set `"maxBatchedTokens": 0` in `cases/inferencex-glm5-decode/scenario.json` so the validated GLM-5 benchmark continues to validate cleanly.

### 5.4 Two-Tier Inspector UI (`advanced: true`) & Live Views

- `core/registry.js`: validate optional `f.advanced` as boolean.
- `nodes/llm.js`: keep original field order (`maxSeqs` first); append `maxBatchedTokens` after `batchPenalty`; mark `queueMax`, `batchPenalty`, `maxBatchedTokens`, `warmup`, `sleepAfter`, `batchCap` with `advanced: true`; relabel `cacheK` to `['KV cache, thousands of tokens', 'KV-кэш, тыс. токенов']`; relabel `costHour`'s group `g` to `['Billing', 'Оплата']` (since `sleepAfter` moves to Advanced).
- `ui/inspector.js`:
  - Partition `T.fields` into primary (`!f.advanced`) and advanced (`f.advanced`) **at render time**.
  - Emit a group heading `<h3>` only when the field is visible (no orphaned headings).
  - Render advanced fields inside `<details class="adv"${advOpen ? ' open' : ''}><summary>${tr('Advanced settings', 'Расширенные настройки')}</summary><div class="fields">...</div></details>`.
  - Persist `advOpen` across `render()` calls (e.g. changing `billing` select, undo/redo, language switch) via a capture-phase `toggle` listener on `insp`.
  - In `renderLive` for `llm`, replace `Cache occupancy` with `KV cache used` / `KV-память занята` computed from `r.kvUsed / (n.p.cacheK * 1000)`.
- `ui/session.js`: expose `kvUsed` on `FAMILY.llm(r)` using the helper from `nodes/llm/serve.js`.
- `ui/graph-view.js`: draw `.cachebar` from `r.kvUsed / cap` instead of `r.cacheUsed / cap` so the bar reflects real GPU KV fill as active requests arrive; mark a card `prefill bound` when `r.ePre > r.eSlot || (n.p.maxBatchedTokens > 0 && r.ePre >= 0.7)` so chunked-prefill GPU sharing does not mask prefill saturation behind `preShareCap`.
- `ui/style.css`: style `details.adv` cleanly for both desktop and narrow layouts.

## 6. Files to Modify

1. `core/registry.js` — validate `f.advanced`.
2. `core/limits.js` — add `'kv_oom'` to `NORETRY`.
3. `nodes/llm/cache.js` — extract `evict(state, cap, keep, pin)` with single-pass `for..of` iteration.
4. `nodes/llm/serve.js` — Mechanism A (GPU sharing + exact TPOT/TTFT) and Mechanism B (unified KV pool, `pin` multiset, `kvNeed`/`canFitKv`/`kv_oom`, `cacheBudget`, `kvUsed`).
5. `nodes/llm.js` — `maxBatchedTokens`, `batchPenalty` max `1000`, `advanced: true` flags, `cacheK`/`Billing` labels, KV-aware `routeInfo`, `onKill` and sleep cleanup.
6. `evidence/calibration.js` — add `maxBatchedTokens` to `CONFIG_KEYS`; emit `maxBatchedTokens: 0` on multi-concurrency decode fits when not supplied.
7. `cli.js` & `cli.ru.json` — add `kv_oom` label to `ERRN` (and Russian translation if needed).
8. `ui/session.js`, `ui/inspector.js`, `ui/graph-view.js`, `ui/results.js`, `ui/style.css` — `kvUsed`, `<details class="adv">` with persisted open state, `kv_oom` error label.
9. `docs/MODEL.md`, `docs/MODEL.ru.md`, `docs/SCHEMA.md`, `docs/SCHEMA.ru.md`, `README.md`, `README.ru.md`, `cases/*/case.json` (and `cases/inferencex-glm5-decode/scenario.json`), `scenarios/*.json` (via `defaults`), `build.js` output (`drylay.html`, `edition.js`).
10. Tests: `test/model.js` (new unit tests), `test/engine-contract.js`, `test/evidence.js`, `test/cases.js`, `test/docs.js`, `test/cli-regressions.js` (update expected snapshots where default vLLM physics changed numbers).

## 7. Verification Plan

- Unit tests in `test/model.js` for:
  - Chunked prefill slows decode when `maxBatchedTokens > 0` and does not when `0`; lowering `maxBatchedTokens` lowers TPOT and raises TTFT.
  - Exact single-request TTFT, `need === dt` (`wall === 0`, no `NaN`), pure decode, pure prefill, and `maxBatchedTokens = 0` parity.
  - Unified `cacheK` pool: active `prompt + out` reservation, variable-length shared-prefix deduplication and exact unpinning, newly-written pinned prefix entering cache at full KV pressure, `evict` with pinned oldest entry (no hang), FCFS queueing, `kv_oom` (non-retryable, not counted in `nShed`), `flush()` + `kill()` + sleep cleanup, `cacheK = 0` disabled mode.
  - Router spill and autoscaler wake under KV saturation.
- `node build.js` & `node build.js --check`.
- `node cli.js schema | diff -u docs/SCHEMA.md -` & `DRYLAY_LANG=ru node cli.js schema | diff -u docs/SCHEMA.ru.md -`.
- Full test suite (`node test/run.js`, plus Chromium browser tests if available) + self-review and `claude-opus` code review via `porch`, then open PR.
