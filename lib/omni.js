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

// History keeps a row per visit, except consecutive visits may share a row.
const visitsOf = (entry) => Math.max(1, Number.isSafeInteger(entry.visits) ? entry.visits : 1);

function siteFor(url) {
  try {
    const u = new URL(url);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return { name: u.host.replace(/^www\./i, ''), root: u.origin + '/', secure: u.protocol === 'https:' };
  } catch { return null; }
}

// For a hostname prefix, the site itself competes by all its visits, not by
// which of its individual links happened to be opened last.
function siteSuggestions(history, query) {
  if (!/^[a-z0-9.-]+$/i.test(query) || /^localhost$/i.test(query)) return [];
  const sites = new Map();
  for (let i = history.length - 1; i >= 0; i--) {
    const e = history[i];
    if (!e?.url) continue;
    const site = siteFor(e.url);
    if (!site || !site.name.toLowerCase().startsWith(query)) continue;
    const prev = sites.get(site.name);
    if (prev) {
      prev.visits += visitsOf(e);
      // Prefer a known HTTPS origin, not an invented scheme or a deeper URL.
      if (site.secure && !prev.secure) {
        prev.secure = true;
        prev.url = site.root;
      }
    } else {
      sites.set(site.name, {
        type: 'history', title: site.name, url: site.root, site: true,
        secure: site.secure, visits: visitsOf(e), ts: Number(e.ts) || 0,
        score: site.name.toLowerCase() === query ? 2000 : 1800
      });
    }
  }
  return [...sites.values()];
}

function search(history, bookmarks, q, limit = LIMIT) {
  const query = text(q).trim().toLowerCase();
  const hs = Array.isArray(history) ? history : [];
  const bs = Array.isArray(bookmarks) ? bookmarks : [];
  const max = Math.max(1, Math.floor(Number(limit) || LIMIT));
  if (!query) return recent(hs, max);

  const ranked = siteSuggestions(hs, query);
  const seen = new Set(ranked.map((row) => row.url));
  const visits = new Map();
  for (const entry of hs) {
    if (entry?.url) visits.set(entry.url, (visits.get(entry.url) || 0) + visitsOf(entry));
  }
  for (const b of bs) {
    if (!b || !b.url || seen.has(b.url)) continue;
    const score = scoreEntry(b, query);
    if (!score) continue;
    seen.add(b.url);
    ranked.push({ ...item('bookmark', b), score, visits: visits.get(b.url) || 0, ts: Number(b.ts) || 0 });
  }
  for (let i = hs.length - 1; i >= 0; i--) {
    const h = hs[i];
    if (!h || !h.url || seen.has(h.url)) continue;
    const score = scoreEntry(h, query);
    if (!score) continue;
    seen.add(h.url);
    ranked.push({ ...item('history', h), score, visits: visits.get(h.url) || 0, ts: Number(h.ts) || 0 });
  }

  // Relevance first (including direct site matches), then bookmarks, visit
  // frequency and recency. An empty query still shows only recent history.
  ranked.sort((a, b) => b.score - a.score ||
    (a.type === b.type ? 0 : a.type === 'bookmark' ? -1 : 1) ||
    b.visits - a.visits || b.ts - a.ts);
  return ranked.slice(0, max).map(({ type, url, title, site }) =>
    site ? { type, url, title, site } : { type, url, title });
}

// Inline completion offers a whole site (not a history path), or a search title.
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
  if (first.site) {
    const host = siteFor(first.url)?.name || '';
    return host.toLowerCase().startsWith(low) ? host.slice(value.length) : '';
  }
  const host = siteFor(first.url)?.name || '';
  if (host.toLowerCase().startsWith(low)) return host.slice(value.length);
  const title = text(first.title);
  if (!value.includes('.') && title.toLowerCase().startsWith(low)) return title.slice(value.length);
  return '';
}

module.exports = { search, inlineFill, bareUrl, scoreField, LIMIT };
