'use strict';
// The editor's keyboard shortcuts: which action a key press asks for, and the list the shortcuts dialog and the button
// titles show. A letter is matched by its key and by its physical key, so the shortcuts work on a Russian layout. The page
// decides when a key is the editor's: never inside a text field or an open dialog.
const { t } = require('../i18n.js');

const isZ = (ev) => ev.code === 'KeyZ' || /^[zя]$/i.test(ev.key);
const isY = (ev) => ev.code === 'KeyY' || /^[yн]$/i.test(ev.key);
const isD = (ev) => ev.code === 'KeyD' || /^[dв]$/i.test(ev.key);

// ev: a keydown event or its fields. → 'run' | 'undo' | 'redo' | 'delete' | 'duplicate' | 'escape' | 'help' | null.
// Cmd+Y is left to the browser, where it opens the history on a Mac.
function shortcutOf(ev) {
  const mod = ev.ctrlKey || ev.metaKey;
  if (ev.altKey) return null;
  if (mod && isZ(ev)) return ev.shiftKey ? 'redo' : 'undo';
  if (ev.ctrlKey && !ev.metaKey && !ev.shiftKey && isY(ev)) return 'redo';
  if (mod && !ev.shiftKey && isD(ev)) return 'duplicate';
  if (mod) return null;
  if (ev.key === ' ') return 'run';
  if (ev.key === 'Delete' || ev.key === 'Backspace') return 'delete';
  if (ev.key === 'Escape') return 'escape';
  if (ev.key === '?') return 'help';
  return null;
}

// The keys of an action as the platform writes them, in the current language.
function keysOf(action, mac) {
  const or = (list) => list.join(t(' or ', ' или '));
  switch (action) {
    case 'run': return t('Space', 'Пробел');
    case 'undo': return mac ? '⌘Z' : 'Ctrl+Z';
    case 'redo': return or([mac ? '⇧⌘Z' : 'Ctrl+Shift+Z', 'Ctrl+Y']);
    case 'delete': return or(['Delete', 'Backspace']);
    case 'duplicate': return mac ? '⌘D' : 'Ctrl+D';
    case 'escape': return 'Escape';
    default: return '?';
  }
}
// [{action, keys, text}] in the order the dialog lists them.
function shortcutRows(mac) {
  return [
    ['run', t('Run or pause', 'Пуск или пауза')],
    ['undo', t('Undo a change to the diagram', 'Отменить изменение схемы')],
    ['redo', t('Redo', 'Повторить')],
    ['delete', t('Delete the selected node or call', 'Удалить выбранный узел или вызов')],
    ['duplicate', t('Duplicate the selected node', 'Дублировать выбранный узел')],
    ['escape', t('Cancel connecting, then clear the selection', 'Отменить связывание, потом снять выбор')],
    ['help', t('Show this list', 'Показать этот список')],
  ].map(([action, text]) => ({ action, keys: keysOf(action, mac), text }));
}

module.exports = { shortcutOf, shortcutRows, keysOf };
