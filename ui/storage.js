'use strict';
// Where the editor keeps its draft. The official edition keeps the key it always had, drylay.v1, at every address. Any
// other edition keys the draft by its ID and its installation: the folder of the page over HTTP(S), the page file itself
// when it is opened from disk. Two installations of one edition on one origin never pick up each other's draft.

// The ID of the official edition. A renamed fork is another edition, so scripts/rename.js leaves this line as it is.
const OFFICIAL_EDITION = 'drylay'; // rename: keep

// The installation a page address belongs to, the file without query or fragment for a page opened from disk. Over
// HTTP(S) it is the folder: /one/, /one/index.html?x#y and /one/acme.html are all '/one/'. A last segment that is not an
// HTML page is a mount without its trailing slash, as a reverse proxy serves it: /one is '/one/' too, never the root.
// The browser already keeps every origin apart.
function installation(href) {
  const url = new URL(href);
  if (url.protocol === 'file:') return `file://${url.host}${url.pathname}`;
  const path = url.pathname, last = path.slice(path.lastIndexOf('/') + 1);
  return /\.html?$/i.test(last) ? path.slice(0, path.length - last.length) : last ? path + '/' : path;
}

function draftKey(editionId, href) {
  return editionId === OFFICIAL_EDITION ? `${OFFICIAL_EDITION}.v1` : `${editionId}.v1:${installation(href)}`;
}

// The draft of this installation. storage() returns the Storage object; it may throw or return nothing when the browser
// denies storage. read() gives null whenever no draft can be read. write() throws when the draft was not saved, so the
// editor can say so; a refused write leaves the stored draft as it was.
function draftStore(editionId, href, storage = () => globalThis.localStorage) {
  const key = draftKey(editionId, href);
  const area = () => {
    const found = storage();
    if (!found) throw new Error('Storage is not available.');
    return found;
  };
  return {
    key,
    read() {
      try { return area().getItem(key); } catch { return null; }
    },
    write(text) { area().setItem(key, text); },
  };
}

module.exports = { OFFICIAL_EDITION, draftKey, draftStore };
