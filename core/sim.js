/* drylay — движок симуляции. Не зависит от DOM. Типы нод приходят из каталога, переданного в конструктор. */
const simText = require('../i18n.js').t;
const { mulberry32, hashStr, lognormal } = require('./random.js');
const { HOUR, DAY, hourOfDay } = require('./clock.js');   // «час» сжатых суток — 120 модельных секунд
const { bindOf } = require('./bind.js');
const HOP = 0.001;                       // сеть: 1 мс на вызов
const STEP = 0.01;                       // шаг модельного времени, с
const WINDOW = 10;                       // окно живых метрик, с
const RES_CAP = 40000;

// The calls of each node in call order: by the position of the called card, top to bottom in a left-to-right diagram
// and left to right in a top-to-bottom one. Moving a card can reorder a cascade or a failover. → { byId, kids }
function callOrder(g) {
  const byId = new Map(); for (const n of g.nodes) byId.set(n.id, n);
  const kids = new Map();
  for (const e of g.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    if (!kids.has(e.from)) kids.set(e.from, []);
    kids.get(e.from).push(e);
  }
  const v = g.dir === 'v';
  for (const list of kids.values()) {
    list.sort((a, b) => { const A = byId.get(a.to), B = byId.get(b.to); return v ? (A.x - B.x) || (A.y - B.y) : (A.y - B.y) || (A.x - B.x); });
  }
  return { byId, kids };
}

class Heap {
  constructor() { this.a = []; this.seq = 0; }
  get size() { return this.a.length; }
  less(i, j) { const a = this.a; return a[i].t < a[j].t || (a[i].t === a[j].t && a[i].s < a[j].s); }
  push(t, f) {
    const a = this.a; a.push({ t, f, s: this.seq++ });
    let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (!this.less(i, p)) break; [a[i], a[p]] = [a[p], a[i]]; i = p; }
  }
  peek() { return this.a[0]; }
  pop() {
    const a = this.a; const top = a[0]; const last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < a.length && this.less(l, m)) m = l;
        if (r < a.length && this.less(r, m)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]]; i = m;
      }
    }
    return top;
  }
}
function quantile(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

class Simulator {
  constructor(graph, seed, registry) {
    if (!registry || typeof registry.get !== 'function') throw new Error('A simulator needs a node catalog');
    this.g = graph; this.seed = seed || 7; this.registry = registry;
    // What a node type may use: model time, the run's shared generator and calls along the current edges.
    this.ctx = Object.freeze({
      now: () => this.t,
      after: (d, f) => this.after(d, f),
      random: () => this.rand(),
      lognormal: (sigma) => this.logn(sigma),
      slowFactor: (state) => this.slowF(state),
      callChildren: (node, req, finish) => this.callKids(node, req, finish),
      children: (id) => this.kids(id).slice(),   // the node's current outgoing edges in call order
      callEdge: (edge, req, done) => this.callEdge(edge, req, done),
      routeInfo: (id) => this.routeInfo(id),
      wake: (id) => this.wake(id),               // the owner of the neighbor's state wakes it
      role: (id) => { const n = this.node(id), t = n && this.registry.get(n.type); return t ? t.role : undefined; },
      traffic: (id) => this.traffic(id),         // the source's own traffic generator, seeded by seed|id
      requestId: () => this.nextId++,
      arrive: (node, req) => this.arrive(node, req),   // a client request arrives; returns its single finish
    });
    this.reset();
  }
  // Семейство типа; тип вне каталога, как и до каталога, считается сервисом
  kind(type) { const t = this.registry.get(type); return t ? t.family : 'service'; }
  typeOf(n) { return this.registry.get(n.type) || this.registry.get('service'); }
  // A family's share of the run's reports, or null: tokens, pool, load, awake time and prices in the old units.
  report(n) { const t = this.registry.get(n.type); return t && t.report ? t.report(this.ctx, n, this.R(n.id)) : null; }

  reset() {
    this.t = 0; this.acc = 0; this.t0 = 0;   // t0 — с какого момента копится статистика прогона
    this.rand = mulberry32(this.seed);       // всё, кроме трафика и выборки перцентилей
    this.trafficRand = new Map();            // свой поток трафика у каждого источника: hashStr(seed|id), см. traffic()
    this.statRand = mulberry32(hashStr(this.seed + '|stats'));   // своя выборка перцентилей: сбор статистики не двигает модель
    this.tpotRand = mulberry32(hashStr(this.seed + '|tpot'));    // и у выборки TPOT своя: она не двигает ни модель, ни выборки TTFT и e2e
    this.timers = new Heap();
    this.rt = new Map(); this.ert = new Map();
    this.nextId = 1;
    this.done = []; this.arr = [];
    this.cArr = 0; this.cDone = 0; this.cFail = 0;
    this.hist = []; this.events = [];
    this.nextSec = 1; this.lastSec = 0;     // lastSec — когда закрылась прошлая «секунда»: шагов в ней бывает 100 или 101
    this.adj = null;
    this.tot = { arr: 0, ok: 0, fail: 0, bArr: 0, bOk: 0, bFail: 0, bWait: 0, errs: {} };
    this.resT = { a: [], n: 0 }; this.resE = { a: [], n: 0 }; this.resP = { a: [], n: 0 };   // resP — TPOT, мс на токен
    this.srcs = new Map(); this.nodeCost = new Map(); this.genNodes = new Set(); this.useNodes = new Set(); this.genG = new WeakMap(); this.genW = new WeakMap(); this.useT = 0;
    this.ring = []; this.peak = null;        // пик загрузки пула LLM: {v, by}
    this.plan = []; this.script = [];        // сценарий поломок: что проиграть и что записано
  }

  touch() { this.adj = null; }
  build() { this.adj = callOrder(this.g); }
  node(id) { if (!this.adj) this.build(); return this.adj.byId.get(id); }
  kids(id) { if (!this.adj) this.build(); return this.adj.kids.get(id) || []; }

  R(id) {
    let r = this.rt.get(id);
    if (!r) {
      r = {
        down: false, slow: false, loadingUntil: 0, pausedT: 0, epoch: 0, inflight: 0,
        cIn: 0, cErr: 0, rateIn: 0, rateErr: 0,
        busy: 0, queue: [], bucket: null, lastRefill: 0, cRetry: 0, rateRetry: 0, rr: 0, cEsc: 0, rateEsc: 0,
        active: [], bq: [], nBatch: 0, cache: new Map(), cacheUsed: 0,
        cPrompt: 0, cCached: 0, sPrompt: 0, sCached: 0, cTok: 0, tokRate: 0,
        asleep: false, waking: false, idleFor: 0,
        cost: 0, paidT: 0, slotT: 0, busyAt: null, preT: 0, kvT: 0, dSlot: 0, dPre: 0, dKv: 0, eSlot: 0, ePre: 0, eKv: 0,
        nCalls: 0, tIn: 0, tCached: 0, tOut: 0, nIn: 0, nErr: 0, ti: 0,
        spikeUntil: 0, bust: false, bloat: false,
        cHit: 0, cLook: 0, sHit: 0, sLook: 0,
        hop: 0, nShed: 0, nKvOom: 0, gen: [],   // hop — срочные запросы в сетевом переходе к узлу; nShed — отказы LLM из-за мест и таймауты в её очереди; nKvOom — запросы больше всего KV-пула; gen — вызовы API в работе
      };
      this.rt.set(id, r);
    }
    return r;
  }
  E(id) { let e = this.ert.get(id); if (!e) { e = { c: 0, ce: 0, rate: 0, errRate: 0 }; this.ert.set(id, e); } return e; }

  after(d, f) { this.timers.push(this.t + Math.max(0, d), f); }
  slowF(r) { return r.slow ? 3 : 1; }
  logn(sigma) { return lognormal(sigma, this.rand); }   // логнормальный множитель со средним 1 из общего потока
  traffic(id) {                           // поток трафика источника: не зависит от других источников, тот же id повторяет его
    let rnd = this.trafficRand.get(id);
    if (!rnd) { rnd = mulberry32(hashStr(this.seed + '|' + id)); this.trafficRand.set(id, rnd); }
    return rnd;
  }
  sample(res, v, rnd) {
    res.n++;
    if (res.a.length < RES_CAP) res.a.push(v);
    else { const j = Math.floor((rnd || this.statRand)() * res.n); if (j < RES_CAP) res.a[j] = v; }
  }

  dayMode() { return this.g.nodes.some((n) => this.kind(n.type) === 'source' && n.p.profile === 'day'); }
  hourOfDay() { return hourOfDay(this.t); }

  unhealthy(r) { return r.down || (r.loadingUntil > this.t && !r.waking); }
  // What a router may know of a neighbor. A family with its own capacity answers capacity, load, busy, saturated,
  // demand and sleeps; any other node has room for 1000 requests and is never saturated.
  routeInfo(id) {
    const n = this.node(id); if (!n) return null;
    const type = this.typeOf(n), r = this.R(id), own = type.routeInfo ? type.routeInfo(this.ctx, n, r) : null;
    const capacity = own ? own.capacity : 1000;
    return {
      family: type.family, available: !this.unhealthy(r), capacity,
      load: own ? own.load : r.inflight / capacity, busy: own ? own.busy : null, saturated: own ? own.saturated : false,
      demand: own ? own.demand : r.active.length + r.queue.length + r.hop + Math.min(r.bq.length, capacity),
      sleeps: own ? own.sleeps : false, asleep: r.asleep, waking: r.waking,
    };
  }
  // The current roles of a cascade's exits, for the editor: answered by the node's own type when it has them.
  cascadeRoles(id) { const n = this.node(id), t = n && this.registry.get(n.type); return t && t.cascadeRoles ? t.cascadeRoles(this.ctx, id) : null; }
  // The roles of a primary / standby router's exits, for the editor and check: {primary, standby, active} or null.
  standbyRoles(id) { const n = this.node(id), t = n && this.registry.get(n.type); return t && t.standbyRoles ? t.standbyRoles(this.ctx, n) : null; }
  // A replica's busy slot-seconds since the reset, for the replica windows; null for a node that has no slots.
  busySlotSeconds(id) { const n = this.node(id), c = n && this.report(n); return c && c.pool ? c.pool.busy : null; }

  /* ---------- вызовы ---------- */
  S(id) {
    let s = this.srcs.get(id);
    if (!s) {
      s = {
        arr: 0, ok: 0, fail: 0, errs: {}, cost: 0,
        resT: { a: [], n: 0 }, resE: { a: [], n: 0 }, resP: { a: [], n: 0 },
        statRand: mulberry32(hashStr(this.seed + '|src-stats|' + id)),
        tpotRand: mulberry32(hashStr(this.seed + '|src-tpot|' + id)),
      };
      this.srcs.set(id, s);
    }
    return s;
  }
  M(id) {
    let m = this.nodeCost.get(id);
    if (!m) {
      m = { held: new Map(), stepUse: new Map(), stepCalls: new Map(), use: new Map(), calls: new Map(), bySrc: new Map(), genSet: new Set(), idle: 0, credited: 0 };
      this.nodeCost.set(id, m);
    }
    return m;
  }
  addNodeCost(m, src, amount) {
    if (!amount || src == null) return;
    this.S(src);
    m.bySrc.set(src, (m.bySrc.get(src) || 0) + amount);
  }
  flushUse(now) {
    const dt = now - this.useT;
    if (dt <= 0) return;
    this.useT = now;
    for (const id of this.useNodes) {
      const m = this.nodeCost.get(id), r = this.R(id);
      if (!m || !m.held.size) { this.useNodes.delete(id); continue; }
      let queued = null;
      if (r.queue.length || r.bq.length) {
        queued = new Set();
        for (const q of r.queue) if (q && q.req) queued.add(q.req);
        for (const q of r.bq) if (q && q.req) queued.add(q.req);
      }
      for (const [req, src] of m.held) {
        if (queued && queued.has(req)) continue;
        m.stepUse.set(src, (m.stepUse.get(src) || 0) + dt);
      }
    }
  }
  endUse(id, req) {
    if (!this.useNodes.has(id)) return;
    const m = this.nodeCost.get(id);
    if (!m || !m.held.has(req)) return;
    this.flushUse(this.t);
    m.held.delete(req);
    if (!m.held.size) this.useNodes.delete(id);
  }
  creditGen(id, r) {
    const m = this.M(id);
    let credited = 0;
    for (const j of m.genSet) {
      const wc = j.writeCost || 0, prevW = this.genW.get(j) || 0, dw = wc - prevW;
      if (dw !== 0) {
        this.genW.set(j, wc);
        m.credited += dw;
        credited += dw;
        const src = j.req && j.req.src;
        if (src != null) {
          this.addNodeCost(m, src, dw);
          m.use.set(src, Math.max(0, (m.use.get(src) || 0) + dw));
        }
      }
    }
    const dc = r.cost - m.credited;
    if (!(dc > 0)) {
      for (const j of m.genSet) if (j.gone) m.genSet.delete(j);
      if (!r.gen.length && !m.genSet.size) this.genNodes.delete(id);
      return credited;
    }
    let sumW = 0;
    const deltas = [];
    for (const j of m.genSet) {
      const prev = this.genG.get(j) || 0, d = j.g - prev;
      if (d > 0) {
        this.genG.set(j, j.g);
        const price = j.p && j.p.priceOut != null ? j.p.priceOut : 1;
        const w = d * price;
        if (w > 0) { deltas.push([j.req && j.req.src, w]); sumW += w; }
      }
      if (j.gone) m.genSet.delete(j);
    }
    if (!r.gen.length && !m.genSet.size) this.genNodes.delete(id);
    if (!(sumW > 0)) return credited;
    m.credited = r.cost;
    for (const [src, w] of deltas) {
      if (src == null) continue;
      const share = dc * (w / sumW);
      this.addNodeCost(m, src, share);
      m.use.set(src, (m.use.get(src) || 0) + share);
    }
    return credited + dc;
  }
  creditStep(id, act, m, dc, dt) {
    if (act && act.length) {
      const w = 1 / act.length, part = dc * w;
      for (const src of act) {
        this.addNodeCost(m, src, part);
        m.use.set(src, (m.use.get(src) || 0) + w);
      }
      return;
    }
    let sumW = 0; for (const v of m.stepUse.values()) sumW += v;
    if (sumW > 0) {
      const activeFrac = dt > 0 ? Math.min(1, sumW / dt) : 1, activeCost = dc * activeFrac;
      for (const [src, v] of m.stepUse) {
        if (!(v > 0)) continue;
        this.addNodeCost(m, src, activeCost * (v / sumW));
        m.use.set(src, (m.use.get(src) || 0) + v);
      }
      if (dc > activeCost) m.idle += dc - activeCost;
      return;
    }
    let sumC = 0; for (const v of m.stepCalls.values()) sumC += v;
    if (sumC > 0) {
      for (const [src, v] of m.stepCalls) {
        if (!(v > 0)) continue;
        this.addNodeCost(m, src, dc * (v / sumC));
        m.calls.set(src, (m.calls.get(src) || 0) + v);
      }
      return;
    }
    m.idle += dc;
  }
  call(id, req, done) {
    const n = this.node(id);
    if (!n) { this.after(HOP, () => done(false, 'down')); return; }
    const r = this.R(id); r.cIn++; r.nIn++; r.inflight++;
    const ep = r.epoch, hop = req.batch ? 0 : 1; let closed = false, callOk = false; r.hop += hop;
    const fin = (ok, err) => {
      if (closed) return; closed = true; callOk = !!ok;
      this.endUse(id, req);
      if (r.epoch !== ep) { ok = false; err = 'down'; } else r.inflight--;
      if (!ok) { r.cErr++; r.nErr++; }
      done(ok, err);
    };
    this.after(HOP, () => {
      r.hop -= hop;
      if (req.dead) return fin(false, 'timeout');
      if (r.epoch !== ep || this.unhealthy(r)) return fin(false, 'down');
      const src = req.src, track = src != null && n.p.costHour > 0;
      if (track) { this.flushUse(this.t); this.M(id).held.set(req, src); this.useNodes.add(id); }
      const m = this.M(id), c0 = r.cost, genLen = r.gen.length;
      this.typeOf(n).onRequest(this.ctx, n, r, req, fin);
      if (r.gen.length > genLen) {
        for (let i = genLen; i < r.gen.length; i++) { m.genSet.add(r.gen[i]); this.genG.set(r.gen[i], r.gen[i].g || 0); this.genW.set(r.gen[i], r.gen[i].writeCost || 0); }
        this.genNodes.add(id);
      }
      const dc = r.cost - c0;
      if (dc > 0 && src != null) {
        m.credited = r.cost;
        this.addNodeCost(m, src, dc);
        m.use.set(src, (m.use.get(src) || 0) + dc);
      }
      if (track && (!closed || callOk)) {
        m.stepCalls.set(src, (m.stepCalls.get(src) || 0) + 1);
      }
    });
  }
  callEdge(e, req, cb) {
    this.endUse(e.from, req);
    const er = this.E(e.id); er.c++;
    this.call(e.to, req, (ok, err) => { if (!ok) er.ce++; cb(ok, err); });
  }
  callKids(n, req, done) {
    this.endUse(n.id, req);
    const ks = this.kids(n.id); let i = 0;
    const next = () => {
      if (i >= ks.length) return done(true);
      this.callEdge(ks[i++], req, (ok, err) => (ok ? next() : done(false, err)));
    };
    next();
  }

  // The owner of the node's state wakes it; a type without sleep ignores the command.
  wake(id) { const n = this.node(id), t = n && this.registry.get(n.type); if (t && t.wake) t.wake(this.ctx, n, this.R(id)); }

  /* ---------- трафик ---------- */
  // Запрос клиента пришёл от источника: ядро считает поступление и отдаёт единственное завершение запроса,
  // которое записывает исход, задержки и ошибку источника.
  arrive(n, req) {
    const r = this.R(n.id), batch = req.batch, s = this.S(req.src || n.id);
    r.cIn++; r.nIn++; this.cArr++; this.tot.arr++; s.arr++; if (batch) this.tot.bArr++;
    return (ok, err) => {
      if (req.closed) return; req.closed = true;
      const e2e = this.t - req.t0, ttft = ok ? (req.tft != null ? req.tft : this.t) - req.t0 : null;
      this.cDone++; if (!ok) { this.cFail++; r.cErr++; }
      if (ok) { this.tot.ok++; s.ok++; }
      else { this.tot.fail++; s.fail++; r.nErr++; this.tot.errs[err] = (this.tot.errs[err] || 0) + 1; s.errs[err] = (s.errs[err] || 0) + 1; }
      if (batch) { if (ok) { this.tot.bOk++; this.tot.bWait += e2e; } else this.tot.bFail++; }
      else if (ok) {
        this.sample(this.resT, ttft); this.sample(this.resE, e2e); if (req.tpot != null) this.sample(this.resP, req.tpot, this.tpotRand);
        this.sample(s.resT, ttft, s.statRand); this.sample(s.resE, e2e, s.statRand); if (req.tpot != null) this.sample(s.resP, req.tpot, s.tpotRand);
      }
      this.done.push({ t: this.t, ok, b: batch, err: ok ? null : err, e2e, ttft });
    };
  }

  /* ---------- ход времени ---------- */
  advance(dt, maxSteps) {
    this.acc += dt; let k = 0; const cap = maxSteps || 80;
    while (this.acc >= STEP && k < cap) { this.step(STEP); this.acc -= STEP; k++; }
    if (this.acc > STEP * cap) this.acc = 0;       // не копим долг, если кадр не успевает
  }
  // Шаг: таймеры по времени и порядку вставки, затем плановые события, затем ноды в порядке массива графа.
  // Тип со своим onStep шагает сам. Почасовую цену costHour ядро начисляет каждой ноде ровно один раз за шаг, кроме
  // типов, чьё семейство объявило billsOwnHours и платит за своё время само (LLM: оплата простоя и сна).
  step(dt) {
    const target = this.t + dt;
    while (this.timers.size && this.timers.peek().t <= target) {
      const e = this.timers.pop();
      if (e.t > this.t) { this.flushUse(e.t); this.t = e.t; }
      e.f();
      if (this.genNodes.size) for (const id of this.genNodes) this.creditGen(id, this.R(id));
    }
    this.flushUse(target);
    this.t = target;
    while (this.plan.length && !(this.plan[0].t > this.t)) {   // событие без годного времени выбрасываем, а не держим в голове плана
      const a = this.plan.shift(); if (!isFinite(a.t)) continue;
      if (this.node(a.id) && typeof this[a.m] === 'function') this[a.m](a.id, a.a);
    }
    for (const n of this.g.nodes) {
      const r = this.R(n.id), type = this.registry.get(n.type), p = n.p;
      const m = this.M(n.id), act = r.active.length ? r.active.map((j) => j.req && j.req.src).filter((s) => s != null) : null;
      if (type && type.onStep) type.onStep(this.ctx, n, r, dt);
      if (this.genNodes.has(n.id)) this.creditGen(n.id, r);
      if (!(type && type.billsOwnHours) && p.costHour > 0) r.cost += p.costHour / 3600 * dt;
      const stepCost = r.cost - m.credited;
      if (stepCost > 0) { m.credited = r.cost; this.creditStep(n.id, act, m, stepCost, dt); }
      m.stepUse.clear(); m.stepCalls.clear();
    }
    if (this.t >= this.nextSec) { this.second(); this.nextSec += 1; }
  }
  second() {
    const sm = (o, v) => (o === 0 ? v : o * 0.5 + v * 0.5);
    for (const r of this.rt.values()) {
      r.rateIn = sm(r.rateIn, r.cIn); r.rateErr = sm(r.rateErr, r.cErr); r.rateRetry = sm(r.rateRetry, r.cRetry); r.rateEsc = sm(r.rateEsc, r.cEsc);
      r.tokRate = sm(r.tokRate, r.cTok);
      r.sPrompt = r.sPrompt * 0.8 + r.cPrompt; r.sCached = r.sCached * 0.8 + r.cCached;
      r.sLook = r.sLook * 0.8 + r.cLook; r.sHit = r.sHit * 0.8 + r.cHit;
      r.cIn = r.cErr = r.cRetry = r.cEsc = r.cTok = r.cPrompt = r.cCached = r.cLook = r.cHit = 0;
    }
    for (const e of this.ert.values()) { e.rate = sm(e.rate, e.c); e.errRate = sm(e.errRate, e.ce); e.c = e.ce = 0; }
    let sl = 0, sc = 0, pr = 0, pc = 0, kv = 0, kc = 0; const el = Math.max(1e-9, this.t - this.lastSec); this.lastSec = this.t;
    for (const n of this.g.nodes) {
      const type = this.registry.get(n.type);
      if (!type || !type.onSecond) continue;
      // A node with slots returns its share of the pool's load for the second, taken before its counters clear.
      const c = type.onSecond(this.ctx, n, this.R(n.id));
      if (c) { sl += c.busy; sc += c.slots; pr += c.prefill; pc += c.prefillCap; kv += c.kv || 0; kc += c.kvCap || 0; }
    }
    if (sc > 0) {
      // Three shares of the second: decode slots, prefill and the KV reserved by active requests. Without a KV pool
      // anywhere in the pool the third share stays 0 and never wins the peak.
      this.ring.push([sl / sc / el, pr / pc / el, kc > 0 ? kv / kc / el : 0]); if (this.ring.length > 60) this.ring.shift();
      if (this.ring.length >= 20) {
        let a = 0, b = 0, k = 0; for (const x of this.ring) { a += x[0]; b += x[1]; k += x[2]; }
        a /= this.ring.length; b /= this.ring.length; k /= this.ring.length;
        const v = Math.max(a, b, k); if (!this.peak || v > this.peak.v) this.peak = { v, by: k > a && k > b ? 'kv' : b > a ? 'pre' : 'slot', t: this.t };
      }
    }
    const cut = this.t - WINDOW; let i = 0; while (i < this.done.length && this.done[i].t < cut) i++;
    if (i) this.done.splice(0, i);
    this.arr.push(this.cArr); if (this.arr.length > WINDOW) this.arr.shift();
    const s = this.snapshot();
    this.hist.push({ t: this.t, rps: this.cArr, ttft95: s.ttft95, failShare: this.cDone ? this.cFail / this.cDone : 0 });
    if (this.hist.length > 3000) this.hist.shift();
    this.cArr = this.cDone = this.cFail = 0;
  }
  snapshot() {                             // живые метрики за последние 10 с
    const d = this.done; const errs = {}; const tt = [], ee = []; let ok = 0;
    for (const x of d) { if (x.ok) { ok++; if (!x.b) { tt.push(x.ttft); ee.push(x.e2e); } } else errs[x.err] = (errs[x.err] || 0) + 1; }
    tt.sort((a, b) => a - b); ee.sort((a, b) => a - b);
    let tok = 0, sP = 0, sC = 0;
    for (const n of this.g.nodes) { const c = this.report(n); if (c && c.tokens) { tok += c.tokens.rate; sP += c.tokens.prompt; sC += c.tokens.cached; } }
    const arrN = this.arr.length;
    return {
      n: d.length, ok, okShare: d.length ? ok / d.length : null, errs,
      ttft50: quantile(tt, 0.5), ttft95: quantile(tt, 0.95), e2e50: quantile(ee, 0.5), e2e95: quantile(ee, 0.95),
      rps: arrN ? this.arr.reduce((a, b) => a + b, 0) / arrN : 0, tok, hit: sP > 0 ? sC / sP : null,
    };
  }
  summary(threshold, full) {               // итоги прогона с момента сброса; full — с перцентилями
    const T = this.t - this.t0, hours = T / 3600, tot = this.tot;
    let cost = 0, llmCost = 0, paid = 0, slotW = 0, preW = 0, kvW = 0, capS = 0, capP = 0, capK = 0, chunkedPre = 0, nLlm = 0, nOwn = 0, ownIdle = 0;
    let calls = 0, tIn = 0, tCached = 0, tOut = 0, allIn = 0, allCached = 0, allOut = 0, api = null, apiName = null, nApi = 0, shed = 0, poolKvOom = 0;
    for (const n of this.g.nodes) {
      const r = this.R(n.id), c = this.report(n); cost += r.cost;
      if (!c) continue;
      const pool = c.pool;
      if (pool) {                          // a node of the pool: paid time, busy slot-seconds and prefill in its own units
        nLlm++; llmCost += pool.cost; paid += pool.paid;
        slotW += pool.busy; capS += pool.slots; preW += pool.prefill; capP += pool.prefillCap; kvW += pool.kv || 0; capK += pool.kvCap || 0;
        if (pool.chunked) chunkedPre += pool.prefillCap;
        calls += pool.calls; tIn += pool.tIn; tCached += pool.tCached; tOut += pool.tOut; shed += pool.shed; poolKvOom += pool.kvOom || 0;
        if (pool.own) { nOwn++; ownIdle += 1 - (c.load ? Math.min(1, c.load.v) : 0); }
      }
      if (c.prices) { nApi++; if (!api) { api = c.prices; apiName = n.name; } }   // цены берём у первого внешнего API на схеме
      if (c.tokens) { allIn += c.tokens.tIn; allCached += c.tokens.tCached; allOut += c.tokens.tOut; }
    }
    const slot = capS > 0 ? slotW / capS : null, pre = capP > 0 ? preW / capP : null;
    // The third share: the KV the pool's active requests reserved, out of the KV its nodes carry. A pool whose nodes
    // have no KV cache (cacheK = 0) has no KV capacity and no KV share.
    const kv = capK > 0 ? kvW / capK : null;
    const util = slot == null ? null : Math.max(slot, pre, kv || 0);
    // Which resource held the pool back: the same bindOf rule used by each node and card, using the capacity-weighted
    // majority setting for chunked prefill across the pool.
    const chunked = capP > 0 && chunkedPre >= capP * 0.5;
    const poolBind = util == null ? null : bindOf(slot, pre, kv, chunked);
    const srt = (res) => (full === false ? [] : res.a.slice().sort((a, b) => a - b)), tt = srt(this.resT), ee = srt(this.resE), pp = srt(this.resP);
    const done = tot.ok + tot.fail, perHour = hours > 0 ? cost / hours : null;
    const peak = this.peak ? this.peak.v : util, thr = Math.max(1, threshold || 75) / 100;
    // Requests larger than one node's whole KV pool (kv_oom) fail on any number of nodes and never load the pool. When
    // nothing succeeds or they exceed 0.5 % of arrivals (kvUnfit), KV memory holds the pool back and the load says
    // nothing about the nodes needed: no number when nothing succeeds or the peak stays under 5 %, else a lower bound.
    // The pool's own kv_oom rejections count too: a failover to an external API hides them from the clients, yet the
    // pool still serves nothing that does not fit. kvUnfit appears in the summary only when true, so the output of
    // every other run keeps its shape.
    const kvOom = tot.errs.kv_oom || 0;
    const kvUnfit = (kvOom > 0 && (tot.ok === 0 || kvOom > 0.005 * tot.arr))
      || (poolKvOom > 0 && (calls === 0 || poolKvOom > 0.005 * (calls + poolKvOom)));
    const bind = kvUnfit && poolBind != null && !(util >= 0.95) ? 'kv' : poolBind;
    // пул упёрся в потолок: загрузка не выше 100 %, а лишний спрос ушёл в отказы и таймауты. Тогда из загрузки видна только нижняя граница
    const nodes = nLlm && peak != null && !(kvUnfit && (tot.ok === 0 || peak < 0.05)) ? Math.max(1, Math.ceil(nLlm * Math.min(1, peak) / thr - 1e-6)) : null;
    // saturated: the pool itself ran out of room, apart from requests too large for any node. It is reported next to
    // kvUnfit only: without kvUnfit it equals needAtLeast.
    const saturated = nodes != null && (peak >= 0.95 || shed > 0.005 * tot.arr), capped = saturated || (nodes != null && kvUnfit);
    // с какой загрузки свой пул дешевле API: оценка по пулу в среднем, не по отдельной ноде.
    // Вызов через API — те же токены, что прошли через свои ноды, с той же долей из кэша по ценам первого API на схеме
    let even = null;
    if (api && !(api.priceCacheWrite > 0 && api.cacheTtl > 0) && calls > 0 && util > 0 && paid > 0) {
      const apiCall = (tIn * api.priceIn + tCached * api.priceCached + tOut * api.priceOut) / 1e6 / calls;
      const fullPerHour = calls / (paid / 3600) / util, nodeHour = llmCost / (paid / 3600);
      if (apiCall > 0 && fullPerHour > 0) even = { u: nodeHour / (fullPerHour * apiCall), apiCall, ownCall: llmCost / calls, apiName, nApi };
    }
    const srcNodes = this.g.nodes.filter((n) => this.kind(n.type) === 'source');
    for (const n of srcNodes) this.S(n.id);
    const costBySrc = new Map();
    for (const n of this.g.nodes) {
      const m = this.nodeCost.get(n.id);
      if (m) for (const [id, v] of m.bySrc) costBySrc.set(id, (costBySrc.get(id) || 0) + v);
    }
    let reachMap = null;
    const reachOf = (targetId) => {
      if (!reachMap) {
        reachMap = new Map();
        for (const sNode of srcNodes) {
          const seen = new Set([sNode.id]), q = [sNode.id];
          while (q.length) {
            const cur = q.pop();
            if (!reachMap.has(cur)) reachMap.set(cur, []);
            reachMap.get(cur).push(sNode.id);
            for (const e of this.kids(cur)) if (!seen.has(e.to)) { seen.add(e.to); q.push(e.to); }
          }
        }
      }
      return reachMap.get(targetId) || [];
    };
    const distribute = (amount, weights) => {
      let sum = 0; for (const [, w] of weights) sum += w;
      if (!(sum > 0)) return false;
      for (const [id, w] of weights) if (w > 0) costBySrc.set(id, (costBySrc.get(id) || 0) + amount * (w / sum));
      return true;
    };
    for (const n of this.g.nodes) {
      const m = this.nodeCost.get(n.id);
      if (!m || !(m.idle > 0)) continue;
      if (distribute(m.idle, m.use)) continue;
      if (distribute(m.idle, m.calls)) continue;
      const reach = reachOf(n.id);
      if (distribute(m.idle, reach.map((id) => [id, this.S(id).arr]).filter((x) => x[1] > 0))) continue;
      if (distribute(m.idle, reach.map((id) => [id, 1]))) continue;
      if (distribute(m.idle, [...this.srcs.entries()].map(([id, s]) => [id, s.arr]).filter((x) => x[1] > 0))) continue;
      distribute(m.idle, [...this.srcs.keys()].map((id) => [id, 1]));
    }
    const bySource = {}, singleSrc = this.srcs.size === 1;
    for (const [id, s] of this.srcs) {
      const sDone = s.ok + s.fail, sCost = costBySrc.get(id) || 0;
      const st = singleSrc ? tt : srt(s.resT), se = singleSrc ? ee : srt(s.resE), sp = singleSrc ? pp : srt(s.resP);
      Object.defineProperty(bySource, id, {
        enumerable: true, configurable: true, writable: true,
        value: {
          arr: s.arr, ok: s.ok, fail: s.fail, okShare: sDone ? s.ok / sDone : null,
          ttft50: quantile(st, 0.5), ttft95: quantile(st, 0.95), e2e50: quantile(se, 0.5), e2e95: quantile(se, 0.95),
          tpot50: quantile(sp, 0.5), tpot95: quantile(sp, 0.95), errs: { ...s.errs },
          cost: sCost, perReq: s.ok ? sCost / s.ok : null,
        },
      });
    }
    return {
      T, arr: tot.arr, ok: tot.ok, fail: tot.fail, okShare: done ? tot.ok / done : null,
      cost, perHour, perYear: perHour == null ? null : perHour * 8760,
      perReq: tot.ok ? cost / tot.ok : null, perMTok: allOut > 0 ? cost / allOut * 1e6 : null,   // perReq: все расходы окна / успешные завершения окна
      ttft50: quantile(tt, 0.5), ttft95: quantile(tt, 0.95), e2e50: quantile(ee, 0.5), e2e95: quantile(ee, 0.95),
      tpot50: quantile(pp, 0.5), tpot95: quantile(pp, 0.95),   // мс на токен: среднее по ответу, перцентиль по запросам
      tokPerSec: T > 0 ? allOut / T : null, errs: { ...tot.errs },
      util, bind, peak, peakBy: this.peak ? this.peak.by : null,
      nLlm, need: nodes, needAtLeast: capped, shed, ...(kvUnfit ? { kvUnfit, saturated } : {}),
      hit: allIn + allCached > 0 ? allCached / (allIn + allCached) : null, tokOut: allOut,
      nOwn, ownIdleDay: ownIdle * 24, even,
      bArr: tot.bArr, bOk: tot.bOk, bFail: tot.bFail, bWait: tot.bOk ? tot.bWait / tot.bOk : null,
      bySource,
    };
  }

  resetStats() {                           // выбросить разогрев: статистика прогона копится заново
    this.t0 = this.t; this.useT = this.t;
    this.tot = { arr: 0, ok: 0, fail: 0, bArr: 0, bOk: 0, bFail: 0, bWait: 0, errs: {} };
    this.resT = { a: [], n: 0 }; this.resE = { a: [], n: 0 }; this.resP = { a: [], n: 0 }; this.ring = []; this.peak = null;
    const live = new Set(this.g.nodes.map((n) => n.id));
    for (const [id, s] of this.srcs) {
      if (!live.has(id)) { this.srcs.delete(id); continue; }
      s.arr = s.ok = s.fail = s.cost = 0; s.errs = {}; s.resT = { a: [], n: 0 }; s.resE = { a: [], n: 0 }; s.resP = { a: [], n: 0 };
    }
    for (const m of this.nodeCost.values()) { m.stepUse.clear(); m.stepCalls.clear(); m.use.clear(); m.calls.clear(); m.bySrc.clear(); m.idle = 0; m.credited = 0; }
    for (const r of this.rt.values()) { r.cost = r.paidT = r.slotT = r.preT = r.kvT = r.nCalls = r.tIn = r.tCached = r.tOut = r.nIn = r.nErr = r.nShed = r.nKvOom = 0; r.busyAt = this.t; }
  }
  nodeReport() {                           // итоги прогона по каждому узлу
    const T = Math.max(1e-9, this.t - this.t0);
    return this.g.nodes.map((n) => {
      const r = this.R(n.id), c = this.report(n), l = (c && c.load) || null, tok = r.tIn + r.tCached;
      return {
        id: n.id, name: n.name, type: n.type, rps: r.nIn / T, errShare: r.nIn ? r.nErr / r.nIn : 0, cost: r.cost,
        load: l ? l.v : null, slot: l ? l.slot : null, prefill: l ? l.pre : null, bind: l ? l.by : null,
        hit: tok > 0 ? r.tCached / tok : null, awake: c && c.awake != null ? c.awake / T : null,
      };
    });
  }

  /* ---------- поломки (записываются в сценарий) ---------- */
  log(name, en = '', ru = en) {
    this.events.push({ t: this.t, get text() { return name + simText(en, ru); } });
    if (this.events.length > 60) this.events.shift();
  }
  rec(m, id, a) { this.script.push({ t: this.t, m, id, a }); }
  kill(id) {
    const n = this.node(id); if (!n) return; const r = this.R(id); this.rec('kill', id);
    this.flushUse(this.t);
    r.down = true; r.epoch++; r.inflight = 0; r.nBatch = 0; r.asleep = false; r.waking = false;
    const type = this.registry.get(n.type);
    if (type && type.onKill) type.onKill(this.ctx, n, r);   // до очистки работ: внешний API и сервисы учитывают занятость по момент падения
    if (this.genNodes.has(id)) this.creditGen(id, r);
    const m = this.nodeCost.get(id); if (m) { m.held.clear(); m.genSet.clear(); this.useNodes.delete(id); this.genNodes.delete(id); }
    r.busy = 0;
    const jobs = r.active.concat(r.queue, r.bq, r.gen); r.active = []; r.queue = []; r.bq = []; r.gen = [];
    r.cache.clear(); r.cacheUsed = 0; r.bucket = null; r.loadingUntil = 0; r.sPrompt = r.sCached = r.cPrompt = r.cCached = 0;
    for (const j of jobs) j.fin(false, 'down');
    const source = this.kind(n.type) === 'source';
    this.log(n.name, source ? ': traffic stopped' : ' went down', source ? ': трафик выключен' : ' упал');
  }
  restore(id) {
    const n = this.node(id); if (!n) return; const r = this.R(id); this.rec('restore', id);
    r.down = false; r.idleFor = 0;
    const type = this.registry.get(n.type);
    if (type && type.onRestore) type.onRestore(this.ctx, n, r);   // a model loads again after a restore
    const source = this.kind(n.type) === 'source';
    this.log(n.name, source ? ': traffic started' : ' restored', source ? ': трафик включён' : ' поднят');
  }
  setSlow(id, v) { const n = this.node(id); if (!n) return; this.rec('setSlow', id, v); this.R(id).slow = v; this.log(n.name, v ? ' slowed to one-third speed' : ': normal speed restored', v ? ' замедлен ×3' : ': скорость вернулась'); }
  flush(id) { const n = this.node(id); if (!n) return; this.rec('flush', id); const r = this.R(id); r.cache.clear(); r.cacheUsed = 0; this.log(n.name, ': cache cleared', ': кэш сброшен'); }
  spike(id, sec) { const n = this.node(id); if (!n) return; this.rec('spike', id, sec); this.R(id).spikeUntil = this.t + sec; this.log(n.name, ': traffic tripled', ': всплеск ×3'); }
  flag(id, a) {                            // антипаттерны клиента: a = [ключ, значение]
    const n = this.node(id); if (!n) return; this.rec('flag', id, a); this.R(id)[a[0]] = !!a[1];
    const bust = a[0] === 'bust';
    const en = bust ? 'timestamp at the start of the prompt' : 'all scenarios in the prompt';
    const ru = bust ? 'метка времени в начале промпта' : 'все сценарии в промпте';
    this.log(n.name + ': ', en + (a[1] ? '' : ' removed'), ru + (a[1] ? '' : ' — убрано'));
  }
}

const createSimulator = (graph, seed, registry) => new Simulator(graph, seed, registry);

module.exports = { Simulator, createSimulator, callOrder, STEP, HOUR, DAY };
