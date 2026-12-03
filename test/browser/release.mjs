// Suite "release": what a visitor gets at a published address. The page the browser fetched is the verified page, and a
// reference run in Chromium gives the numbers of the CLI of the same revision.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { checks as baseline } from './baseline.mjs';

const reference = baseline.find((c) => c.name.startsWith('gateway imported through the JSON dialog'));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
// The verified page: the artifact under test, or drylay.html of the checked-out revision for a published address.
const verified = (target, repo) => readFileSync(target.file || path.join(repo, 'drylay.html'));

// The bytes the page itself can fetch again from its address.
async function served(page) {
  return page.evaluate(async () => {
    const res = await fetch(location.href, { cache: 'no-store' }), digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer());
    return { status: res.status, sha256: [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('') };
  });
}

export const checks = [
  {
    name: 'the address serves the verified page byte for byte',
    targets: ['http', 'url'],
    async run({ target, open, repo }) {
      const { page } = await open(), got = await served(page);
      assert.deepEqual(got, { status: 200, sha256: sha256(verified(target, repo)) });
    },
  },
  { ...reference, name: `reference run: ${reference.name}` },
];
