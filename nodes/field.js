'use strict';
// One parameter of a node type. A label is [English, Russian] or one string for both; the editor and the CLI pick
// the language when they show it. The other options: min, max, options [[value, label]], bool, g (a group heading),
// showIf(p) and rebuild (the inspector redraws the form after a change).
module.exports = (k, label, def, o = {}) => ({ k, label, def, ...o });
