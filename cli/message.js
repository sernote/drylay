'use strict';
// CLI text and input errors. The English template is the catalog key; cli.ru.json holds the Russian ones.
const locale = require('../i18n.js');
const { program, CHECKOUT } = require('./program.js');
const russian = locale.lang === 'ru' ? require('../cli.ru.json') : {};

// Format only the message template. Substituted values may contain any user text. A template names the CLI as
// node cli.js; the text names it as this process was run (cli/program.js).
function msg(english, ...args) {
  const template = locale.t(english, russian[english] || english);
  const fill = (part) => (args.length ? part.replace(/\{(\d+)\}/g, (_, i) => args[i]) : part);
  return template.includes(CHECKOUT) ? template.split(CHECKOUT).map(fill).join(program()) : fill(template);
}

// An input or argument error: the CLI prints it and exits with code 2. A machine answer to the same error, if any, goes
// to standard output. info names the error for a machine answer: {code, field?}; without it the error is unnamed.
class Fail extends Error {
  constructor(text, stdout, info) { super(text); this.stdout = stdout; this.info = info || null; }
}
const die = (text, info) => { throw new Fail(text, undefined, info); };

module.exports = { msg, Fail, die, russian };
