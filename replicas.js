/* Сверка загрузки LLM-реплик с мониторингом по последовательным окнам. Только для CLI (backtest, case check).
   Нагрузка реплики в окне — среднее число запросов в работе: занятые слото-секунды, делённые на длину окна. */
'use strict';

// Ошибка во входных данных: CLI показывает текст как есть.
const { t } = require('./i18n.js');
class ReplicaInputError extends Error {}
const bad = (msg) => { throw new ReplicaInputError('replicas: ' + msg); };
const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

// raw — объект replicas из файла наблюдений; replicaIds — Set id LLM-реплик сценария; step — шаг симуляции, с.
// Возвращает { intervalSeconds, intervalSteps, ids, windows }: ids — реплики, названные хоть в одном окне,
// windows[i] — массив пар [id, факт] в порядке файла.
function parseReplicas(raw, replicaIds, step) {
  if (!isPlainObject(raw)) bad(t('expected an object with intervalSeconds and windows', 'нужен объект { intervalSeconds, windows }'));
  const sec = raw.intervalSeconds;
  if (typeof sec !== 'number' || !Number.isFinite(sec) || !(sec > 0)) bad(t(`intervalSeconds must be positive, in seconds. Got ${JSON.stringify(sec)}`, `intervalSeconds должно быть положительным числом секунд, а не ${JSON.stringify(sec)}`));
  const steps = Math.round(sec / step);
  if (steps < 1 || Math.abs(steps * step - sec) > 1e-9 * Math.max(1, sec)) bad(t(`intervalSeconds = ${sec}: the window must be a multiple of the simulation step (${step} s)`, `intervalSeconds = ${sec}: длина окна должна быть кратна шагу модели ${step} с`));
  if (!Array.isArray(raw.windows)) bad(t('expected a windows array with one object per interval, mapping replica IDs to mean active request counts', 'нужен массив windows: по окну на интервал, окно — { "id реплики": среднее число запросов в работе }'));
  if (!raw.windows.length) bad(t('windows must contain at least one interval', 'окон нет: в windows нужно хотя бы одно окно'));
  if (!Number.isSafeInteger(steps * raw.windows.length)) bad(t(`measurement duration (${sec} × ${raw.windows.length} s) is too large`, `длина замера ${sec} × ${raw.windows.length} с слишком велика`));
  const ids = [], seen = new Set();
  const windows = raw.windows.map((w, i) => {
    const where = t(`window ${i + 1}`, `окно ${i + 1}`);
    if (!isPlainObject(w)) bad(t(`${where}: expected an object mapping replica IDs to load values`, `${where}: нужен объект { "id реплики": нагрузка }`));
    const keys = Object.keys(w);
    if (!keys.length) bad(t(`${where} is empty. Specify at least one replica`, `${where} пустое: укажите хотя бы одну реплику`));
    return keys.map((id) => {
      if (!replicaIds.has(id)) {
        const available = [...replicaIds].map((x) => t(`"${x}"`, `«${x}»`)).join(', ');
        bad(t(`${where}: unknown LLM replica "${id}". Available replicas: ${available}`,
          `${where}: в сценарии нет LLM-реплики «${id}». Есть: ${available}`));
      }
      const v = w[id];
      if (typeof v !== 'number' || !Number.isFinite(v)) bad(t(`${where}, "${id}": expected a numeric load, got ${JSON.stringify(v)}`, `${where}, «${id}»: нагрузка должна быть числом, а не ${JSON.stringify(v)}`));
      if (v < 0) bad(t(`${where}, "${id}": load ${v} is negative`, `${where}, «${id}»: нагрузка ${v} отрицательная`));
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
      return [id, v];
    });
  });
  return { intervalSeconds: sec, intervalSteps: steps, ids, windows };
}

// Счётчик окон одного прогона: busySeconds(id) — накопленные занятые слото-секунды реплики.
// snap() в конце каждого окна запоминает среднее число запросов в работе по каждой реплике из ids.
function windowMeter(ids, intervalSeconds, busySeconds) {
  let prev = ids.map(busySeconds);
  const windows = [];
  return {
    snap() {
      const now = ids.map(busySeconds);
      windows.push(now.map((v, j) => (v - prev[j]) / intervalSeconds));
      prev = now;
    },
    windows,
  };
}

// perSeed[seed][window][j] → среднее по seed: [window][j].
function meanWindows(perSeed) {
  const n = perSeed.length, out = perSeed[0].map((w) => w.map(() => 0));
  for (const run of perSeed) run.forEach((w, i) => w.forEach((v, j) => { out[i][j] += v / n; }));
  return out;
}

// Пороги сверки, как у общих метрик: до 15 % — сходится, до 30 % — осторожно.
const LIMITS = [0.15, 0.3];
// Занятые слото-секунды копятся шагами по 0,01 с, и сумма отличается от точной на ~1e-12. Ошибка,
// отличающаяся от порога меньше чем на 1e-9, считается равной порогу: иначе ровно 15 % выпадало бы за порог.
const snap = (x) => { for (const l of LIMITS) if (Math.abs(x - l) <= 1e-9) return l; return x; };
// Наибольшая ошибка без разворота массива в аргументы: окон может быть сколько угодно.
const worstScore = (windows) => windows.reduce((m, w) => Math.max(m, w.score), 0);
// Факт против средней модели по каждому окну. error — сумма модулей разниц на сумму факта; при нулевом
// факте процентов нет: окно сходится, только если и модель простаивает. score — величина для порогов.
function compareWindows(rep, mean) {
  const col = new Map(rep.ids.map((id, j) => [id, j]));
  return rep.windows.map((pairs, i) => {
    const rows = pairs.map(([id, fact]) => { const model = mean[i][col.get(id)]; return { id, fact, model, diff: model - fact }; });
    const top = rows.reduce((m, r) => Math.max(m, Math.abs(r.diff)), 0);
    const worst = rows.filter((r) => Math.abs(r.diff) >= top - 1e-9).map((r) => r.id);
    // Масштаб сокращается в отношении и защищает суммы больших наблюдений от переполнения.
    const scale = rows.reduce((m, r) => Math.max(m, r.fact), 0);
    let error = null;
    if (scale > 0) {
      const absSum = rows.reduce((s, r) => s + Math.abs(r.diff) / scale, 0);
      const factSum = rows.reduce((s, r) => s + r.fact / scale, 0);
      error = snap(absSum / factSum);
    }
    const idle = scale === 0 && top > 0;
    const score = error != null ? error : idle ? Infinity : 0;
    return { index: i + 1, start: i * rep.intervalSeconds, end: (i + 1) * rep.intervalSeconds, rows, worst, error, idle, score, ok: score <= LIMITS[0] };
  });
}

module.exports = { ReplicaInputError, LIMITS, parseReplicas, windowMeter, meanWindows, compareWindows, worstScore };
