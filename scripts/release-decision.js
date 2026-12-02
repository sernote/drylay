#!/usr/bin/env node
'use strict';
/* Decide whether a verified artifact may be published. Called under the Pages lock right before deployment.
   decide({mode, verifiedSha, remoteMainSha, expectedSha256, artifactSha256, record}) → {publish, reason}
   - mode "main": publish only the revision that is still the tip of main. An older revision is skipped ("stale").
   - mode "rollback": publish the revision named by a verified release record, whatever main is. Only the record that
     scripts/release-record.js returns after checking the record, its run and its post-deployment check is accepted
     ({verified: true, sha, sha256, runId}); anything else is "untrusted-record".
   - Bytes that differ from the verified hash ("artifact-mismatch") or from the record ("record-mismatch") fail the job.
   Command line: --mode --verified-sha --remote-main-sha --expected-sha256 --artifact <file> [--record <json file>]
   prints the decision as JSON, appends publish=true|false to $GITHUB_OUTPUT and exits 1 on a failing reason.
   --record is read only in rollback mode; a missing file is an untrusted record. */
const FAILURES = new Set(['artifact-mismatch', 'record-mismatch', 'untrusted-record']);
const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
const isSha256 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

function decide({ mode, verifiedSha, remoteMainSha, expectedSha256, artifactSha256, record } = {}) {
  if (mode !== 'main' && mode !== 'rollback') throw new TypeError(`mode must be main or rollback, got ${mode}`);
  if (!isSha(verifiedSha)) throw new TypeError('verifiedSha must be a full commit SHA');
  if (!isSha256(expectedSha256) || !isSha256(artifactSha256)) throw new TypeError('expectedSha256 and artifactSha256 must be SHA-256 hex digests');
  if (artifactSha256 !== expectedSha256) return { publish: false, reason: 'artifact-mismatch' };
  if (mode === 'rollback') {
    if (!record || record.verified !== true || typeof record.runId !== 'string' || !/^\d+$/.test(record.runId)) return { publish: false, reason: 'untrusted-record' };
    return record.sha === verifiedSha && record.sha256 === artifactSha256 ? { publish: true, reason: 'rollback' } : { publish: false, reason: 'record-mismatch' };
  }
  if (!isSha(remoteMainSha)) throw new TypeError('remoteMainSha must be a full commit SHA');
  return remoteMainSha === verifiedSha ? { publish: true, reason: 'current' } : { publish: false, reason: 'stale' };
}

function main(argv) {
  const fs = require('node:fs'), crypto = require('node:crypto'), o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!/^--[a-z0-9-]+$/.test(argv[i]) || argv[i + 1] == null) throw new TypeError(`unexpected argument ${argv[i]}`);
    o[argv[i].slice(2)] = argv[i + 1];
  }
  const artifactSha256 = crypto.createHash('sha256').update(fs.readFileSync(o.artifact)).digest('hex');
  let record;
  if (o.mode === 'rollback' && o.record) { try { record = JSON.parse(fs.readFileSync(o.record, 'utf8')); } catch { record = undefined; } }
  const result = decide({ mode: o.mode, verifiedSha: o['verified-sha'], remoteMainSha: o['remote-main-sha'], expectedSha256: o['expected-sha256'], artifactSha256, record });
  console.log(JSON.stringify({ ...result, sha256: artifactSha256 }));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `publish=${result.publish}\n`);
  return FAILURES.has(result.reason) ? 1 : 0;
}

module.exports = { decide };

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error('release-decision: ' + e.message); process.exitCode = 2; }
}
