'use strict';
// How the editor's views write numbers, money, time and text in the current language. refresh() follows a language
// switch. setText and setHTML touch the page only when the text changes.
const i18n = require('./locale.js');
const { toDisplay } = require('../metrics/catalog.js');

const tr = (en, ru) => i18n.t(en, ru);
const message = (en, ru, ...values) => tr(en, ru).replace(/\{(\d+)\}/g, (_, i) => values[i]);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let locale, nf;
function refresh() {
  locale = i18n.lang === 'ru' ? 'ru-RU' : 'en-US';
  nf = [0, 1, 2].map((d) => new Intl.NumberFormat(locale, { minimumFractionDigits: d, maximumFractionDigits: d }));
}
refresh();

const fixed = (v, digits) => nf[digits].format(v);
const num = (v) => nf[0].format(v);
const rate = (v) => (v >= 100 ? nf[0].format(v) : nf[1].format(v));
const secs = (v) => (v == null ? '—' : v < 10 ? nf[2].format(v) : v < 100 ? nf[1].format(v) : nf[0].format(v));
const percent = (v) => num(v) + tr('%', ' %');
const pct = (v) => (v == null ? '—' : percent(v * 100));
// A run metric from the summary: the catalog converts it to its display unit, f formats the number.
const metric = (k, v, f) => { const d = toDisplay(k, v); return d == null ? '—' : f(d); };
const metricPct = (k, v) => metric(k, v, percent);
const usd = (v) => {
  if (v == null || !isFinite(v)) return '—';
  const a = Math.abs(v), sg = v < 0 ? '−' : '';
  if (a >= 1e6) return sg + '$' + nf[1].format(a / 1e6) + tr('M', ' млн');
  if (a >= 1e4) return sg + '$' + nf[0].format(a / 1e3) + tr('K', ' тыс.');
  if (a >= 100) return sg + '$' + nf[0].format(a);
  if (a >= 1) return sg + '$' + nf[2].format(a);
  return sg + '$' + a.toLocaleString(locale, { maximumSignificantDigits: 2 });
};
const dot = (t) => (t.endsWith('.') ? t : t + '.');
const clock = (t) => { t += 1e-6; return Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0'); };
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function setText(el, s) { if (el && el.textContent !== s) el.textContent = s; }
function setHTML(el, h) { if (el && el.innerHTML !== h) el.innerHTML = h; }

module.exports = { tr, message, esc, refresh, fixed, num, rate, secs, percent, pct, metric, metricPct, usd, dot, clock, cut, setText, setHTML };
