'use strict';
// The recipe of one --format agent-v1 answer: what another person needs to repeat the call and to recognize its inputs.
//   makeRecipe({operation, argv, files, reports, inputs, windows, seed, seeds, events, overrides, scenarios, conditions,
//               metrics, basis, budget?, edition, version}) → object; budget, the limits of a bounded search, only when given
// The input set is every file the call read and every file or directory its command line names (files maps the index
// of such an argument to its absolute path). One mapping names all of them by references within the set: the inputs,
// the arguments that name them and the scenario of each variant.
// Files that name one another form a group: a scenario and the traces it names, a case directory and the files its
// case.json names. A group keeps the places of its files relative to one another, named from the deepest directory
// that holds the group and every directory its paths climb to, so a trace still lies where its scenario names it and a
// case directory still holds its files; a folder a path names keeps its name. Unrelated groups share no directory: each
// stands at the top of the set, and groups whose top names meet, in any letter case, stand in numbered directories 1,
// 2, …. Within a group a directory on the way to the home or the temporary directory, which only the climb of a path
// passes, takes a number too. So the recipe names no directory above a group and no part of the home or temporary
// directory; restored by these references into any directory, the set answers the same argv there. A reference the
// recipe cannot keep in another directory stops the call with recipe_unportable: a trace named by an absolute path or
// on another drive, a path climbing above the root of the file system, or one that names a folder of the home or
// temporary directory. The bytes of an input are never rewritten to fit.
// The value of each --report-file (reports = the indexes of such values in argv) becomes one plain file name at the top
// of the set that no input and no directory of the set has, in any letter case: its own name when free, otherwise that
// name with .report before its extension, numbered when needed. So a replay writes its report beside the restored
// inputs and never over one. Any other absolute argument keeps only its file name. argv keeps its order and repeats.
// inputs = [{role, file, sha256, variant?, scenario?, node?, reference?, base?}] in reading order: the SHA-256 is of
// the bytes the reader got; reference and base (see cli/load-scenario.js) only place the file. No content, no row and
// no local path is carried. windows, scenarios, overrides and events map a variant id (run, or a and b) to its value;
// each variant lists its window and warmup in seconds. Without a run (check) seed, seeds and variants are null: they do
// not apply.
const fs = require('fs'), os = require('os'), path = require('path');
const { msg, die } = require('./message.js');

const UNPORTABLE = 'recipe_unportable';
// The home and temporary directories, as named and after links
function privateDirectories() {
  const named = [os.homedir(), os.tmpdir(), ...(path.sep === '/' ? ['/tmp'] : [])].filter(Boolean).map((p) => path.resolve(p));
  const real = named.flatMap((p) => { try { return [fs.realpathSync(p)]; } catch (e) { return []; } });
  return [...new Set([...named, ...real])];
}
const segments = (p) => path.relative(path.parse(p).root, p).split(path.sep).filter(Boolean);
// The deepest directory holding every path, or null for paths on different drives
function deepest(paths) {
  const root = path.parse(paths[0]).root;
  if (paths.some((p) => path.parse(p).root !== root)) return null;
  let common = segments(paths[0]);
  for (const p of paths.slice(1)) { const s = segments(p); let i = 0; while (i < common.length && i < s.length && common[i] === s[i]) i++; common = common.slice(0, i); }
  return path.join(root, ...common);
}
const within = (dir, p) => { const rel = path.relative(dir, p); return rel !== '' && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel); };
// The directories from dir down to p, p included
const descent = (dir, p) => path.relative(dir, p).split(path.sep).filter(Boolean).map((_, i, all) => path.join(dir, ...all.slice(0, i + 1)));

// How an input was named by another file: the directory its path counts from, how far the path climbs from there (top)
// and the folders and file it then names. A trace path resolves from its scenario's directory; a case name is joined to
// the case directory.
function placement(x) {
  const refuse = (text, field = x.role) => die(text, { code: UNPORTABLE, field, ...(x.node != null ? { node: x.node } : {}) });
  let base, text;
  if (x.role === 'trace' && x.scenario && typeof x.reference === 'string') {
    if (path.parse(x.reference).root) refuse(msg("The trace path \"{0}\" of node \"{1}\" is absolute or on another drive, and a recipe cannot repeat the call in another directory. Name the trace relative to the scenario file.", x.reference, x.node));
    base = path.dirname(x.scenario); text = path.normalize(x.reference);
  } else if (x.base && typeof x.reference === 'string') {
    base = path.resolve(x.base); text = path.normalize('.' + path.sep + x.reference);
  } else return null;
  const parts = text.split(path.sep).filter((s) => s && s !== '.');
  let top = base, k = 0;
  for (; parts[k] === '..'; k++) {
    if (path.dirname(top) === top) refuse(msg("The path \"{0}\" climbs above the root of the file system, and a recipe cannot repeat the call in another directory. Remove the extra \"..\".", x.reference));
    top = path.dirname(top);
  }
  return { top, named: descent(top, path.join(top, ...parts.slice(k))), refuse };
}

// Absolute paths → their references within the input set: groups of files that name one another, each at the top of
// the set or in a numbered directory, with numbered stand-ins for the way to the home or temporary directory.
function references(inputs, others) {
  const paths = [...new Set([...inputs.map((x) => x.file), ...others])], parent = new Map(paths.map((p) => [p, p]));
  const find = (p) => { while (parent.get(p) !== p) p = parent.get(p); return p; };
  const join = (a, b) => { if (!parent.has(a)) parent.set(a, a); if (!parent.has(b)) parent.set(b, b); parent.set(find(a), find(b)); };
  const placed = inputs.map((x) => ({ x, at: placement(x) })).filter((p) => p.at);
  for (const { x } of placed) join(x.file, x.role === 'trace' ? x.scenario : path.resolve(x.base));
  const secret = privateDirectories(), refs = new Map(), groups = [];
  for (const p of paths) {
    const key = find(p);
    let g = groups.find((h) => h.key === key);
    if (!g) groups.push(g = { key, members: [], placed: placed.filter((q) => find(q.x.file) === key) });
    g.members.push(p);
  }
  for (const g of groups) {
    const root = deepest([...g.members.map((p) => path.dirname(p)), ...g.placed.map((q) => q.at.top)]);
    if (root == null) g.placed[0].at.refuse(msg("The files of this call lie on different drives, and a recipe cannot repeat the call in one directory. Copy them to one drive."));
    const ways = [...g.members, ...g.placed.map((q) => q.at.top)].map((p) => descent(root, p));
    const hidden = new Set(secret.filter((s) => within(root, s)).flatMap((s) => descent(root, s)));
    for (const { x, at } of g.placed) {
      if (at.named.some((d) => hidden.has(d))) at.refuse(msg("The path \"{0}\" names a folder of the home or temporary directory, which a recipe does not name. Keep the file beside the one that names it, or in a folder below that one.", x.reference));
    }
    // A stand-in takes the smallest number no other entry of its directory has
    const name = new Map(), used = new Map();
    for (const d of ways.flat()) if (!hidden.has(d)) { const at = path.dirname(d); used.set(at, (used.get(at) || new Set()).add(path.basename(d).toLowerCase())); }
    for (const d of ways.flat()) if (hidden.has(d) && !name.has(d)) {
      const at = path.dirname(d), taken = used.get(at) || new Set(); let n = 1;
      while (taken.has(String(n))) n++;
      name.set(d, String(n)); used.set(at, taken.add(String(n)));
    }
    g.refs = new Map(g.members.map((p) => [p, descent(root, p).map((d) => name.get(d) || path.basename(d)).join('/') || '.']));
    g.tops = new Set([...g.refs.values()].map((r) => r.split('/')[0].toLowerCase()));
  }
  const meets = (g) => groups.some((h) => h !== g && [...g.tops].some((t) => h.tops.has(t)));
  const apart = groups.filter(meets), taken = new Set(groups.filter((g) => !meets(g)).flatMap((g) => [...g.tops]));
  let n = 0;
  for (const g of apart) { do n++; while (taken.has(String(n))); g.dir = String(n); }
  for (const g of groups) for (const [p, r] of g.refs) refs.set(p, g.dir ? `${g.dir}/${r}` : r);
  return (p) => (refs.has(p) ? refs.get(p) : path.basename(p));
}

// A plain file name for a report beside the restored set: name itself unless taken, else name.report[-n] before its extension
function freeName(name, taken) {
  const free = (n) => !taken.has(n.toLowerCase());
  if (free(name)) return name;
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) { const c = `${stem}.report${n > 1 ? '-' + n : ''}${ext}`; if (free(c)) return c; }
}

function makeRecipe(r) {
  const files = r.files || new Map(), scenarios = Object.values(r.scenarios || {}).filter(Boolean);
  const ref = references(r.inputs, [...files.values(), ...scenarios]);
  const refs = [...r.inputs.map((x) => ref(x.file)), ...[...files.values()].map(ref)];
  const taken = new Set(refs.flatMap((p) => [p, p.split('/')[0]]).map((p) => p.toLowerCase()));
  const reports = r.reports || new Set(), report = (a) => freeName(path.basename(a), taken);
  const input = (x) => ({ role: x.role, ref: ref(x.file), ...(x.variant ? { variant: x.variant } : {}), ...(x.scenario ? { scenario: ref(x.scenario) } : {}),
    ...(x.node != null ? { node: x.node } : {}), sha256: x.sha256 });
  const ids = r.windows ? Object.keys(r.windows) : null, of = (map, id, empty) => (map && map[id] != null ? map[id] : empty);
  return {
    v: 1,
    build: { editionId: r.edition.editionId, buildId: r.edition.buildId, version: r.version },
    operation: r.operation,
    argv: r.argv.map((a, i) => (files.has(i) ? ref(files.get(i)) : reports.has(i) ? report(a) : path.isAbsolute(a) ? path.basename(a) : a)),
    inputs: r.inputs.map(input),
    seed: r.seed != null ? r.seed : null,
    seeds: r.seeds != null ? r.seeds : null,
    variants: ids ? ids.map((id) => ({ id, scenario: r.scenarios && r.scenarios[id] ? ref(r.scenarios[id]) : null, overrides: of(r.overrides, id, []),
      ...(r.derive?.[id] ? { derive: r.derive[id] } : {}), events: of(r.events, id, []), duration: r.windows[id].duration, warmup: r.windows[id].warmup })) : null,
    conditions: r.conditions || null,
    metrics: r.metrics || null,
    basis: r.basis != null ? r.basis : null,
    ...(r.schedule ? { schedule: r.schedule } : {}),
    ...(r.budget ? { budget: r.budget } : {}),
  };
}

module.exports = { makeRecipe };
