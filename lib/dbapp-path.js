// Resolve a dbapp URL path against the app directory. The old check used a
// bare startsWith, so an encoded slash could climb to a sibling directory whose
// name shared the same prefix (darkblood2, darkblood-backup, ...).
const path = require('path');

const resolveDbappPath = (root, rel) => {
  const file = path.resolve(root, rel);
  const out = path.relative(root, file);
  if (!out || out === '..' || out.startsWith('..' + path.sep) || path.isAbsolute(out)) return null;
  return file;
};

// The protocol handler serves only the UI a dbapp page actually needs, so a
// dbapp:// link cannot display main.js, package.json or node_modules.
const DBAPP_ASSETS = new Set([
  'index.html', 'newtab.html', 'settings.html', 'history.html', 'scripts.html', 'notes.html',
  'downloads.html', 'bookmarks.html',
  'style.css', 'hooks.js', 'renderer.js'
]);
const isDbappAsset = (rel) => DBAPP_ASSETS.has(String(rel));

// The internal UI belongs to one host. Serving it under dbapp://anything-else
// only gives a page a copy of the shell without the relay gate that makes it
// privileged, but there is no reason to serve it there at all.
const isDbappUrl = (value) => {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'dbapp:' && u.host === 'browser';
  } catch { return false; }
};

// The shell window carries the full browser preload, so only the browser UI may
// load in it. will-navigate / will-redirect consult this before letting a link,
// redirect or dropped file replace the chrome with a page that would inherit
// window.darkblood.
const isShellUrl = (value) => {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'dbapp:' && u.host === 'browser' && u.pathname === '/index.html';
  } catch { return false; }
};

module.exports = { resolveDbappPath, isDbappAsset, isDbappUrl, isShellUrl, DBAPP_ASSETS };
