'use strict';

// URL bar suggestions. Kept out of main.js so the filter and its ranking can be
// tested without Electron. The shell asks on every keystroke; this module
// decides what matches and in which order.

const LIMIT = 8;

const text = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

// A person types "example.com", not "https://www.example.com/". Comparing the
// bare address makes both forms match the same rows.
function bareUrl(url) {
  return text(url)
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/$/, '');
}

// 0 = no match. Higher is a better match: an exact field beats a prefix, a
// prefix beats a word or path boundary, and any boundary beats a substring.
function scoreField(field, q) {
  const s = text(field).toLowerCase();
  if (!s) return 0;
  const at = s.indexOf(q);
  if (at < 0) return 0;
  if (at === 0) return s.length === q.length ? 1000 : 800;
  if (/[\s\-_./?&=:#]/.test(s[at - 1])) return 500;
  return 300;
}

function scoreEntry(entry, q) {
  const title = scoreField(entry && entry.title, q);
  const url = scoreField(bareUrl(entry && entry.url), q);
  return Math.max(title, url);
}

const item = (type, entry) => ({
  type,
  url: text(entry && entry.url),
  title: text(entry && entry.title) || text(entry && entry.url)
});

// Newest first, one row per address. An empty address has no query to filter
// against, so it shows this recent list.
function recent(history, limit) {
  const out = [];
  const seen = new Set();
  for (let i = history.length - 1; i >= 0 && out.length < limit; i--) {
    const e = history[i];
    if (!e || !e.url || seen.has(e.url)) continue;
    seen.add(e.url);
    out.push(item('history', e));
  }
  return out;
}

function search(history, bookmarks, q, limit = LIMIT) {
  const query = text(q).trim().toLowerCase();
  const hs = Array.isArray(history) ? history : [];
  const bs = Array.isArray(bookmarks) ? bookmarks : [];
  const max = Math.max(1, Math.floor(Number(limit) || LIMIT));
  if (!query) return recent(hs, max);

  const ranked = [];
  const seen = new Set();
  for (const b of bs) {
    if (!b || !b.url || seen.has(b.url)) continue;
    const score = scoreEntry(b, query);
    if (!score) continue;
    seen.add(b.url);
    ranked.push({ ...item('bookmark', b), score, ts: Number(b.ts) || 0 });
  }
  for (let i = hs.length - 1; i >= 0; i--) {
    const h = hs[i];
    if (!h || !h.url || seen.has(h.url)) continue;
    const score = scoreEntry(h, query);
    if (!score) continue;
    seen.add(h.url);
    ranked.push({ ...item('history', h), score, ts: Number(h.ts) || 0 });
  }

  // Best match first. On a tie a bookmark wins, then the newer visit. This is
  // what makes "ggd" put "GGD Page" above an entry that merely contains it.
  ranked.sort((a, b) => b.score - a.score ||
    (a.type === b.type ? 0 : a.type === 'bookmark' ? -1 : 1) ||
    b.ts - a.ts);
  return ranked.slice(0, max).map(({ type, url, title }) => ({ type, url, title }));
}

// The inline completion drawn after the typed text: the rest of the first row.
// Empty when there is nothing to add, when the text is already a scheme, a
// localhost name or a path, or when a row is selected by keyboard. The bar
// keeps only the typed text, so accepting the fill is appending this string.
function inlineFill(typed, items, opts) {
  if (opts && opts.selected) return '';
  const value = text(typed);
  if (!value) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return '';
  if (/^localhost(?:[:/]|$)/i.test(value)) return '';
  if (/[\/\\]/.test(value)) return '';
  const first = Array.isArray(items) ? items[0] : null;
  if (!first || first.notice) return '';
  const low = value.toLowerCase();
  const title = text(first.title);
  if (title && title.toLowerCase().startsWith(low)) return title.slice(value.length);
  const url = bareUrl(text(first.url));
  if (url && url.toLowerCase().startsWith(low)) return url.slice(value.length);
  return '';
}

module.exports = { search, inlineFill, bareUrl, scoreField, LIMIT };
