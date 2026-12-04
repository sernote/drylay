#!/usr/bin/env node
'use strict';
/* The npm test runner.
   node test/run.js [--verbose] [--list] [<suite> ...]
   Every test/*.js file is a suite except the helpers below, so a new test file runs without editing a list. Suites run
   one at a time from the repository root. Each prints one line; a failed suite then shows its failing tests (node:test)
   or the end of its output, with the command that runs it alone. --verbose also streams the raw output of every suite;
   the verdicts, counts and exit code are the same in both modes.
   Exit 0: every suite passed; 1: a suite failed; 2: usage error. */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Modules and tools in test/ that are not suites: shared fixtures, and measurement tools that take their own arguments.
const HELPERS = new Set(['compat-cli.js', 'private-node.js', 'run.js', 'scale.js']);
const repo = path.join(__dirname, '..');
const TAIL = 40;

function usage(message, names = []) {
  console.error(`test: ${message}${names.length ? `. Suites: ${names.join(', ')}` : ''}\nUsage: node test/run.js [--verbose] [--list] [<suite> ...]`);
  process.exit(2);
}

function options(argv) {
  const opt = { dir: __dirname, verbose: false, list: false, names: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--verbose' || a === '-v') opt.verbose = true;
    else if (a === '--list') opt.list = true;
    else if (a === '--dir' && argv[i + 1]) opt.dir = path.resolve(argv[++i]); // a folder of suites instead of test/, for the runner's own checks
    else if (a.startsWith('-')) usage(`unknown flag ${a}`);
    else opt.names.push(a.replace(/^test\//, '').replace(/\.js$/, ''));
  }
  return opt;
}

const suites = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !HELPERS.has(f)).sort()
  .map((f) => ({ name: f.slice(0, -3), file: path.join(dir, f) }));

// node:test prints TAP with this flag (Node 18.15 and later). Older versions print TAP when the output is not a terminal.
const REPORTER = process.allowedNodeEnvironmentFlags.has('--test-reporter') ? ['--test-reporter=tap'] : [];

// Output kept per suite for its verdict and failure details. The TAP summary comes last, so a suite that prints more
// keeps its end; the details then say that the start was cut.
const KEEP = 4 * 1024 * 1024;

// Both modes run a suite the same way and judge it from the same captured output; --verbose also streams it as it comes.
function execute(suite, verbose) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // a suite runs as a plain script even when this runner runs under node --test
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...REPORTER, suite.file], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', cut = false;
    for (const [stream, echo] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.setEncoding('utf8');
      stream.on('data', (d) => {
        if (verbose) echo.write(d);
        out += d;
        if (out.length > KEEP) { out = out.slice(-KEEP); cut = true; }
      });
    }
    child.on('close', (code, signal) => resolve({ ...suite, code: code ?? 1, signal, out, cut, seconds: (Date.now() - started) / 1000 }));
  });
}

// TAP summary counts of a node:test file, or null for a suite with its own harness.
function counts(out) {
  const get = (key) => { const m = new RegExp(`^# ${key} (\\d+)$`, 'm').exec(out); return m ? Number(m[1]) : null; };
  const tests = get('tests');
  return tests == null ? null : { tests, pass: get('pass'), fail: get('fail'), skipped: get('skipped') || 0, todo: get('todo') || 0, cancelled: get('cancelled') || 0 };
}

// The YAML block of every failing TAP test, without timings and stack frames.
function failures(out) {
  const lines = out.split('\n'), blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)not ok \d+ - /.exec(lines[i]);
    if (!m) continue;
    const indent = m[1], block = [lines[i]];
    let skipping = false;
    for (i++; i < lines.length; i++) {
      const line = lines[i];
      if (line === indent + '  ...') break;
      if (line === indent + '  ---' || line.startsWith(indent + '  duration_ms:') || line.startsWith(indent + '  type:')) continue;
      const key = new RegExp(`^${indent}  [A-Za-z]`).test(line);
      if (key) skipping = line.startsWith(indent + '  stack:');
      if (!skipping) block.push(line);
    }
    // A parent that failed only because of its subtests adds nothing to their blocks.
    if (!block.some((l) => l.includes("failureType: 'subtestsFailed'"))) blocks.push(block.join('\n'));
  }
  return blocks;
}

function verdict(r) {
  const c = counts(r.out);
  if (r.code !== 0 || r.signal) {
    if (c && c.fail) return { ok: false, text: `${c.fail} of ${c.tests} tests failed` };
    return { ok: false, text: r.signal ? `stopped by ${r.signal}` : `exit code ${r.code}` };
  }
  if (c) {
    if (c.tests - c.skipped - c.todo <= 0) return { ok: false, text: `no test ran (${c.skipped} skipped)` };
    const extra = [c.skipped && `${c.skipped} skipped`, c.todo && `${c.todo} todo`].filter(Boolean).join(', ');
    return { ok: true, text: `${c.tests} tests${extra ? ` (${extra})` : ''}`, tests: c.tests };
  }
  const last = r.out.trim().split('\n').pop() || 'passed';
  return { ok: true, text: last.trim() };
}

function details(r) {
  const blocks = counts(r.out) ? failures(r.out) : [];
  const body = blocks.length ? blocks.join('\n') : r.out.trimEnd().split('\n').slice(-TAIL).join('\n');
  return `\n── ${r.name} ${'─'.repeat(Math.max(3, 60 - r.name.length))}\n${r.cut ? '(earlier output cut)\n' : ''}${body}\nRerun: node ${path.relative(repo, r.file).startsWith('..') ? r.file : path.relative(repo, r.file)}`;
}

async function main(argv) {
  const opt = options(argv), all = suites(opt.dir);
  if (opt.list) { console.log(all.map((s) => s.name).join('\n')); return 0; }
  for (const name of opt.names) if (!all.some((s) => s.name === name)) usage(`unknown suite ${name}`, all.map((s) => s.name));
  const chosen = opt.names.length ? all.filter((s) => opt.names.includes(s.name)) : all;
  const width = Math.max(...chosen.map((s) => s.name.length));
  const started = Date.now(), results = [];
  for (const suite of chosen) {
    if (opt.verbose) console.log(`\n▶ ${suite.name}`);
    const r = await execute(suite, opt.verbose), v = verdict(r);
    results.push({ ...r, ...v });
    console.log(`${v.ok ? '✔' : '✖'} ${r.name.padEnd(width)}  ${v.text}  ${r.seconds.toFixed(1)} s`);
  }
  const failed = results.filter((r) => !r.ok), tests = results.reduce((n, r) => n + (r.tests || 0), 0);
  const time = `${((Date.now() - started) / 1000).toFixed(0)} s`;
  if (!failed.length) { console.log(`OK: ${results.length} suites passed (${tests} node:test tests) in ${time}.`); return 0; }
  if (!opt.verbose) for (const r of failed) console.log(details(r));
  console.log(`\nFAILED: ${failed.length} of ${results.length} suites (${failed.map((r) => r.name).join(', ')}) in ${time}. Full output: npm test -- --verbose`);
  return 1;
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
