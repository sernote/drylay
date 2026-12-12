'use strict';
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

module.exports = { windowMeter };
