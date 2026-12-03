'use strict';
// Files a CLI command writes on request: a whole document in place of the previous one, or a new directory of files.
// An existing document the process may not write is refused with the error a direct write gives, before anything
// changes. A replaced regular file with one link is published by rename: a reader sees the previous document or the
// complete new one, and a failed write leaves the previous bytes and removes what this call created. A file with
// several hard links, or a special file, is written in place without that guarantee. Two processes writing one
// document do not merge their edits: the last complete one stays. A report is published at the destination it was
// checked at: a name that another program points elsewhere meanwhile is not followed to a file that was not checked.
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const LINK_LIMIT = 40;

// The file a path names after its symbolic links, with its lstat, or null when nothing is there yet.
function followLinks(file) {
  let target = path.resolve(file);
  for (let i = 0; i < LINK_LIMIT; i++) {
    let stat;
    try { stat = fs.lstatSync(target); } catch (e) { if (e.code === 'ENOENT') return { target, stat: null }; throw e; }
    if (!stat.isSymbolicLink()) return { target, stat };
    target = path.resolve(path.dirname(target), fs.readlinkSync(target));
  }
  fs.statSync(file);                            // the system reports the link loop
  return { target, stat: null };
}

// Remove a path only while it is still the file or directory this call created.
function removeOwn(entry) {
  try {
    const stat = fs.lstatSync(entry.path);
    if (stat.dev !== entry.dev || stat.ino !== entry.ino) return;
    if (entry.directory) fs.rmdirSync(entry.path); else fs.unlinkSync(entry.path);
  } catch (e) { /* already gone or no longer empty: it is not ours to remove */ }
}

// Create file exclusively and write bytes. mode null keeps the permissions the umask allows; otherwise the file is opened
// with mode, narrowed by the umask, and then given exactly mode. Returns its identity; on failure the partial file is
// removed and the error is thrown.
function createFile(file, bytes, mode = null) {
  const fd = fs.openSync(file, 'wx', mode == null ? 0o666 : mode);
  const stat = fs.fstatSync(fd), own = { path: file, dev: stat.dev, ino: stat.ino };
  let open = true;
  try {
    if (mode != null) fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    open = false; fs.closeSync(fd);
  } catch (e) {
    if (open) try { fs.closeSync(fd); } catch (_) { /* the write error is the one to report */ }
    removeOwn(own); throw e;
  }
  return own;
}
const temporaryName = (file) => path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);

// Write bytes as the document at file. A symbolic link is followed and stays; the document it names is replaced.
// An existing regular file must be writable by this process, as the system decides when it is opened for writing;
// otherwise that error is thrown and nothing changes. An existing single-link regular file is replaced by rename from
// a temporary file in its directory, keeping its permissions and, where the system allows, its owner. A file with
// several hard links keeps its inode: the new bytes are written through it, so every name shows them, without the
// guarantee of a rename: a failed write can leave it partly written. A missing file is created with the permissions
// the umask allows; a device or other special file is written through as before.
function replaceDocument(file, bytes) {
  const { target, stat } = followLinks(file);
  if (stat && stat.isFile()) fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY));   // opens without truncating
  if (stat && (!stat.isFile() || stat.nlink > 1)) { fs.writeFileSync(target, bytes); return; }
  publish(replacement(target, stat, bytes), target);
}

// The complete new bytes for target in a temporary file beside it, with the permissions and, where the system allows,
// the owner of the file stat describes, or those the umask allows when stat is null.
function replacement(target, stat, bytes) {
  const temporary = temporaryName(target), own = createFile(temporary, bytes, stat ? stat.mode & 0o7777 : null);
  try {
    if (stat && typeof process.getuid === 'function' && typeof process.getgid === 'function'
      && (stat.uid !== process.getuid() || stat.gid !== process.getgid())) {
      try { fs.chownSync(temporary, stat.uid, stat.gid); } catch (e) { /* only the owner may give a file away */ }
    }
  } catch (e) { removeOwn(own); throw e; }
  return own;
}

const PUBLISH_ATTEMPTS = 5;
// Write bytes as the report at file, as replaceDocument does, once accept(target, stat) has seen the file that will be
// replaced: target is the path file names after its links, stat the fstat of the file opened there, or null when
// nothing is there yet. accept throws to refuse, and then nothing changes. The bytes go to that same file or entry: a
// file with several links or a special file is written through the descriptor that was checked, and a rename replaces
// the entry at target, never the file a link made there since names. A name that stops being a link while it is
// followed is resolved again.
function publishReport(file, bytes, accept) {
  for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
    let named;
    try { named = followLinks(file); } catch (e) { if (e.code === 'EINVAL') continue; throw e; }
    const { target } = named;
    if (!named.stat) { accept(target, null); publish(replacement(target, null, bytes), target); return; }
    const fd = fs.openSync(target, fs.constants.O_WRONLY);                      // opens without truncating
    try {
      const stat = fs.fstatSync(fd);
      accept(target, stat);
      if (!stat.isFile() || stat.nlink > 1) { if (stat.isFile()) fs.ftruncateSync(fd, 0); fs.writeFileSync(fd, bytes); return; }
      publish(replacement(target, stat, bytes), target); return;
    } finally { fs.closeSync(fd); }
  }
  throw Object.assign(new Error(`${file} kept changing while the report was written`), { code: 'EAGAIN' });
}
function publish(own, target) { try { fs.renameSync(own.path, target); } catch (e) { removeOwn(own); throw e; } }

// Systems that cannot link a second name to a file.
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);
// Write bytes as a new document at file, never over anything there: a file, a directory, or a symbolic link, also one
// that points nowhere. → true when created, false when the path was taken; then nothing changes. The complete bytes
// are written to a temporary file beside it and linked to the name in one step, so a reader sees no file or the whole
// one, and of several callers for one path exactly one creates it. Where the system cannot link, the file is created
// exclusively and written in place. A failure removes what this call created and throws.
function createDocument(file, bytes) {
  const target = path.resolve(file);
  try { fs.lstatSync(target); return false; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const own = createFile(temporaryName(target), bytes);
  try { fs.linkSync(own.path, target); } catch (e) {
    removeOwn(own);
    if (e.code === 'EEXIST') return false;
    if (!NO_HARD_LINKS.has(e.code)) throw e;
    try { createFile(target, bytes); } catch (x) { if (x.code === 'EEXIST') return false; throw x; }
    return true;
  }
  removeOwn(own);
  return true;
}

// Create directory dir holding files, an ordered list of [name, bytes]. The directory is reserved by an exclusive mkdir,
// so of several callers for one path exactly one proceeds; the others get false and change nothing. The last file
// appears by rename after the others are complete: a reader takes the directory as ready once that file exists.
// Missing parents are created. On failure, every file and directory this call created is removed and the error is thrown.
function createDirectory(dir, files) {
  const target = path.resolve(dir), parent = path.dirname(target);
  const firstParent = fs.mkdirSync(parent, { recursive: true });
  const created = [];
  const undo = () => {
    for (const entry of created.reverse()) removeOwn(entry);
    if (firstParent) for (let d = parent; d.length >= firstParent.length; d = path.dirname(d)) try { fs.rmdirSync(d); } catch (e) { break; }
  };
  try { fs.mkdirSync(target); } catch (e) {
    undo();
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    const stat = fs.lstatSync(target); created.push({ path: target, dev: stat.dev, ino: stat.ino, directory: true });
    files.forEach(([name, bytes], i) => {
      const file = path.join(target, name);
      if (i < files.length - 1) { created.push(createFile(file, bytes)); return; }
      const temporary = temporaryName(file), own = createFile(temporary, bytes); created.push(own);
      fs.renameSync(temporary, file); own.path = file;
    });
  } catch (e) { undo(); throw e; }
  return true;
}

module.exports = { replaceDocument, publishReport, createDirectory, createDocument };
