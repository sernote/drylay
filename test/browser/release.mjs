// Suite "release": what a visitor gets at a published address. The page the browser fetched is the verified page, and a
// reference run in Chromium gives the numbers of the CLI of the same revision. Against a local artifact the whole release
// path is also rehearsed on 127.0.0.1: the publish step of ci.yml and the jobs of pages.yml, with Chromium as the browser check.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { checks as baseline } from './baseline.mjs';

const require = createRequire(import.meta.url);
const reference = baseline.find((c) => c.name.startsWith('gateway imported through the JSON dialog'));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
// The verified page: the artifact under test, or drylay.html of the checked-out revision for a published address.
const verified = (target, repo) => readFileSync(target.file || path.join(repo, 'drylay.html'));

// The bytes the page itself can fetch again from its address, and the release marker of a rehearsal page.
async function served(page) {
  return page.evaluate(async () => {
    const res = await fetch(location.href, { cache: 'no-store' }), digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer());
    return { status: res.status, sha256: [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join(''),
      marker: document.querySelector('meta[name="drylay-rehearsal"]')?.content ?? null };
  });
}

export const checks = [
  {
    name: 'the address serves the verified page byte for byte',
    targets: ['http', 'url'],
    async run({ target, open, repo }) {
      const { page } = await open(), got = await served(page);
      assert.deepEqual({ status: got.status, sha256: got.sha256 }, { status: 200, sha256: sha256(verified(target, repo)) });
    },
  },
  { ...reference, name: `reference run: ${reference.name}` },
  {
    name: 'rehearsal: A, B, a late A and a rollback to A serve A, B, B, A, each publication checked in Chromium; a wrong hash changes nothing',
    targets: ['http'],
    async run({ target, open, repo }) {
      const { rehearsal, variant, readWorkflow } = require('../release-rehearsal.js');
      const A = 'a'.repeat(40), B = 'b'.repeat(40), bytes = verified(target, repo), pageA = variant(bytes, 'A'), pageB = variant(bytes, 'B'), checked = [];
      // The browser step of the post-deployment check: the marker of the page Pages reported, then the reference run there.
      const browser = async ({ url }) => {
        const { page } = await open({ href: url }), got = await served(page);
        checked.push(got.marker);
        await reference.run({ repo, open: (o = {}) => open({ ...o, href: url }) });
      };
      const r = await rehearsal({ browser, workflows: { ci: readWorkflow('ci.yml'), pages: readWorkflow('pages.yml') }, env: { RELEASE_CHECK_ATTEMPTS: '2', RELEASE_CHECK_DELAY_MS: '50' } });
      try {
        r.commit(A, pageA); r.commit(B, pageB);
        r.push(A); const a = await r.mainRun(A);
        let b;
        const late = await r.mainRun(A, { whileQueued: async () => { r.push(B); b = await r.mainRun(B); } });
        const wrong = await r.rollback({ sha: A, sha256: sha256(pageB), runId: a.id });
        const back = await r.rollback({ sha: A, sha256: sha256(pageA), runId: a.id });
        assert.deepEqual([a, b, late, wrong, back].map((x) => sha256(x.served)), [pageA, pageB, pageB, pageB, pageA].map(sha256));
        assert.deepEqual([a, b, late, wrong, back].map((x) => x.conclusion), ['success', 'success', 'success', 'failure', 'success']);
        assert.deepEqual(checked, ['A', 'B', 'A'], 'Chromium checked each publication at the reported address');
        assert.deepEqual(r.api.records().map((d) => [d.sha, d.payload.mode]), [[A, 'main'], [B, 'main'], [A, 'rollback']]);
      } finally { await r.close(); }
    },
  },
  {
    name: 'rehearsal: an address that redirects to another origin is checked in Chromium where the bytes were checked',
    targets: ['http'],
    async run({ target, open, repo }) {
      const { rehearsal, variant, readWorkflow } = require('../release-rehearsal.js');
      const A = 'a'.repeat(40), bytes = variant(verified(target, repo), 'A'), seen = [];
      const browser = async ({ url }) => {
        const { page } = await open({ href: url }), got = await served(page);
        seen.push([page.url(), got.sha256]);
        await reference.run({ repo, open: (o = {}) => open({ ...o, href: url }) });
      };
      const r = await rehearsal({ browser, workflows: { ci: readWorkflow('ci.yml'), pages: readWorkflow('pages.yml') }, host: { redirect: true },
        env: { RELEASE_CHECK_ATTEMPTS: '2', RELEASE_CHECK_DELAY_MS: '50' } });
      try {
        r.commit(A, bytes); r.push(A);
        const run = await r.mainRun(A), failed = Object.values(run.jobs).flatMap((j) => j.steps).filter((s) => s.result === 'failure');
        assert.equal(run.conclusion, 'success', failed.map((s) => `${s.step}: ${s.stderr}`).join('\n'));
        assert.deepEqual(seen, [[r.host.canonical, sha256(bytes)]]);
      } finally { await r.close(); }
    },
  },
];
