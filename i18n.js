'use strict';
// The language of shared text. Node takes DRYLAY_LANG once; the editor picks and changes it through ui/locale.js.
const listeners = [];
let lang = typeof process !== 'undefined' && process.env && process.env.DRYLAY_LANG === 'ru' ? 'ru' : 'en';
module.exports = {
  get lang() { return lang; },
  t: (en, ru) => lang === 'ru' ? ru : en,
  set(value) {
    lang = value === 'ru' ? 'ru' : 'en';
    for (const listener of listeners) listener(lang);
  },
  // Tables built from localized text at load time rebuild themselves here.
  onChange(listener) { listeners.push(listener); },
};
