'use strict';
// The run's random numbers: a seeded 32-bit generator, the string hash that seeds the separate streams and picks
// a stable exit for a prefix or a session, and the distributions drawn from a given generator.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return h >>> 0;
}

// A lognormal factor with mean 1 from two numbers of rnd.
function lognormal(sigma, rnd) {
  const u = Math.max(1e-9, rnd()), v = rnd();
  return Math.exp(sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) - sigma * sigma / 2);
}
// A Poisson count with mean m; reads rnd once per count and once more, and nothing for m <= 0.
function poisson(m, rnd) {
  if (m <= 0) return 0;
  const L = Math.exp(-m); let k = 0, p = 1;
  do { k++; p *= rnd(); } while (p > L);
  return k - 1;
}

module.exports = Object.freeze({ mulberry32, hashStr, lognormal, poisson });
