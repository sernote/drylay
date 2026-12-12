'use strict';
// The human help, rendered from the command catalog in cli/operations.js: the commands, the shared run and output
// options and each command's own flags come from the descriptors the CLI validates with, the words around them from
// their help entries. A flag without help words still appears with its value and description.
//   renderHelp(operations, globals, language) → string; language is the flag that picks the output language
const { msg } = require('./message.js');
const { program } = require('./program.js');

const row = (left, width, text) => `  ${left.padEnd(width)}   ${text}`;
const family = (name) => name.split(' ')[0];
// Command names, with the subcommands of one family joined: run, compare, case run|record|check.
function names(ops) {
  const out = [];
  for (const o of ops) {
    const last = out[out.length - 1];
    if (last && o.name.includes(' ') && family(last.name) === family(o.name)) last.text += '|' + o.name.slice(o.name.indexOf(' ') + 1);
    else out.push({ name: o.name, text: o.name });
  }
  return out.map((x) => x.text);
}
const sentence = (list) => (list.length > 1 ? msg("{0} and {1}", list.slice(0, -1).join(', '), list[list.length - 1]) : list.join(''));

// Fills {--key}, {-o}, {name}, {args} and {commands} of a help template. Every flag name it puts is recorded in used.
function fill(template, { flags, globals, name, args, commands, owner, used }) {
  return template.replace(/\{(--[a-z][a-z-]*|-[a-z]|name|args|commands)\}/g, (all, ref) => {
    if (ref === 'name' && name != null) return name;
    if (ref === 'args' && args != null) return args;
    if (ref === 'commands' && commands != null) return commands;
    const f = ref.startsWith('--') ? [...flags, ...globals].find((x) => x.flag === ref) : globals.find((x) => x.alias === ref);
    if (!f) throw new Error(`The help of ${owner} names ${all}, which ${owner} does not accept. Rename it in cli/operations.js together with the flag.`);
    used.add(f);
    return ref;
  });
}
const usage = (f) => (f.alias ? `${f.alias} ${f.value}, ${f.flag} ${f.value}` : f.value != null ? `${f.flag} ${f.value}` : f.flag);
const listed = (o) => o.help !== false;
const shown = (f) => f.help !== false;
const own = (f) => shown(f) && !(f.help && f.help.section);
const argList = (o) => o.args.map((a) => { const n = a.values ? a.values.join('|') : a.name; return a.required ? `<${n}>` : `[${n}]`; }).join(' ');

// The commands, one row each. Commands of one family with the same text share a row of their names.
function commandRows(ops, globals) {
  const rows = [];
  for (const o of ops) {
    const ctx = { flags: o.flags, globals, name: o.name, args: argList(o), owner: o.name, used: new Set() };
    const text = fill(o.help.text ?? o.summary, ctx), last = rows[rows.length - 1];
    if (last && last.text === text && family(last.ops[0].name) === family(o.name)) { last.ops.push(o); continue; }
    rows.push({ ops: [o], text, usage: fill(o.help.usage ?? [`{name}`, ctx.args].filter(Boolean).join(' '), ctx) });
  }
  const lefts = rows.map((r) => program() + ' ' + (r.ops.length > 1 ? names(r.ops)[0] : r.usage)), width = Math.max(...lefts.map((l) => l.length));
  return rows.map((r, i) => row(lefts[i], width, r.text));
}

// A command's flags, those it accepts only with its agent format included.
const accepted = (o) => (o.agent && o.agent.flags ? [...o.flags, ...o.agent.flags] : o.flags);

// The commands that take flags of a section, and one row for each of those flags. A row may name several flags.
function section(id, ops, globals) {
  const flags = [], users = [];
  for (const f of [...ops.flatMap((o) => o.flags), ...ops.flatMap((o) => accepted(o).slice(o.flags.length)), ...globals]) {
    if (!shown(f) || !f.help || f.help.section !== id || flags.some((x) => x.key === f.key)) continue;
    flags.push(f);
  }
  for (const o of ops) if (o.flags.some((f) => shown(f) && f.help && f.help.section === id)) users.push(o);
  const used = new Set(), rows = [];
  const named = flags.map((f) => (f.help.row ? fill(f.help.row, { flags, globals, owner: `the ${id} options`, used }) : null));
  flags.forEach((f, i) => {
    if (named[i] == null && [...used].some((u) => u.key === f.key)) return;
    const commands = sentence(names(ops.filter((o) => accepted(o).some((x) => x.key === f.key && shown(x)))));
    rows.push(row(named[i] ?? usage(f), 24, fill(f.help.text ?? f.description, { flags, globals, commands, owner: f.flag, used: new Set() })));
  });
  return { commands: users.map((o) => o.name).join(', '), rows: rows.join('\n') };
}

// Each command's own flags on one line: its options template, then the flags it does not name.
function optionLines(ops, globals) {
  const lines = [];
  for (const o of ops) {
    const flags = o.flags.filter(own), used = new Set();
    const parts = o.help.options ? [fill(o.help.options, { flags: o.flags, globals, owner: o.name, used })] : [];
    for (const f of flags) if (!used.has(f)) parts.push(`${usage(f)} (${f.description})`);
    if (parts.length) lines.push(`  ${o.name.padEnd(9)}  ${parts.join(', ')}`);
  }
  return lines.join('\n');
}

function renderHelp(operations, globals, language) {
  const ops = operations.filter(listed).map((o, i) => ({ o, i })).sort((a, b) => (a.o.help.order ?? 1) - (b.o.help.order ?? 1) || a.i - b.i).map((x) => x.o);
  const run = section('run', ops, []), output = section('output', ops, globals);
  return msg("drylay — test platform changes from the command line on the same JSON as the board\n\n{0}\n\nRun options ({1}):\n{2}\n\nCommand options:\n{3}\n\nOutput:\n{4}\n  -v, --version              Print the version and exit\n  {5} en|ru               Before the command, e.g. node cli.js {5} ru help\n  DRYLAY_LANG=ru             Set the default output language (English if unset)\n\nUnsupported flags exit with code 2.",
    commandRows(ops, globals).join('\n'), run.commands, run.rows, optionLines(ops, globals), output.rows, language);
}

// The first page answers what to run, what to trust and what to replay. Include flags from the
// same catalog as schema --json, including the agent-only options, in a narrow terminal column.
function renderReviewHelp(op, globals) {
  const cmd = program() + ' ' + op.name;
  const samples = [
    '--demo',
    'A.json B.json --slo "ttft95<=1,perHour<=25,okShare>=99"',
    'A.json --add-replica --slo "e2e95<=19,okShare>=99" --stress 2',
    '--demo -o review.md',
    '--demo --export-plan -o review.json',
    '--spec review.json --format agent-v1 --report-file detail.json',
  ];
  const options = [...accepted(op), ...globals.filter(shown)].map((flag) => {
    const name = flag.alias ? flag.alias + ', ' + flag.flag : flag.flag;
    let line = '  ' + name.padEnd(16);
    const lines = [];
    for (const word of flag.description.split(' ')) {
      if (line.length + word.length + 1 > 88 && line.length > 18) {
        lines.push(line);
        line = ' '.repeat(18);
      }
      line += ' ' + word;
    }
    return [...lines, line].join('\n');
  });
  return [
    op.summary, '',
    ...samples.map((s) => '  ' + cmd + ' ' + s), '',
    msg("In --loads and --stress, 1.5 is one load. A comma in 1,5 separates 1× and 5×."), '',
    msg("Exit codes"),
    msg("  0  B met all required targets. A is a reference. Stress points are advisory."),
    msg("  1  B missed a target. In the demo B stays under $25/h at 1x and goes over at 1.5x."),
    msg("  2  Invalid inputs. Check error.field and error.hint in agent-v1."),
    msg("  3  Required samples are missing and no measured target failed."), '',
    msg("Options"), ...options, '',
    msg("Use node cli.js schema --json --topic command.review for units, limits and replay."),
  ].join('\n');
}

module.exports = { renderHelp, renderReviewHelp };
