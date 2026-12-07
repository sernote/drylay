'use strict';
// The editor's language: from the URL, from the choice kept for a page opened from disk, or the stored one.
// The entry point loads this module first, so shared tables are localized before the first render.
const i18n = require('../i18n.js');

// Capture the English shell before its first render, including accessible names.
const labels = [];
for (const attr of [null, 'title', 'aria-label']) {
  const key = attr ? 'data-ru-' + attr : 'data-ru';
  for (const el of document.querySelectorAll('[' + key + ']')) {
    labels.push({ el, attr, en: attr ? el.getAttribute(attr) : el.textContent, ru: el.getAttribute(key) });
  }
}
function set(value) {
  i18n.set(value);
  document.documentElement.lang = i18n.lang;
  for (const label of labels) {
    if (label.attr) label.el.setAttribute(label.attr, label[i18n.lang]);
    else label.el.textContent = label[i18n.lang];
  }
}
let saved;
try { saved = localStorage.getItem('drylay.lang'); } catch { /* Private window. */ }
const requested = new URL(location.href).searchParams.get('lang');
const fileChoice = location.protocol === 'file:' && history.state?.drylayLang;
const browserLang = /^ru\b/i.test((typeof navigator !== 'undefined' && navigator.language) || '') ? 'ru' : 'en';
set(fileChoice || (['en', 'ru'].includes(requested) ? requested : saved || browserLang));

module.exports = { get lang() { return i18n.lang; }, t: i18n.t, set };
