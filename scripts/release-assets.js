#!/usr/bin/env node
'use strict';
/* Make the downloads of a GitHub release: the standalone page and the npm archive of the official edition.
   node scripts/release-assets.js <tag> <new or empty directory>
   The tag must be v<version> of package.json, so a release never carries an archive with another version. npm pack
   builds the page (the prepare step); the page beside the archive is the one inside it. Prints each file with its size
   and SHA-256. Exit 0: the assets are written; 1: the tag, edition or directory is wrong; 2: usage error. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { OFFICIAL_EDITION } = require('../ui/storage.js');
const { projectName } = require('../build.js');

const root = path.join(__dirname, '..');
const fail = (message, code = 1) => { console.error(`release-assets: ${message}`); process.exit(code); };

const [tag, out] = process.argv.slice(2);
if (!tag || !out || process.argv.length > 4) fail('Usage: node scripts/release-assets.js <tag> <directory>', 2);
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (tag !== `v${pkg.version}`) fail(`the release tag ${tag} does not name the package version. Tag this release v${pkg.version} or change "version" in package.json.`);
const dir = path.resolve(out);
if (fs.existsSync(dir) && fs.readdirSync(dir).length) fail(`${dir} is not empty.`);

fs.mkdirSync(dir, { recursive: true });
const [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', dir], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
const archive = path.join(dir, path.basename(filename)), pageName = projectName(pkg) + '.html';
const { editionId } = require(path.join(root, 'edition.js'));
if (editionId !== OFFICIAL_EDITION) {
  fs.rmSync(dir, { recursive: true, force: true });
  fail(`the checkout is built as edition ${editionId}. Release assets are the official edition ${OFFICIAL_EDITION}: run node build.js first.`);
}
const page = execFileSync('tar', ['-xzOf', archive, `package/${pageName}`]);
fs.writeFileSync(path.join(dir, pageName), page);

for (const name of fs.readdirSync(dir).sort()) {
  const bytes = fs.readFileSync(path.join(dir, name));
  console.log(`${name}  ${bytes.length} bytes  sha256 ${crypto.createHash('sha256').update(bytes).digest('hex')}`);
}
