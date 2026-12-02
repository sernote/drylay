#!/usr/bin/env node
'use strict';
/* Check that a published address serves exactly the verified page.
   node scripts/release-check.js --url <http(s) address> --sha256 <hex>
   Reads the address with GET until it answers 200 with a body whose SHA-256 is the expected one. A 200 with other bytes
   is not a success: the host may still serve the previous release. Retries cover the delay between a finished
   deployment and the new bytes at the address: RELEASE_CHECK_ATTEMPTS tries (default 20), RELEASE_CHECK_DELAY_MS apart
   (default 15000). A hosting redirect (a github.io address to a custom domain, http to https) is followed; the address
   that served the bytes is the final address. Prints {url, final_url, status, sha256, attempts} on success and appends
   url=<final address> to $GITHUB_OUTPUT, so that the browser check opens the address whose bytes were checked.
   Exit 0: the bytes match; 1: they never did; 2: usage error. */
const crypto = require('node:crypto');

const usage = (m) => { console.error(`release-check: ${m}\nUsage: node scripts/release-check.js --url <http(s) address> --sha256 <hex>`); process.exit(2); };
const count = (name, fallback) => { const v = process.env[name]; if (v == null || v === '') return fallback; if (!/^\d+$/.test(v)) usage(`${name} must be a whole number`); return Number(v); };

async function check(url, expected, { attempts, delay }) {
  let last = 'no answer';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const res = await fetch(url, { headers: { 'cache-control': 'no-cache' }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
      const body = Buffer.from(await res.arrayBuffer()), sha256 = crypto.createHash('sha256').update(body).digest('hex');
      if (res.status === 200 && sha256 === expected) return { ok: true, result: { url, final_url: res.url || url, status: res.status, sha256, attempts: attempt } };
      last = `HTTP ${res.status}, ${body.length} bytes with SHA-256 ${sha256}, expected ${expected}`;
    } catch (e) { last = e.message; }
    console.error(`release-check: attempt ${attempt} of ${attempts}: ${last}`);
  }
  return { ok: false, last };
}

if (require.main === module) {
  const o = {}, argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--url', '--sha256'].includes(argv[i]) || argv[i + 1] == null) usage(`unexpected argument ${argv[i]}`);
    o[argv[i].slice(2)] = argv[i + 1];
  }
  if (!/^https?:\/\/\S+$/.test(o.url || '')) usage('--url needs an http(s) address');
  if (!/^[0-9a-f]{64}$/.test(o.sha256 || '')) usage('--sha256 needs a SHA-256 hex digest');
  const opts = { attempts: Math.max(1, count('RELEASE_CHECK_ATTEMPTS', 20)), delay: count('RELEASE_CHECK_DELAY_MS', 15000) };
  check(o.url, o.sha256, opts).then((r) => {
    if (r.ok) {
      console.log(JSON.stringify(r.result));
      if (process.env.GITHUB_OUTPUT) require('node:fs').appendFileSync(process.env.GITHUB_OUTPUT, `url=${r.result.final_url}\n`);
    }
    else console.error(`release-check: ${o.url} does not serve the verified page: ${r.last}`);
    process.exitCode = r.ok ? 0 : 1;
  });
}

module.exports = { check };
