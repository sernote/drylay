'use strict';
// How the CLI prints numbers in its tables and claims. Pure functions on display values: the caller scales shares to
// percent and adds units and words.

// A relative difference below this is floating-point noise, not a change.
const NOISE = 1e-9;
// The most decimals a small value or a disagreeing pair may add.
const EXTRA = 3;

// toFixed without negative zero. A nonzero value that would print as zero keeps two significant digits instead.
function fixed(v, digits) {
  const s = v.toFixed(digits);
  if (v !== 0 && Number(s) === 0) return v.toFixed(Math.min(20, 1 - Math.floor(Math.log10(Math.abs(v)))));
  return Number(s) === 0 ? s.replace(/^-/, '') : s;
}

// Values A and B of one row with the same number of decimals, enough (up to EXTRA more than digits) for the change a
// reader computes from the printed values to agree with the change of the unrounded values.
function pair(a, b, digits) {
  const agrees = (sa, sb) => {
    if (!a || !Number(sa)) return true;
    const d = b / a - 1;
    return Math.abs(Number(sb) / Number(sa) - 1 - d) <= 0.005 + 0.01 * Math.abs(d);
  };
  for (let n = digits; ; n++) {
    const sa = fixed(a, n), sb = fixed(b, n);
    if (n >= digits + EXTRA || agrees(sa, sb)) return [sa, sb];
  }
}

// Decimals that show one significant digit of a small positive x.
const firstDigit = (x) => Math.max(1, -Math.floor(Math.log10(Number(x.toPrecision(1)))));

// Relative change B vs. A, given as a fraction, in percent with one decimal. Noise prints as 0.0 %. A change that would
// round to 0.0 % keeps one significant digit (+0.04 %), and -100.0 % means B is zero: a nonzero B that would round to
// it shows one significant digit of what remains (-99.996 %).
function change(d) {
  if (d == null || !Number.isFinite(d)) return '—';
  if (Math.abs(d) < NOISE) return '0.0 %';
  const p = d * 100, rest = 100 + p;
  let s = p.toFixed(1);
  if (Number(s) === 0) s = p.toFixed(firstDigit(Math.abs(p)));
  else if (Number(s) === -100) s = rest < NOISE * 100 ? '-100.0' : p.toFixed(firstDigit(rest));
  return (d > 0 ? '+' : '') + s + ' %';
}

// A claim value or threshold: at most `digits` decimals with trailing zeros removed. A small value stays visible.
const short = (v, digits) => String(Number(fixed(v, digits)));

module.exports = { fixed, pair, change, short };
