'use strict';
// The page inside another page: ?embed=1 shows only the diagram, the run controls, the case card and the metrics, with
// a link back to the full editor. The query also names a theme, a speed and whether the run starts by itself, and the
// host page may switch the theme later with a message. Pure functions of their arguments: ui/ui.js applies them.

// The type of the message a host page posts to switch the theme, with theme: 'light' or 'dark'.
const THEME_MESSAGE = 'drylay:theme'; // rename: keep: the protocol name embedding pages send
const THEMES = ['light', 'dark'];
const SPEEDS = [1, 4, 16];
const flag = (v) => v === '1' || v === 'true';

// The options a page address names. query: URLSearchParams. An unknown value is ignored and the default stays.
function embedOptions(query) {
  const theme = query.get('theme'), speed = Number(query.get('speed'));
  return {
    embed: flag(query.get('embed')),
    theme: THEMES.includes(theme) ? theme : null,
    speed: SPEEDS.includes(speed) && /^\d+$/.test(query.get('speed')) ? speed : 1,
    autorun: flag(query.get('autorun')),
  };
}

// The theme a host page asks for, or null when the message is anything else.
function themeMessage(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.type !== THEME_MESSAGE) return null;
  return THEMES.includes(data.theme) ? data.theme : null;
}

// The query of a case link: lang first when the address names one, then the case, the variant when not A, then the
// embedding options the page is shown with, so a variant switch stays embedded in the same theme.
function caseQuery({ slug, variant = 'a', lang = null, embed = false, theme = null }) {
  const q = new URLSearchParams();
  if (lang) q.set('lang', lang);
  q.set('case', slug);
  if (variant !== 'a') q.set('variant', variant);
  if (embed) q.set('embed', '1');
  if (THEMES.includes(theme)) q.set('theme', theme);
  return q.toString();
}

// The full editor for what the embedded page shows: the open case and its variant, or the shared scenario of the hash.
// base: the site address, e.g. https://drylay.tech/.
function editorHref(base, { slug = null, variant = 'a', lang = 'en', hash = '' } = {}) {
  const url = new URL(base), q = new URLSearchParams();
  if (slug) { q.set('case', slug); q.set('variant', variant || 'a'); }
  q.set('lang', lang);
  url.search = q.toString();
  if (!slug && typeof hash === 'string' && hash.startsWith('#s=')) url.hash = hash;
  return url.href;
}

const escAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The iframe URL for an embedded case or shared scenario.
function embedUrl(base, { slug = null, variant = 'a', lang = null, theme = null, autorun = false, hash = '' } = {}) {
  const url = new URL(base);
  url.search = '';
  url.hash = '';
  const q = new URLSearchParams();
  if (lang === 'en' || lang === 'ru') q.set('lang', lang);
  if (slug) {
    q.set('case', slug);
    if (variant === 'b') q.set('variant', 'b');
  }
  q.set('embed', '1');
  if (THEMES.includes(theme)) q.set('theme', theme);
  if (autorun) q.set('autorun', '1');
  url.search = q.toString();
  if (!slug && typeof hash === 'string' && hash.startsWith('#s=')) url.hash = hash;
  return url.href;
}

// A ready-to-paste <iframe> snippet for blogs, docs and RFCs.
function embedSnippet(src, { title = 'Drylay', height = 560 } = {}) {
  const h = Number.isFinite(+height) && +height > 0 ? Math.round(+height) : 560;
  return `<iframe src="${escAttr(src)}" title="${escAttr(title || 'Drylay')}" width="100%" height="${h}" style="border:1px solid #d7d7dc;border-radius:8px" loading="lazy"></iframe>`;
}

module.exports = { THEME_MESSAGE, embedOptions, themeMessage, caseQuery, editorHref, embedUrl, embedSnippet };
