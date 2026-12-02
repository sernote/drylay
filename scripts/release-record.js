#!/usr/bin/env node
'use strict';
/* The verified release record: a GitHub Deployment in the environment "drylay-release", written by the record job of
   pages.yml after the published address served the verified bytes and passed the browser check.
   payload: {version: 1, sha256, run_id, run_attempt, source_run_id, page_url, mode}. source_run_id is the run whose site
   artifact holds the bytes and whose record proves the build: the run itself for a release from main, the original run
   for a rollback. The success status is written with auto_inactive: false, so a later release leaves earlier records
   usable. A record without version 1 is reported as unsupported rather than guessed.

   node scripts/release-record.js write --mode main|rollback --sha <commit> --sha256 <hex> --page-url <url> --source-run-id <id|"">
     Writes the record for this run (GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT). Needs deployments: write.
   node scripts/release-record.js restore --sha <commit> --sha256 <hex> --run-id <id> --out <dir>
     Finds the record of that run, checks the run and its post-deployment check (verifyRecord), and writes
     <dir>/index.html and <dir>/record.json. The bytes come from the source run's site artifact while it is kept and
     otherwise from drylay.html tracked at the recorded commit; either way they must have the recorded SHA-256. Nothing
     is rebuilt. Appends source_run_id to $GITHUB_OUTPUT. Needs actions: read, deployments: read and contents: read.
   Both use GH_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY and, for links, GITHUB_SERVER_URL. Exit 0: done; 1: refused, with
   the reason; 2: usage or API error. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const ENVIRONMENT = 'drylay-release', WORKFLOW = '.github/workflows/ci.yml', BOT = 'github-actions[bot]';
const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
const isSha256 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isId = (v) => typeof v === 'string' && /^\d+$/.test(v);
const digest = (b) => crypto.createHash('sha256').update(b).digest('hex');
const payloadOf = (d) => { if (typeof d.payload !== 'string') return d.payload || {}; try { return JSON.parse(d.payload); } catch { return {}; } };

const RECORD_STEP = 'Record the verified release', DOWNLOAD_STEP = 'Download the site artifact of this run', RESTORE_STEP = 'Restore the recorded release';
const supported = (p) => p.version === 1 && (p.mode === 'main' || p.mode === 'rollback') && isSha256(p.sha256)
  && [p.run_id, p.run_attempt, p.source_run_id].every(isId) && typeof p.page_url === 'string'
  && (p.mode === 'rollback' || p.source_run_id === p.run_id);

// Records of this commit and run that the job token wrote and whose latest status is success.
function candidates(records, sha, runId) {
  return records.filter(({ deployment: d, statuses }) => d.sha === sha && d.environment === ENVIRONMENT && d.creator && d.creator.login === BOT
    && String(payloadOf(d).run_id) === String(runId) && statuses.length > 0 && statuses[0].state === 'success');
}

/* Decide whether a release record may be rolled back to.
   records: [{deployment, statuses}], statuses newest first as the API lists them.
   runs: {[runId]: {run, jobs: {[attempt]: [job]}}}, a run GitHub no longer has is absent.
   A record from main counts only for a finished, successful push or manual run of ci.yml on main of this repository
   that checked out the recorded commit, whose recorded attempt passed the post-deployment check and the record step.
   A record from a rollback names its original run: it counts only for a manual run of that kind, and only while the
   original record of the same commit and hash still verifies as a record from main.
   The mode must also be what the deploy job of the recorded attempt did: a record from main needs a successful
   download of the run's own site artifact and no restore, a record from a rollback a successful restore and no download.
   Steps are recognised by these names only; an attempt whose deploy job named them otherwise proves no mode.
   → {ok: true, record} | {ok: false, reason}, reason one of no-record, record-hash-mismatch, unsupported-record,
   untrusted-run, postcheck-not-passed, record-step-not-passed, record-mode-mismatch, source-record-unverifiable. */
function verifyRecord({ repo, sha, sha256, runId, records, runs, only }) {
  const found = candidates(records, sha, runId);
  if (!found.length) return { ok: false, reason: 'no-record' };
  const same = found.filter(({ deployment }) => payloadOf(deployment).sha256 === sha256);
  if (!same.length) return { ok: false, reason: 'record-hash-mismatch' };
  const usable = same.map(({ deployment }) => payloadOf(deployment)).filter(supported).filter((p) => !only || p.mode === only);
  if (!usable.length) return { ok: false, reason: only ? 'source-record-unverifiable' : 'unsupported-record' };
  let first;
  for (const p of usable) {
    const reason = checkRun(p, { repo, sha, runs });
    let result = reason ? { ok: false, reason } : null;
    if (!result && p.mode === 'rollback') {
      const source = verifyRecord({ repo, sha, sha256, runId: p.source_run_id, records, runs, only: 'main' });
      result = source.ok && source.record.sourceRunId === p.source_run_id ? null : { ok: false, reason: 'source-record-unverifiable' };
    }
    if (!result) return { ok: true, record: { verified: true, sha, sha256, runId: String(runId), runAttempt: p.run_attempt, sourceRunId: p.source_run_id, pageUrl: p.page_url, mode: p.mode } };
    first = first || result;
  }
  return only ? { ok: false, reason: 'source-record-unverifiable' } : first;
}

function checkRun(p, { repo, sha, runs }) {
  const entry = runs[p.run_id], run = entry && entry.run;
  const trusted = run && String(run.id) === p.run_id && String(run.path).replace(/@.*/, '') === WORKFLOW && run.head_branch === 'main'
    && run.status === 'completed' && run.conclusion === 'success'
    && run.repository && run.repository.full_name === repo && run.head_repository && run.head_repository.full_name === repo
    && (p.mode === 'main' ? (run.event === 'push' || run.event === 'workflow_dispatch') && run.head_sha === sha : run.event === 'workflow_dispatch');
  if (!trusted) return 'untrusted-run';
  const jobs = (entry.jobs && entry.jobs[p.run_attempt]) || [];
  if (!jobs.some((j) => /(^|\/ )postcheck$/.test(j.name) && j.conclusion === 'success')) return 'postcheck-not-passed';
  const record = jobs.find((j) => /(^|\/ )record$/.test(j.name));
  if (!record || record.conclusion !== 'success' || !(record.steps || []).some((x) => x.name === RECORD_STEP && x.conclusion === 'success')) return 'record-step-not-passed';
  const deploy = jobs.find((j) => /(^|\/ )deploy$/.test(j.name)), did = (name) => !!deploy && (deploy.steps || []).some((x) => x.name === name && x.conclusion === 'success');
  const published = p.mode === 'main' ? did(DOWNLOAD_STEP) && !did(RESTORE_STEP) : did(RESTORE_STEP) && !did(DOWNLOAD_STEP);
  if (!deploy || deploy.conclusion !== 'success' || !published) return 'record-mode-mismatch';
  return null;
}

// One file of a ZIP archive, as Actions serves an artifact. Sizes come from the central directory; entries may be stored or deflated.
function unzip(buf, name) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('the artifact is not a ZIP archive');
  let at = buf.readUInt32LE(end + 16);
  for (let k = buf.readUInt16LE(end + 10); k > 0; k--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('broken ZIP central directory');
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20), nlen = buf.readUInt16LE(at + 28), local = buf.readUInt32LE(at + 42);
    const entry = buf.toString('utf8', at + 46, at + 46 + nlen);
    at += 46 + nlen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (entry !== name) continue;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('broken ZIP entry');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), data = buf.subarray(start, start + size);
    if (method === 0) return Buffer.from(data);
    if (method === 8) return zlib.inflateRawSync(data);
    throw new Error(`unsupported ZIP method ${method}`);
  }
  return null;
}

class Refused extends Error {}

function client() {
  const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, ''), token = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new TypeError('GH_TOKEN and GITHUB_REPOSITORY are required');
  // Only the API origin receives the token; an artifact download redirects to storage, which is read without it.
  async function call(url, { method = 'GET', body, accept = 'application/vnd.github+json' } = {}) {
    const href = /^https?:/.test(url) ? url : `${api}${url}`;
    if (!href.startsWith(api + '/')) throw new Error(`refusing to send the token to ${new URL(href).origin}`);
    const res = await fetch(href, { method, redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${token}`, accept, 'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    return res;
  }
  async function json(url, opts) {
    const res = await call(url, opts);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${opts && opts.method || 'GET'} ${url}: HTTP ${res.status}`);
    return res.json();
  }
  return { repo, call, json };
}

async function write(o) {
  const gh = client(), runId = process.env.GITHUB_RUN_ID, attempt = process.env.GITHUB_RUN_ATTEMPT || '1';
  if (o.mode !== 'main' && o.mode !== 'rollback') throw new TypeError('--mode must be main or rollback');
  if (!isSha(o.sha) || !isSha256(o.sha256) || !/^https?:\/\/\S+$/.test(o['page-url'] || '') || !isId(runId) || !(o['source-run-id'] === '' || isId(o['source-run-id']))) {
    throw new TypeError('write needs --sha, --sha256, --page-url, --source-run-id and GITHUB_RUN_ID');
  }
  const payload = { version: 1, sha256: o.sha256, run_id: runId, run_attempt: attempt, source_run_id: o['source-run-id'] || runId, page_url: o['page-url'], mode: o.mode };
  const d = await gh.json(`/repos/${gh.repo}/deployments`, { method: 'POST', body: { ref: o.sha, environment: ENVIRONMENT, auto_merge: false, required_contexts: [],
    production_environment: false, transient_environment: false, description: 'Verified Drylay release', payload } });
  if (!d || !d.id) throw new Error('the deployment was not created');
  const server = (process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/$/, '');
  // auto_inactive: false keeps earlier verified releases as records: GitHub's default would mark them inactive.
  await gh.json(`/repos/${gh.repo}/deployments/${d.id}/statuses`, { method: 'POST', body: { state: 'success', auto_inactive: false, environment_url: o['page-url'],
    log_url: `${server}/${gh.repo}/actions/runs/${runId}/attempts/${attempt}`, description: `SHA-256 ${o.sha256}` } });
  console.log(JSON.stringify({ deployment: d.id, environment: ENVIRONMENT, ...payload, sha: o.sha }));
}

async function restore(o) {
  const gh = client(), { sha, sha256 } = o, runId = o['run-id'];
  if (!isSha(sha) || !isSha256(sha256) || !isId(runId) || !o.out) throw new TypeError('restore needs --sha, --sha256, --run-id and --out');
  // Every record of this commit, and the run and recorded attempt of each record the verification may follow:
  // the named run and, for a record from a rollback, its original run.
  const list = (await gh.json(`/repos/${gh.repo}/deployments?sha=${sha}&environment=${ENVIRONMENT}&per_page=100`)) || [];
  const named = list.filter((d) => String(payloadOf(d).run_id) === runId), ids = new Set([runId]);
  for (const d of named) if (isId(String(payloadOf(d).source_run_id))) ids.add(String(payloadOf(d).source_run_id));
  const records = [], runs = {};
  for (const deployment of list) if (ids.has(String(payloadOf(deployment).run_id))) {
    records.push({ deployment, statuses: (await gh.json(`/repos/${gh.repo}/deployments/${deployment.id}/statuses?per_page=100`)) || [] });
  }
  for (const id of ids) {
    const run = await gh.json(`/repos/${gh.repo}/actions/runs/${id}`);
    if (!run) continue;
    runs[id] = { run, jobs: {} };
    const attempts = new Set(records.map((r) => payloadOf(r.deployment)).filter((p) => String(p.run_id) === id && isId(String(p.run_attempt))).map((p) => String(p.run_attempt)));
    for (const n of attempts) runs[id].jobs[n] = ((await gh.json(`/repos/${gh.repo}/actions/runs/${id}/attempts/${n}/jobs?per_page=100`)) || { jobs: [] }).jobs;
  }
  const verdict = verifyRecord({ repo: gh.repo, sha, sha256, runId, records, runs });
  if (!verdict.ok) throw new Refused(verdict.reason);
  const { record } = verdict;

  // The bytes: the kept site artifact of the source run, otherwise drylay.html tracked at the recorded commit.
  let bytes = null, source;
  // An artifact that expired, or a listing GitHub no longer has (404/410), leaves the tracked file.
  const listing = await gh.call(`/repos/${gh.repo}/actions/runs/${record.sourceRunId}/artifacts?name=site-${sha}&per_page=100`);
  if (!listing.ok && listing.status !== 404 && listing.status !== 410) throw new Error(`artifact list: HTTP ${listing.status}`);
  const artifacts = listing.ok ? (await listing.json()).artifacts || [] : [];
  const kept = artifacts.find((a) => a.name === `site-${sha}` && !a.expired);
  if (kept) {
    const res = await gh.call(kept.archive_download_url);
    if (res.status === 302 && res.headers.get('location')) {
      const blob = await fetch(res.headers.get('location'), { signal: AbortSignal.timeout(60000) });
      if (!blob.ok) throw new Error(`artifact download: HTTP ${blob.status}`);
      const archive = Buffer.from(await blob.arrayBuffer()), manifest = unzip(archive, 'release.json');
      bytes = unzip(archive, 'index.html');
      let m = null;
      try { m = manifest && JSON.parse(manifest.toString('utf8')); } catch { m = null; }
      if (!bytes || digest(bytes) !== sha256 || !m || m.sha !== sha || m.sha256 !== sha256) throw new Refused('artifact-mismatch');
      source = 'artifact';
    } else if (res.status !== 404 && res.status !== 410) throw new Error(`artifact download: HTTP ${res.status}`);
  }
  if (!bytes) {
    const res = await gh.call(`/repos/${gh.repo}/contents/drylay.html?ref=${sha}`, { accept: 'application/vnd.github.raw' });
    if (res.status === 404) throw new Refused('tracked-file-missing');
    if (!res.ok) throw new Error(`tracked drylay.html: HTTP ${res.status}`);
    bytes = Buffer.from(await res.arrayBuffer());
    if (digest(bytes) !== sha256) throw new Refused('tracked-file-mismatch');
    source = 'tracked';
  }
  fs.mkdirSync(o.out, { recursive: true });
  fs.writeFileSync(path.join(o.out, 'index.html'), bytes);
  fs.writeFileSync(path.join(o.out, 'record.json'), JSON.stringify({ ...record, source }) + '\n');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `source_run_id=${record.sourceRunId}\n`);
  console.log(JSON.stringify({ ...record, source }));
}

module.exports = { verifyRecord, unzip, ENVIRONMENT };

if (require.main === module) {
  const [command, ...argv] = process.argv.slice(2), o = {};
  (async () => {
    for (let i = 0; i < argv.length; i += 2) {
      if (!/^--[a-z0-9-]+$/.test(argv[i]) || argv[i + 1] == null) throw new TypeError(`unexpected argument ${argv[i]}`);
      o[argv[i].slice(2)] = argv[i + 1];
    }
    if (command === 'write') return write(o);
    if (command === 'restore') return restore(o);
    throw new TypeError('usage: node scripts/release-record.js write|restore ...');
  })().catch((e) => {
    console.error(`release-record: ${e instanceof Refused ? 'refused: ' : ''}${e.message}`);
    process.exitCode = e instanceof Refused ? 1 : 2;
  });
}
