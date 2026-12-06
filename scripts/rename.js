#!/usr/bin/env node
/* Переименовать проект целиком: node scripts/rename.js <новое-имя>
   Меняет имя в текстах, переименовывает страницу и папку навыка, пересобирает страницу. Текущее имя — имя пакета
   в package.json без npm-области владельца: @owner/drylay называется drylay, а область @owner остаётся как есть. */
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const root = path.join(__dirname, '..'), pkgFile = path.join(root, 'package.json');
const { projectName } = require(path.join(root, 'build.js'));
const npmName = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).name, from = projectName({ name: npmName }), to = process.argv[2];
// Область @owner/ в имени пакета называет издателя и может содержать имя проекта (@drylay-labs/drylay): её не меняем.
const scope = /^@[^/]+\//.exec(npmName)?.[0];
if (!to || !/^[a-z][a-z0-9-]{1,30}$/.test(to)) { console.error('Формат: node scripts/rename.js <имя>. Имя — строчные латинские буквы, цифры и дефис.'); process.exit(2); }
if (to === from) { console.log('Проект уже так называется.'); process.exit(0); }
const SKIP = new Set(['.git', 'node_modules', 'private']), TEXT = /\.(js|json|jsonl|md|html|css|yml|yaml|txt)$|^\.git(ignore|attributes)$/;
const files = [], named = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p); else if (TEXT.test(e.name)) files.push(p);
    if (e.name.includes(from)) named.push(p);
  }
})(root);
let changed = 0;
// Строка с пометкой «rename: keep» называет официальную редакцию или её публичный адрес. Форк — другая редакция,
// адрес ему сборщик задаёт явно: node build.js --edition <id> --share-base <адрес>.
const KEEP = 'rename' + ': keep';
// Shared links and package metadata may point to the upstream website even after a fork is renamed.
const upstreamSite = 'https://drylay.tech/'; // rename: keep
// В текстах для людей имя продукта пишется с заглавной буквы, и форк получает своё: fork-sim → Fork-sim. Имя внутри
// идентификатора кода (window.__drylay, drylayCase) остаётся прежним: дефис нового имени сделал бы из него вычитание.
const title = (name) => name[0].toUpperCase() + name.slice(1), product = new RegExp(`\\b${title(from)}\\b`, 'g');
const word = new RegExp(`(?<![_$])${from}(?![\\w$])`, 'g');
const swap = (text) => text.split(upstreamSite).map((part) => part.replace(word, to).replace(product, title(to))).join(upstreamSite);
const renamed = (s) => s.split('\n').map((line) => (line.includes(KEEP) ? line : scope ? line.split(scope).map(swap).join(scope) : swap(line))).join('\n');
for (const f of files) { const s = fs.readFileSync(f, 'utf8'), r = renamed(s); if (r !== s) { fs.writeFileSync(f, r); changed++; } }
for (const p of named.sort((a, b) => b.length - a.length)) fs.renameSync(p, path.join(path.dirname(p), path.basename(p).split(from).join(to)));
execFileSync(process.execPath, [path.join(root, 'build.js')], { stdio: 'inherit' });
console.log(`Готово: ${from} → ${to}. Текстов изменено: ${changed}, переименовано файлов и папок: ${named.length}.`);
console.log('Проверьте: npm test. Схема, сохранённая в браузере под старым именем, не подхватится: перенесите её через «Экспорт и импорт JSON».');
