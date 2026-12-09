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

module.exports = { THEME_MESSAGE, embedOptions, themeMessage, caseQuery, editorHref };
