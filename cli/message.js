'use strict';
// CLI text and input errors. The English template is the catalog key; cli.ru.json holds the Russian ones.
const locale = require('../i18n.js');
const russian = locale.lang === 'ru' ? require('../cli.ru.json') : {};

// Format only the message template. Substituted values may contain any user text.
function msg(english, ...args) {
  const template = locale.t(english, russian[english] || english);
  return args.length ? template.replace(/\{(\d+)\}/g, (_, i) => args[i]) : template;
}

// An input or argument error: the CLI prints it and exits with code 2. A machine answer to the same error, if any, goes
// to standard output. info names the error for a machine answer: {code, field?}; without it the error is unnamed.
class Fail extends Error {
  constructor(text, stdout, info) { super(text); this.stdout = stdout; this.info = info || null; }
}
const die = (text, info) => { throw new Fail(text, undefined, info); };

module.exports = { msg, Fail, die, russian };
