#!/usr/bin/env node
'use strict';
// Builds the page (drylay.html): the shell, its CSS and the editor's local modules in one file that works offline, and
// edition.js, the identity of this build that the page and the CLI archive both carry.
//   node build.js [--edition <id> [--share-base <http(s) address>]] [--check]
// Without flags the build is the official edition. --check writes nothing and fails when either file is out of date.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { OFFICIAL_EDITION } = require('./ui/storage.js');
const { caseJSON } = require('./ui/case-pack.js');

// The address the official page opened from disk puts in front of a scenario link. A renamed fork is another edition
// and gets no address of its own until its builder names one: scripts/rename.js leaves this line as it is.
const OFFICIAL_SHARE_BASE = 'https://drylay.tech/'; // rename: keep

// The word require in a comment, string, template or regular expression is text. Only the require function itself
// is an import, and it must be called with one quoted relative path. This tokenizer knows just enough JavaScript to
// tell those apart: a slash after a value is a division, elsewhere it starts a regular expression. The ) that closes
// the condition of if, for, while or with is not a value, so a pattern may follow it. A spread ... is one operator, so
// ...require('./x.js') is an import; a single . or ?. before require makes it a property.
const BEFORE_EXPRESSION = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const NEWLINES = /\r\n|[\r\n\u2028\u2029]/g;
const LAST_LINE_BREAK = /[\r\n\u2028\u2029][^\r\n\u2028\u2029]*$/;
const TOKEN = {
  space: /\s+/y, line: /\/\/[^\r\n\u2028\u2029]*/y, block: /\/\*[\s\S]*?\*\//y,
  string: /'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*"/y,
  regex: /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y,
  template: /[`}](?:[^`\\$]|\\[\s\S]|\$(?!\{))*(?:`|\$\{)/y,
  name: /[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/uy, number: /\.?\d[\w.]*/y, punct: /\.\.\.|\+\+|--|[^]/y,
};
// Scan one module once: reject inline-script hazards, extract literal require() specs, and strip JS comments while
// preserving ASI line terminators (including multi-line block comments) and token separation.
function scan(key, source) {
  const at = (index) => `${key}:${source.slice(0, index).split('\n').length}`;
  const html = /<\/script|<!--/i.exec(source);
  if (html) {
    const safe = html[0] === '<!--' ? '\\x3C!--' : '<\\/script';
    throw new Error(`${at(html.index)}: '${html[0]}' would end or break the inline <script> of drylay.html. Write it as '${safe}' in a string or pattern: the text stays the same.`);
  }
  const tokens = [], templates = [], parens = [], parts = [];
  let depth = 0, i = 0;
  const take = (kind, start = i) => {
    const re = TOKEN[kind];
    re.lastIndex = start;
    const m = re.exec(source);
    if (!m) throw new Error(`${at(start)}: unterminated ${kind === 'block' ? 'comment' : kind}.`);
    i = re.lastIndex;
    return m[0];
  };
  const afterValue = () => {
    const t = tokens[tokens.length - 1];
    return !!t && !t.control && (t.kind === 'name' ? !BEFORE_EXPRESSION.has(t.text) : t.kind !== 'punct' || /^(?:[)\]}]|\+\+|--)$/.test(t.text));
  };
  while (i < source.length) {
    const start = i, c = source[i], two = source.slice(i, i + 2);
    if (/\s/.test(c)) parts.push({ kind: 'space', text: take('space') });
    else if (two === '//') { take('line'); parts.push({ kind: 'comment', text: '' }); }
    else if (two === '/*') {
      const text = take('block'), nl = text.match(NEWLINES);
      parts.push({ kind: 'comment', text: nl ? '\n'.repeat(nl.length) : ' ' });
    }
    else if (c === "'" || c === '"') { const text = take('string'); tokens.push({ kind: 'string', text, start }); parts.push({ kind: 'code', text }); }
    else if (c === '`' || (c === '}' && templates[templates.length - 1] === depth)) {
      if (c === '}') templates.pop();
      const text = take('template');
      if (text.endsWith('${')) { templates.push(depth); tokens.push({ kind: 'punct', text: '${', start }); }
      else tokens.push({ kind: 'template', text, start });
      parts.push({ kind: 'code', text });
    } else if (c === '/' && !afterValue()) { const text = take('regex'); tokens.push({ kind: 'regex', text, start }); parts.push({ kind: 'code', text }); }
    else if (/[\p{ID_Start}$_]/u.test(c)) { const text = take('name'); tokens.push({ kind: 'name', text, start }); parts.push({ kind: 'code', text }); }
    else if (/\d/.test(c) || (c === '.' && /\d/.test(source[i + 1]))) { const text = take('number'); tokens.push({ kind: 'number', text, start }); parts.push({ kind: 'code', text }); }
    else {
      const text = take('punct'), before = tokens[tokens.length - 1];
      if (text === '{') depth++;
      if (text === '}') depth--;
      if (text === '(') parens.push(before?.kind === 'name' && /^(?:if|for|while|with)$/.test(before.text));
      tokens.push({ kind: 'punct', text, start, control: text === ')' && parens.pop() });
      parts.push({ kind: 'code', text });
    }
  }
  const specs = [];
  tokens.forEach((t, k) => {
    if (t.kind !== 'name' || t.text !== 'require') return;
    const [before, open, quoted, close] = [tokens[k - 1], tokens[k + 1], tokens[k + 2], tokens[k + 3]];
    if (before?.text === '.' || (/^[{,]$/.test(before?.text) && open?.text === ':')) return; // a property named require
    if (open?.text === '(' && quoted?.kind === 'string' && !quoted.text.includes('\\') && close?.text === ')') specs.push(quoted.text.slice(1, -1));
    else throw new Error(`${at(t.start)}: ${/^require[^\n]{0,40}/.exec(source.slice(t.start))[0]} is not a require of a literal path.`);
  });
  let code = '';
  for (let k = 0; k < parts.length; k++) {
    if (parts[k].kind === 'code') { code += parts[k].text; continue; }
    let run = '', hadComment = false;
    while (k < parts.length && parts[k].kind !== 'code') {
      if (parts[k].kind === 'comment') hadComment = true;
      run += parts[k].text;
      k++;
    }
    k--;
    if (!hadComment) code += run;
    else {
      const nl = run.match(NEWLINES);
      if (nl) code += '\n'.repeat(nl.length) + run.slice(run.search(LAST_LINE_BREAK) + 1);
      else if (run.length) code += ' ';
    }
  }
  return { specs, code };
}

// Modules use CommonJS with literal relative paths, e.g. require('../sim.js'). Each path is resolved here, at build
// time, to the real file inside the real root, so a link cannot read another tree or give one module two keys. The
// page gets a table of module functions and a loader with one cache; it reads no files, loads nothing over the
// network and has no eval.
// sources: module text by key, used instead of the file, e.g. the edition.js this build is about to write.
function bundle(entry, root, sources = {}) {
  const modules = new Map(), base = fs.realpathSync.native(root);
  const fail = (key, text) => { throw new Error(`${key}: ${text}`); };
  const inside = (file) => { const rel = path.relative(base, file); return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel); };
  function resolve(key, spec, dir) {
    if (!/^\.\.?\//.test(spec)) fail(key, `'${spec}' is not a local module. The page can only include relative .js paths.`);
    if (!spec.endsWith('.js')) fail(key, `'${spec}' needs the .js extension.`);
    const file = path.resolve(base, dir, spec);
    if (!inside(file)) fail(key, `'${spec}' is outside the build root.`);
    const own = path.relative(base, file).split(path.sep).join('/');
    if (Object.hasOwn(sources, own)) return own;
    let real;
    try { real = fs.realpathSync.native(file); } catch { fail(key, `cannot resolve '${spec}'.`); }
    if (!inside(real)) fail(key, `'${spec}' is outside the build root.`);
    if (!fs.statSync(real).isFile()) fail(key, `cannot resolve '${spec}'.`);
    return path.relative(base, real).split(path.sep).join('/');
  }
  function add(key) {
    if (modules.has(key)) return;
    const synthetic = Object.hasOwn(sources, key);
    const raw = synthetic ? sources[key] : fs.readFileSync(path.join(base, key), 'utf8'), deps = {};
    const { specs, code } = scan(key, raw);
    const source = synthetic ? raw : code;
    if (!synthetic) {
      try { new vm.Script(`(function (require, module, exports) {\n${source}\n})`, { filename: key }); }
      catch (e) { fail(key, `invalid JavaScript after stripping comments: ${e.message}`); }
    }
    modules.set(key, { source, deps });
    for (const spec of specs) deps[spec] = resolve(key, spec, path.posix.dirname(key));
    for (const dep of Object.values(deps)) add(dep);
  }
  const main = resolve(entry, './' + path.posix.normalize(entry), '.');
  add(main);
  // Keys and specs are file names: < is escaped so none of them can close the inline script.
  const json = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
  // Sorted keys and dependency maps keep the output byte for byte the same between builds.
  const table = [...modules.keys()].sort().map((key) => {
    const { source, deps } = modules.get(key);
    const map = json(Object.fromEntries(Object.entries(deps).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
    return `${json(key)}: [${map}, function (require, module, exports) {\n${source}\n}]`;
  });
  // Not strict at this level: each module keeps its own mode, as it does in Node.
  return `(() => {
const modules = { __proto__: null,
${table.join(',\n')}
};
const cache = { __proto__: null };
// A module is cached before it runs, so a cycle sees the partial exports, and each module runs once. As in Node, a
// module that throws is dropped from the cache, so the next require runs it again.
function load(key) {
  if (cache[key]) return cache[key].exports;
  const module = cache[key] = { exports: {} }, [deps, factory] = modules[key];
  try { factory.call(module.exports, (spec) => load(deps[spec]), module, module.exports); }
  catch (e) { delete cache[key]; throw e; }
  return module.exports;
}
load(${json(main)});
})();`;
}

// ---------- editions ----------

const EDITION_ID = /^[a-z][a-z0-9-]{1,30}$/;
// The project name is the npm name without its owner scope: @owner/drylay and drylay are both drylay. It names the
// official edition and the page file; the scope only says who publishes the package.
const projectName = (pkg) => String(pkg.name).replace(/^@[^/]+\//, '');
function options(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--for-pack') { opt.forPack = true; continue; }
    if (flag === '--check') { opt.check = true; continue; }
    if (flag !== '--edition' && flag !== '--share-base') throw new Error(`unknown flag ${flag}. Usage: node build.js [--edition <id> [--share-base <http(s) address>]] [--check]`);
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value.`);
    opt[flag === '--edition' ? 'edition' : 'shareBase'] = argv[++i];
  }
  return opt;
}
// The address a link from the page opened from disk starts with. An absolute http(s) address without credentials, query
// or fragment: the link adds its own fragment.
function shareBase(text) {
  let url;
  try { url = new URL(text); } catch { url = null; }
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(text)) {
    throw new Error(`--share-base needs an absolute http(s) address without credentials, query or fragment, e.g. https://tools.example/drylay/. Got '${text}'.`);
  }
  return url.href;
}
// {editionId, offlineShareBase}: the official edition by default, a private one by explicit flags.
function editionConfig(packageName, opt = {}) {
  const editionId = opt.edition ?? packageName;
  if (!EDITION_ID.test(editionId)) throw new Error(`--edition needs 2-31 lowercase Latin letters, digits or hyphens, starting with a letter. Got '${editionId}'.`);
  const base = opt.shareBase == null ? null : shareBase(opt.shareBase);
  if (editionId === OFFICIAL_EDITION) {
    if (base != null && base !== OFFICIAL_SHARE_BASE) throw new Error(`the official edition '${OFFICIAL_EDITION}' keeps its address ${OFFICIAL_SHARE_BASE}. Name a private edition with --edition <id>.`);
    return { editionId, offlineShareBase: OFFICIAL_SHARE_BASE };
  }
  return { editionId, offlineShareBase: base ?? '' };
}

// Release inputs: every file the archive ships (package.json "files" and what npm always adds), the build step and the
// skills. The generated pair is the output and stays out; so do temporary files and anything outside these entries.
const JUNK = (name) => name === '.DS_Store' || name === '.git' || name === 'node_modules' || name === 'npm-debug.log'
  || name.startsWith('._') || /^\..*\.swp$/.test(name) || /~$/.test(name) || /\.(orig|log)$/.test(name);
function releaseInputs(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const generated = new Set(['edition.js', projectName(pkg) + '.html']), found = new Set();
  function add(rel) {
    const stat = fs.lstatSync(path.join(root, rel));
    if (stat.isSymbolicLink()) throw new Error(`${rel} is a link. Release inputs are plain files and folders.`);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(path.join(root, rel))) if (!JUNK(name)) add(rel + '/' + name);
    } else if (stat.isFile() && !generated.has(rel)) found.add(rel);
  }
  // An entry is a path or a path whose segments may hold *, as in package.json "files".
  function expand(entry) {
    const parts = entry.replace(/^\.?\/+/, '').replace(/\/+$/, '').split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..' || /[?[\]{}!]|\*\*/.test(p))) throw new Error(`package.json "files" entry '${entry}' is not supported by the build identity. Use paths and single * patterns.`);
    let dirs = [''];
    for (const part of parts) {
      const next = [];
      for (const dir of dirs) {
        const at = path.join(root, dir);
        if (!part.includes('*')) { if (fs.existsSync(path.join(at, part))) next.push(dir + part); continue; }
        if (!fs.existsSync(at) || !fs.statSync(at).isDirectory()) continue;
        const re = new RegExp('^' + part.split('*').map((s) => s.replace(/[.+^$()|\\]/g, '\\$&')).join('[^/]*') + '$');
        for (const name of fs.readdirSync(at).sort()) if (re.test(name) && !JUNK(name)) next.push(dir + name);
      }
      dirs = next.map((p) => p + '/');
    }
    for (const rel of dirs) add(rel.slice(0, -1));
  }
  const always = fs.readdirSync(root).filter((name) => /^(readme|license|licence)(\..*)?$/i.test(name));
  const bin = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin || {});
  for (const entry of [...(pkg.files || []), ...always, ...bin, ...(pkg.main ? [pkg.main] : []), 'package.json', 'build.js', 'ui', '.claude/skills']) expand(entry);
  return [...found].sort();
}
// SHA-256 over the edition configuration and the sorted inputs. Every field carries its byte length, so bytes cannot move
// between a path and a content, or between two files, without changing the identity.
function identity(entries, config) {
  const hash = crypto.createHash('sha256');
  const field = (bytes) => { hash.update(`${bytes.length}:`); hash.update(bytes); };
  hash.update('build-id/1\n');
  field(Buffer.from(JSON.stringify({ editionId: config.editionId, offlineShareBase: config.offlineShareBase })));
  hash.update(`${entries.length}\n`);
  for (const { path: rel, bytes } of entries) { field(Buffer.from(rel)); field(bytes); }
  return hash.digest('hex');
}
function editionModule(edition) {
  const json = JSON.stringify({ editionId: edition.editionId, buildId: edition.buildId, offlineShareBase: edition.offlineShareBase });
  return `'use strict';\n// Generated by node build.js from the release inputs: rebuild, do not edit.\nmodule.exports = Object.freeze(${json});\n`;
}
// A source checkout can report the same identity as a built archive without writing either output.
function sourceEdition(root, opt) {
  // An archive and a source CLI use the edition selected by the last explicit build.
  if (!opt && fs.existsSync(path.join(root, 'edition.js'))) {
    const { editionId, offlineShareBase } = require(path.resolve(root, 'edition.js'));
    opt = { edition: editionId, shareBase: offlineShareBase || undefined };
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const config = editionConfig(projectName(pkg), opt);
  const entries = releaseInputs(root).map((rel) => ({ path: rel, bytes: fs.readFileSync(path.join(root, rel)) }));
  return { ...config, buildId: identity(entries, config) };
}

// The official page may load its web font from the network. Every other edition uses the system font stack.
const WEB_FONT = /<!--web-font-->\n([\s\S]*?)<!--\/web-font-->\n/;
// The link preview of the official site: its address and preview image. Another edition is served elsewhere, so its
// page keeps the description and icon but names no outside host.
const SHARE_PREVIEW = /<!--share-preview-->\n([\s\S]*?)<!--\/share-preview-->\n/;

// The two generated files, in memory: {'edition.js': text, '<name>.html': text}.
function generate(root, opt = {}) {
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const pkg = JSON.parse(read('package.json')), config = sourceEdition(root, opt.forPack ? undefined : opt);
  const edition = editionModule(config);
  const shell = read('ui/shell.html');
  for (const [name, block] of [['web-font', WEB_FONT], ['share-preview', SHARE_PREVIEW]]) {
    if (!block.test(shell)) throw new Error(`ui/shell.html has no <!--${name}--> block.`);
  }
  if (!shell.includes('/*CASES*/')) throw new Error('ui/shell.html has no /*CASES*/ block.');
  // This name goes in a copyable shell command. The edition ID and the npm scope are independent.
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(pkg.name)) throw new Error('Invalid CLI package name');
  if (!/^[0-9][0-9a-z.+-]*$/i.test(pkg.version)) throw new Error('Invalid CLI package version');
  // The optional blocks of the official edition are cut from the shell before any case data, style or script is put
  // in, so none of that text can be taken for a block marker.
  const official = config.editionId === OFFICIAL_EDITION;
  const html = shell
    .replace(SHARE_PREVIEW, (_, preview) => (official ? preview : ''))
    .replace(WEB_FONT, (_, font) => (official ? font : ''))
    .replace('/*NPM*/', () => pkg.name)
    .replace('/*VERSION*/', () => pkg.version)
    .replace('/*CSS*/', () => read('ui/style.css') + '\n' + read('ui/review.css'))
    // The bundled cases, read from cases/ by this build: the page opens them without reading files.
    .replace('/*CASES*/', () => caseJSON(root))
    .replace('/*JS*/', () => bundle('ui/ui.js', root, { 'edition.js': edition }));
  return { 'edition.js': edition, [projectName(pkg) + '.html']: html };
}

if (require.main === module) {
  let opt, files;
  try {
    opt = options(process.argv.slice(2));
    files = generate(__dirname, opt);
  } catch (e) {
    console.error('build: ' + e.message);
    process.exit(1);
  }
  const names = Object.keys(files);
  if (opt.check) {
    const stale = names.filter((name) => { try { return fs.readFileSync(path.join(__dirname, name), 'utf8') !== files[name]; } catch { return true; } });
    if (stale.length) {
      console.error(`build: ${stale.join(' and ')} ${stale.length > 1 ? 'are' : 'is'} out of date. Run node build.js${process.argv.slice(2).filter((a) => a !== '--check').map((a) => ' ' + a).join('')}.`);
      process.exit(1);
    }
    console.log(`${names.join(' and ')} are current.`);
  } else {
    for (const name of names) fs.writeFileSync(path.join(__dirname, name), files[name]);
    const id = JSON.parse(/Object\.freeze\((.*)\);/.exec(files['edition.js'])[1]);
    if (!opt.forPack) console.log(`Built ${names[1]} (${Buffer.byteLength(files[names[1]])} bytes) and edition.js: ${id.editionId}, build ${id.buildId.slice(0, 12)}`);
  }
}
module.exports = { bundle, editionConfig, releaseInputs, identity, generate, projectName, sourceEdition };
