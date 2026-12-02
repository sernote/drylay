'use strict';
/* A local rehearsal of the release path. The publish step of ci.yml and every job of pages.yml run as written, against a
   static host under a prefix and a stand-in for the GitHub REST API. Only what needs GitHub itself is replaced:
   checkout and setup-node by a prepared folder, download-artifact by the run's stored artifact, upload-pages-artifact and
   deploy-pages by the local host, which serves every staged file under the prefix. The browser step of the post-deployment check calls the given browser function, and
   installing the browser kit is skipped. Everything stays on 127.0.0.1. Used by test/release-decision.js and by the
   browser suite test/browser/release.mjs. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const REPO = 'acme/drylay', TOKEN = 'token-x', BOT = 'github-actions[bot]', CI = '.github/workflows/ci.yml';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Two working pages with different bytes: the built page with a marker the browser can read.
function variant(bytes, label) {
  const s = Buffer.from(bytes).toString('utf8'), head = '<meta charset="utf-8">', at = s.indexOf(head);
  assert.ok(at >= 0, 'the page declares its charset first');
  return Buffer.from(s.slice(0, at + head.length) + `\n<meta name="drylay-rehearsal" content="${label}">` + s.slice(at + head.length));
}

// An artifact archive as Actions serves it: deflated entries and a central directory. The CRC stays 0, readers check SHA-256.
function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = zlib.deflateRawSync(content), n = Buffer.from(name), raw = Buffer.from(content);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, n, data); centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(centrals), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readBody = (req) => new Promise((resolve) => { const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', () => resolve(Buffer.concat(parts))); });

/* A static host that serves one page and the other files of its site under a prefix, like Pages for a project site.
   serve(site) may replace the page visitors get, e.g. a host that reports a finished deployment but keeps serving the old bytes. With redirect, the
   address Pages reports (url) answers 301 to the same path on a second origin (canonical) that serves the page, as a
   github.io address does for a custom domain. */
async function pagesHost(prefix = '/drylay/', { redirect = false } = {}) {
  const host = { site: null, files: {}, serve: null, deployments: 0 };
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://host');
    const name = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : null;
    if (req.method === 'GET' && name && name !== 'index.html' && Object.hasOwn(host.files, name)) {
      return res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' }).end(host.files[name]);
    }
    const body = host.site && (host.serve ? host.serve(host.site) : host.site);
    const ok = body && req.method === 'GET' && (name === '' || name === 'index.html');
    res.writeHead(ok ? 200 : 404, { 'content-type': ok ? 'text/html; charset=utf-8' : 'text/plain', 'cache-control': 'no-store' }).end(ok ? body : 'not found');
  });
  const servers = [server];
  host.canonical = `http://127.0.0.1:${await listen(server)}${prefix}`;
  host.url = host.canonical;
  if (redirect) {
    const origin = new URL(host.canonical).origin;
    const front = http.createServer((req, res) => res.writeHead(301, { location: origin + req.url, 'cache-control': 'no-store' }).end());
    servers.push(front);
    host.url = `http://127.0.0.1:${await listen(front)}${prefix}`;
  }
  // A deployment replaces the whole site: the page and every other file of the uploaded folder.
  host.deploy = (bytes, files = {}) => { host.site = Buffer.from(bytes); host.files = { ...files }; host.deployments++; };
  host.served = async (name = '') => { const r = await fetch(host.url + name); return r.ok ? Buffer.from(await r.arrayBuffer()) : null; };
  host.close = () => Promise.all(servers.map((x) => new Promise((resolve) => x.close(resolve))));
  return host;
}

/* The parts of the GitHub REST API that the release path reads and writes. Every /repos call needs the job token.
   An artifact download redirects to storage, which must not receive the token. */
async function githubAPI() {
  // files: drylay.html tracked at each commit; trees: every tracked file of each commit, as a checkout of it writes them.
  const s = { main: null, runs: new Map(), artifacts: [], files: new Map(), trees: new Map(), deployments: [], requests: [], next: 7000, goneListings: new Map() };
  const send = (res, status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://api'), body = await readBody(req), p = u.pathname;
    s.requests.push({ method: req.method, path: p + u.search, auth: req.headers.authorization });
    let m;
    if ((m = /^\/storage\/(\d+)$/.exec(p))) {
      if (req.headers.authorization) return send(res, 400, { message: 'the API token reached storage' });
      const a = s.artifacts.find((x) => String(x.id) === m[1]);
      return a ? res.writeHead(200, { 'content-type': 'application/zip' }).end(a.zip) : send(res, 404, { message: 'Not Found' });
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { message: 'Requires authentication' });
    const base = `/repos/${REPO}`;
    if (!p.startsWith(base + '/')) return send(res, 404, { message: 'Not Found' });
    const rest = p.slice(base.length), get = req.method === 'GET', post = req.method === 'POST';
    if (get && rest === '/git/ref/heads/main') return send(res, 200, { ref: 'refs/heads/main', object: { sha: s.main, type: 'commit' } });
    if (get && (m = /^\/actions\/runs\/(\d+)$/.exec(rest))) {
      const run = s.runs.get(Number(m[1]));
      return run ? send(res, 200, run.api) : send(res, 404, { message: 'Not Found' });
    }
    if (get && (m = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(rest))) {
      const run = s.runs.get(Number(m[1])), jobs = run && run.jobs[m[2]];
      return jobs ? send(res, 200, { total_count: jobs.length, jobs }) : send(res, 404, { message: 'Not Found' });
    }
    if (get && (m = /^\/actions\/runs\/(\d+)\/artifacts$/.exec(rest))) {
      if (s.goneListings.has(Number(m[1]))) return send(res, s.goneListings.get(Number(m[1])), { message: 'Gone' });
      const name = u.searchParams.get('name'), list = s.artifacts.filter((a) => a.run === Number(m[1]) && (!name || a.name === name));
      return send(res, 200, { total_count: list.length, artifacts: list.map((a) => ({ id: a.id, name: a.name, expired: a.expired, archive_download_url: `${s.url}${base}/actions/artifacts/${a.id}/zip` })) });
    }
    if (get && (m = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(rest))) {
      const a = s.artifacts.find((x) => String(x.id) === m[1]);
      if (!a) return send(res, 404, { message: 'Not Found' });
      return a.expired ? send(res, 410, { message: 'Artifact has expired' }) : res.writeHead(302, { location: `${s.url}/storage/${a.id}` }).end();
    }
    if (get && rest === '/contents/drylay.html') {
      const bytes = s.files.get(u.searchParams.get('ref'));
      if (!/^application\/vnd\.github\.raw/.test(req.headers.accept || '')) return send(res, 415, { message: 'raw media type expected' });
      return bytes ? res.writeHead(200, { 'content-type': 'application/vnd.github.raw' }).end(bytes) : send(res, 404, { message: 'Not Found' });
    }
    if (get && rest === '/deployments') {
      const q = u.searchParams, list = s.deployments.filter((d) => (!q.get('sha') || d.sha === q.get('sha')) && (!q.get('environment') || d.environment === q.get('environment')));
      return send(res, 200, list.slice().reverse().map(({ statuses, ...d }) => d));
    }
    if (post && rest === '/deployments') {
      const b = JSON.parse(body.toString() || '{}');
      if (!/^[0-9a-f]{40}$/.test(b.ref) || !Array.isArray(b.required_contexts) || b.required_contexts.length || b.auto_merge !== false) return send(res, 422, { message: 'Validation Failed' });
      const d = { id: s.next++, sha: b.ref, ref: b.ref, environment: b.environment, payload: b.payload, description: b.description,
        production_environment: b.production_environment, transient_environment: b.transient_environment, creator: { login: BOT }, statuses: [] };
      s.deployments.push(d);
      const { statuses, ...out } = d;
      return send(res, 201, out);
    }
    if ((m = /^\/deployments\/(\d+)\/statuses$/.exec(rest))) {
      const d = s.deployments.find((x) => String(x.id) === m[1]);
      if (!d) return send(res, 404, { message: 'Not Found' });
      if (get) return send(res, 200, d.statuses.slice().reverse());
      if (post) {
        const b = JSON.parse(body.toString() || '{}'), { auto_inactive: autoInactive = true, ...status } = b;
        d.statuses.push({ id: s.next++, ...status, creator: { login: BOT } });
        // GitHub's default: a new success marks every other non-transient, non-production deployment of the same
        // environment whose latest state is success as inactive.
        if (status.state === 'success' && autoInactive !== false) {
          for (const o of s.deployments) if (o !== d && o.environment === d.environment && !o.transient_environment && !o.production_environment
            && o.statuses.length && o.statuses.at(-1).state === 'success') o.statuses.push({ id: s.next++, state: 'inactive', creator: { login: BOT } });
        }
        return send(res, 201, d.statuses.at(-1));
      }
    }
    return send(res, 404, { message: 'Not Found' });
  });
  s.url = `http://127.0.0.1:${await listen(server)}`;
  s.close = () => new Promise((resolve) => server.close(resolve));
  // A workflow run as GET /actions/runs/{id} shows it. jobs[attempt] fills in when the run finishes.
  s.addRun = ({ id, sha, event = 'push', branch = 'main', workflow = CI, repo = REPO, headRepo = repo }) => {
    const run = { api: { id, path: workflow, head_branch: branch, head_sha: sha, event, status: 'in_progress', conclusion: null, run_attempt: 1,
      repository: { full_name: repo }, head_repository: { full_name: headRepo } }, jobs: {} };
    s.runs.set(id, run);
    return run;
  };
  s.finish = (id, conclusion, jobs) => { const run = s.runs.get(id); Object.assign(run.api, { status: 'completed', conclusion }); run.jobs[run.api.run_attempt] = jobs; };
  s.addArtifact = (run, name, files) => { const a = { id: s.next++, run, name, files, zip: zip(files), expired: false }; s.artifacts.push(a); return a; };
  // A record written by hand rather than by the record job: the kind a forged or mistaken record would take.
  s.addRecord = ({ sha, sha256: digest, runId, attempt = 1, state = 'success', environment = 'drylay-release', creator = BOT }) => {
    s.deployments.push({ id: s.next++, sha, ref: sha, environment, creator: { login: creator }, statuses: [{ id: s.next++, state, creator: { login: creator } }],
      payload: { version: 1, sha256: digest, run_id: String(runId), run_attempt: String(attempt), source_run_id: String(runId), page_url: 'https://forged.example/', mode: 'main' } });
  };
  s.records = () => s.deployments.filter((d) => d.environment === 'drylay-release');
  return s;
}

/* ---------- workflow files ---------- */
// A small YAML subset is enough for these workflows: block mappings and sequences, flow sequences,
// quoted and plain scalars, comments and block text. Anything else fails the test rather than being guessed.
function parseYAML(text, file) {
  const lines = text.split('\n').map((raw, i) => ({ raw, n: i + 1 }))
    .filter((l) => l.raw.trim() && !/^\s*#/.test(l.raw)).map((l) => ({ ...l, ind: l.raw.search(/\S/), s: l.raw.trim() }));
  let i = 0;
  const scalar = (v) => {
    v = v.replace(/\s+#.*$/, '');
    if (/^\[.*\]$/.test(v)) return v.slice(1, -1).split(',').map((x) => scalar(x.trim())).filter((x) => x !== '');
    if (/^'.*'$|^".*"$/.test(v)) return v.slice(1, -1);
    return v === 'true' ? true : v === 'false' ? false : /^-?\d+$/.test(v) ? Number(v) : v;
  };
  function block(ind) {
    if (lines[i].s.startsWith('- ')) {
      const arr = [];
      while (i < lines.length && lines[i].ind === ind && lines[i].s.startsWith('- ')) {
        const l = lines[i], rest = l.s.slice(2);
        if (/^[\w.-]+:(\s|$)/.test(rest)) { lines[i] = { ...l, ind: ind + 2, s: rest }; arr.push(block(ind + 2)); } else { arr.push(scalar(rest)); i++; }
      }
      return arr;
    }
    const obj = {};
    while (i < lines.length && lines[i].ind === ind) {
      const l = lines[i], m = /^([\w.-]+):(?:\s+(.*))?$/.exec(l.s);
      if (!m) throw new Error(`${file}:${l.n}: unsupported YAML: ${l.s}`);
      if (Object.hasOwn(obj, m[1])) throw new Error(`${file}:${l.n}: duplicate key ${m[1]}`);
      i++;
      if (m[2] === '|' || m[2] === '>') { const body = []; while (i < lines.length && lines[i].ind > ind) body.push(lines[i++].raw); obj[m[1]] = body.join('\n'); }
      else if (m[2] != null && m[2] !== '') obj[m[1]] = scalar(m[2]);
      else obj[m[1]] = i < lines.length && lines[i].ind > ind ? block(lines[i].ind) : null;
    }
    if (i < lines.length && lines[i].ind > ind) throw new Error(`${file}:${lines[i].n}: unexpected indentation`);
    return obj;
  }
  const doc = block(0);
  if (i !== lines.length) throw new Error(`${file}:${lines[i].n}: unparsed YAML`);
  return doc;
}
const readWorkflow = (name) => parseYAML(fs.readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8'), name);

/* ---------- workflow expressions ---------- */
// The part of the Actions expression language these workflows use: property paths, string literals, true/false,
// == and != (compared as strings, a missing value is ''), !, && and || with their usual short-circuit values, parentheses,
// and the status functions of a job condition: success() (every ancestor succeeded and the run is not cancelled), failure()
// (an ancestor failed), cancelled() (the run was cancelled, ctx.cancelled) and always(). The ancestors are ctx.ancestors
// (results) when given, otherwise the job's own needs.
const truthy = (v) => v !== '' && v !== false && v !== 0 && v != null;
const results = (ctx) => ctx.ancestors || Object.values(ctx.needs || {}).map((n) => n.result);
const STATUS = { success: (ctx) => !ctx.cancelled && results(ctx).every((r) => r === 'success'), failure: (ctx) => results(ctx).includes('failure'),
  cancelled: (ctx) => !!ctx.cancelled, always: () => true };
function evaluate(src, ctx) {
  const toks = src.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[!()]|[A-Za-z_][\w.-]*|\S/g) || [];
  let i = 0;
  const fail = () => { throw new Error(`unsupported expression: ${src}`); };
  const value = (t) => {
    if (t[0] === "'") return t.slice(1, -1).replace(/''/g, "'");
    if (t === 'true' || t === 'false') return t === 'true';
    if (Object.hasOwn(STATUS, t) && toks[i] === '(' && toks[i + 1] === ')') { i += 2; return STATUS[t](ctx); }
    if (!/^[A-Za-z_][\w.-]*$/.test(t) || toks[i] === '(') fail();
    const v = t.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx);
    return v == null ? '' : v;
  };
  const primary = () => {
    const t = toks[i++];
    if (t === '(') { const v = or(); if (toks[i++] !== ')') fail(); return v; }
    if (t === '!') return !truthy(primary());
    if (t == null || /^(==|!=|&&|\|\||\))$/.test(t)) fail();
    return value(t);
  };
  const cmp = () => { let a = primary(); while (toks[i] === '==' || toks[i] === '!=') { const op = toks[i++], b = primary(); a = (String(a) === String(b)) === (op === '=='); } return a; };
  const and = () => { let a = cmp(); while (toks[i] === '&&') { i++; const b = cmp(); a = truthy(a) ? b : a; } return a; };
  const or = () => { let a = and(); while (toks[i] === '||') { i++; const b = and(); a = truthy(a) ? a : b; } return a; };
  const v = or();
  if (i !== toks.length) fail();
  return v;
}
const condition = (src, ctx) => truthy(evaluate(String(src).replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, '$1'), ctx));
// A job's if, as Actions reads it: without a status function it means success() && (if); without if, success().
const jobCondition = (src, ctx) => {
  const e = src == null ? 'success()' : String(src).replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, '$1');
  return condition(/\b(success|failure|cancelled|always)\(\s*\)/.test(e) ? e : `success() && (${e})`, ctx);
};
const substitute = (src, ctx) => String(src).replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, e) => String(evaluate(e, ctx)));

/* ---------- running steps ---------- */
// The exact shell text of a step, run the way Actions runs it when no shell is set: bash -e, no pipefail.
const stepScript = (run) => { const ls = run.split('\n'), ind = Math.min(...ls.filter((l) => l.trim()).map((l) => l.search(/\S/))); return ls.map((l) => l.slice(ind)).join('\n') + '\n'; };
const readOutputs = (file) => Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
async function shell(run, { cwd, env, shims = {} }) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-shim-')), out = path.join(bin, 'output');
  for (const [name, body] of Object.entries(shims)) { fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body + '\n'); fs.chmodSync(path.join(bin, name), 0o755); }
  fs.writeFileSync(out, '');
  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn('bash', ['--noprofile', '--norc', '-e', '-c', stepScript(run)], { cwd, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: os.tmpdir(), ...env, GITHUB_OUTPUT: out } });
      const r = { stdout: '', stderr: '' };
      child.stdout.on('data', (d) => { r.stdout += d; }); child.stderr.on('data', (d) => { r.stderr += d; });
      child.on('error', reject).on('close', (status) => resolve({ ...r, status }));
    });
    return { ...res, outputs: readOutputs(out) };
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
}

/* Run one call of pages.yml. github: {sha, run_id, run_attempt, event_name}. Returns every job with its result,
   outputs and step log; a job whose need did not succeed is skipped, as in Actions.
   The status functions of a job see its whole chain of needs. callerStatus says whether that chain reaches into the
   caller: 'inherited' (the default, the stricter reading) adds the results of the calling job's needs (callerNeeds) to
   the ancestors of every job of the call, so a red check of the caller fails an implicit success() inside; 'own' reads
   only the needs within the call. */
async function runCall(doc, { inputs, github, api, host, browser, env: extra = {}, callerNeeds = {}, callerStatus = 'inherited' }) {
  if (callerStatus !== 'inherited' && callerStatus !== 'own') throw new TypeError(`callerStatus must be inherited or own, got ${callerStatus}`);
  const jobs = {}, chain = {}, gh = { repository: REPO, token: TOKEN, ...github };
  const inherited = callerStatus === 'inherited' ? Object.values(callerNeeds).map((n) => n.result) : [];
  for (const [name, job] of Object.entries(doc.jobs)) {
    const needs = [].concat(job.needs || []);
    for (const n of needs) assert.ok(jobs[n], `${name} needs ${n}, which runs earlier`);
    const needCtx = Object.fromEntries(needs.map((n) => [n, { result: jobs[n].result, outputs: jobs[n].outputs }]));
    chain[name] = [...new Set(needs.flatMap((n) => [n, ...chain[n]]))];
    const ctx = { inputs, github: gh, needs: needCtx, ancestors: [...inherited, ...chain[name].map((n) => jobs[n].result)] };
    if (!jobCondition(job.if, ctx)) { jobs[name] = { result: 'skipped', outputs: {}, steps: [] }; continue; }
    jobs[name] = await runJob(job, { ctx, api, host, browser, extra });
  }
  return jobs;
}

async function runJob(job, { ctx, api, host, browser, extra }) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-job-')), steps = {}, log = [];
  fs.symlinkSync(path.join(ROOT, 'scripts'), path.join(ws, 'scripts'));
  const env = { GITHUB_SHA: ctx.github.sha, GITHUB_RUN_ID: String(ctx.github.run_id), GITHUB_RUN_ATTEMPT: String(ctx.github.run_attempt), GITHUB_REPOSITORY: REPO,
    GITHUB_API_URL: api.url, GITHUB_SERVER_URL: 'https://github.example', GITHUB_WORKSPACE: ws, RUNNER_TEMP: os.tmpdir(), ...extra };
  let failed = false, pagesDir = null;
  try {
    for (const step of job.steps) {
      const sctx = { ...ctx, steps }, label = step.name || step.uses || step.id;
      if (failed || (step.if != null && !condition(step.if, sctx))) { log.push({ step: label, result: 'skipped' }); continue; }
      const stepEnv = Object.fromEntries(Object.entries(step.env || {}).map(([k, v]) => [k, substitute(v, sctx)]));
      const w = Object.fromEntries(Object.entries(step.with || {}).map(([k, v]) => [k, substitute(v, sctx)]));
      let res = { status: 0, outputs: {}, stdout: '', stderr: '' };
      if (step.uses) {
        const action = step.uses.replace(/@.*/, '');
        if (action === 'actions/checkout') {
          // The tracked files of the commit named by ref, into path or the workspace. The workspace keeps this revision's scripts.
          const tree = api.trees.get(w.ref);
          if (!tree) res = { ...res, status: 1, stderr: `checkout: no commit ${w.ref}` };
          else for (const [f, b] of Object.entries(tree)) {
            const to = path.join(ws, w.path || '', f);
            if (!w.path && f.split('/')[0] === 'scripts') continue;
            fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, b);
          }
        } else if (action === 'actions/download-artifact') {
          const a = api.artifacts.find((x) => x.run === ctx.github.run_id && x.name === w.name);
          if (!a) res = { ...res, status: 1, stderr: `download-artifact: no artifact ${w.name}` };
          else { fs.mkdirSync(path.join(ws, w.path), { recursive: true }); for (const [f, b] of Object.entries(a.files)) fs.writeFileSync(path.join(ws, w.path, f), b); }
        } else if (action === 'actions/upload-pages-artifact') pagesDir = path.join(ws, w.path);
        else if (action === 'actions/deploy-pages') {
          const files = Object.fromEntries(fs.readdirSync(pagesDir).filter((f) => f !== 'index.html').map((f) => [f, fs.readFileSync(path.join(pagesDir, f))]));
          host.deploy(fs.readFileSync(path.join(pagesDir, 'index.html')), files); res.outputs = { page_url: host.url };
        }
        else if (action !== 'actions/setup-node' && action !== 'actions/configure-pages') throw new Error(`the rehearsal does not know ${step.uses}`);
      } else if (/test\/browser\.mjs/.test(step.run)) {
        try { await browser({ url: stepEnv.PAGE_URL, run: step.run }); } catch (e) { res = { ...res, status: 1, stderr: e.message }; }
      } else if (/npm ci --prefix|playwright-core install/.test(step.run)) {
        // Installing the browser kit: the rehearsal brings its own browser function.
      } else res = await shell(step.run, { cwd: ws, env: { ...env, ...stepEnv } });
      log.push({ step: label, result: res.status === 0 ? 'success' : 'failure', stdout: res.stdout, stderr: res.stderr });
      if (step.id) steps[step.id] = { outputs: res.outputs, outcome: res.status === 0 ? 'success' : 'failure' };
      if (res.status !== 0) failed = true;
    }
    const outputs = Object.fromEntries(Object.entries(job.outputs || {}).map(([k, v]) => [k, substitute(v, { ...ctx, steps })]));
    return { result: failed ? 'failure' : 'success', outputs, steps: log };
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
}

/* ---------- the rehearsal ---------- */
/* commit(sha, bytes, files) tracks drylay.html and, by their paths, any other files at a commit; push(sha) moves main; mainRun(sha) is a push run of ci.yml for sha;
   rollback({sha, sha256, runId}) is the owner's manual run of ci.yml on main, an omitted input stays empty. whileQueued
   runs after a run passed the filter before the queue and before it takes the publish lock. checks: {test, browser,
   evidence} gives a check job another result, e.g. 'failure' for a red tip of main; a failed browser job leaves no
   outputs and no artifact. cancelled: the run was cancelled while its checks ran. Each run executes the steps of its jobs that read the
   request, builds its site artifact with the browser job's own build step, decides with its own freshness step,
   evaluates publish's if (as Actions does, with the implicit success()) and with, calls pages.yml and then finishes in
   the API with every job's conclusion. callerStatus: how the jobs of pages.yml read the checks of publish (see runCall). */
async function rehearsal({ browser, workflows, env: extra = {}, host: hostOptions = {}, callerStatus = 'inherited' }) {
  const api = await githubAPI(), host = await pagesHost(undefined, hostOptions);
  const { ci, pages } = workflows, browserJob = ci.jobs.browser, publish = ci.jobs.publish;
  const steps = { artifact: browserJob.steps.find((s) => s.id === 'artifact'), fresh: browserJob.steps.find((s) => s.id === 'fresh') };
  const upload = browserJob.steps.find((s) => String(s.uses).startsWith('actions/upload-artifact@'));
  // Jobs of ci.yml other than the checks and publish run as written, like the jobs of pages.yml. The evidence job is a
  // check here: its measurement and replay have their own tests (test/ci-evidence.js), the rehearsal gives its result.
  const others = Object.keys(ci.jobs).filter((n) => !['test', 'browser', 'evidence', 'publish'].includes(n));
  let nextRun = 101;
  async function ciRun({ sha, event, inputs = {}, ref = 'refs/heads/main', whileQueued, checks = {}, cancelled = false }) {
    const id = nextRun++, github = { sha, run_id: id, run_attempt: 1, event_name: event, ref };
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-ci-'));
    const run = api.addRun({ id, sha, event, branch: ref.replace('refs/heads/', '') });
    try {
      const needs = {};
      for (const n of others) {
        const j = await runJob(ci.jobs[n], { ctx: { inputs, github: { ...github, repository: REPO, token: TOKEN }, needs: {} }, api, host, browser, extra });
        needs[n] = { result: j.result, outputs: j.outputs, steps: j.steps };
      }
      needs.test = { result: checks.test || 'success', outputs: {} };
      if (ci.jobs.evidence) needs.evidence = { result: checks.evidence || 'success', outputs: {} };
      // The browser job of ci.yml: its build step makes release/ from the checked-out drylay.html, then the artifact is uploaded.
      const ctx = { github: { ...github, repository: REPO, token: TOKEN }, inputs, steps: {} };
      if ((checks.browser || 'success') === 'success') {
        fs.writeFileSync(path.join(ws, 'drylay.html'), api.files.get(sha));
        fs.symlinkSync(path.join(ROOT, 'scripts'), path.join(ws, 'scripts'));
        const env = { GITHUB_SHA: sha, GITHUB_RUN_ID: String(id), GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: REPO, GITHUB_API_URL: api.url, GITHUB_WORKSPACE: ws };
        const built = await shell(steps.artifact.run, { cwd: ws, env, shims: { node: 'exit 0', git: 'exit 0' } });
        assert.equal(built.status, 0, built.stderr);
        ctx.steps.artifact = { outputs: built.outputs };
        const name = substitute(upload.with.path, ctx), files = Object.fromEntries(fs.readdirSync(path.join(ws, name)).map((f) => [f, fs.readFileSync(path.join(ws, name, f))]));
        api.addArtifact(id, substitute(upload.with.name, ctx), files);
        let fresh = { outputs: {} };
        if (condition(steps.fresh.if, ctx)) {
          fresh = await shell(steps.fresh.run, { cwd: ws, env: { ...env, GH_TOKEN: TOKEN, EXPECTED: built.outputs.sha256 } });
          assert.equal(fresh.status, 0, fresh.stderr);
        }
        ctx.steps.fresh = { outputs: fresh.outputs };
        needs.browser = { result: 'success', outputs: Object.fromEntries(Object.entries(browserJob.outputs).map(([k, v]) => [k, substitute(v, ctx)])) };
      } else needs.browser = { result: checks.browser, outputs: {} };
      const callCtx = { ...ctx, cancelled, needs: Object.fromEntries([].concat(publish.needs || []).map((n) => [n, needs[n]])) };
      let jobs = {};
      if (jobCondition(publish.if, callCtx)) {
        if (whileQueued) await whileQueued();        // other runs take the publish lock first
        const callInputs = Object.fromEntries(Object.entries(publish.with).map(([k, v]) => [k, substitute(v, callCtx)]));
        jobs = await runCall(pages, { inputs: callInputs, github, api, host, browser, env: extra, callerNeeds: callCtx.needs, callerStatus });
      }
      const listed = [...others.map((n) => ({ name: n, conclusion: needs[n].result, steps: needs[n].steps.map((x) => ({ name: x.step, conclusion: x.result })) })),
        { name: 'test (18)', conclusion: needs.test.result }, { name: 'test (22)', conclusion: needs.test.result }, { name: 'browser', conclusion: needs.browser.result },
        ...(needs.evidence ? [{ name: 'evidence', conclusion: needs.evidence.result }] : []),
        ...Object.entries(jobs).map(([n, j]) => ({ name: `publish / ${n}`, conclusion: j.result, steps: j.steps.map((x) => ({ name: x.step, conclusion: x.result })) }))];
      const conclusion = cancelled ? 'cancelled' : listed.some((j) => j.conclusion === 'failure') ? 'failure' : 'success';
      api.finish(id, conclusion, listed);
      return { id, sha, conclusion: run.api.conclusion, needs, jobs, served: await host.served() };
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  }
  const input = (v) => (v == null ? '' : String(v));
  return {
    api, host,
    commit: (sha, bytes, files = {}) => {
      api.files.set(sha, Buffer.from(bytes));
      api.trees.set(sha, { 'drylay.html': Buffer.from(bytes), ...Object.fromEntries(Object.entries(files).map(([f, b]) => [f, Buffer.from(b)])) });
    },
    push: (sha) => { api.main = sha; },
    mainRun: (sha, { whileQueued, checks, cancelled } = {}) => ciRun({ sha, event: 'push', whileQueued, checks, cancelled }),
    rollback: ({ sha, sha256: digest, runId, ref, checks, cancelled }) => ciRun({ sha: api.main, event: 'workflow_dispatch', ref, checks, cancelled,
      inputs: { rollback_sha: input(sha), rollback_sha256: input(digest), rollback_run_id: input(runId) } }),
    close: async () => { await host.close(); await api.close(); },
  };
}

module.exports = { REPO, TOKEN, sha256, variant, zip, parseYAML, readWorkflow, evaluate, condition, jobCondition, substitute, stepScript, pagesHost, githubAPI, runCall, runJob, rehearsal };
