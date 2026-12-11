// Proton Pass as the real Chrome extension.
//
// darkblood does not store passwords. It loads Proton AG's own MV3 extension
// into the normal session only; Proton Pass keeps and encrypts the vault, and
// the user signs in through the extension itself.
//
// The extension needs a few Chrome APIs Electron leaves out. POLYFILL_JS adds
// only those, and only when they are missing, in an extension page. It runs on
// dom-ready for pages under chrome-extension://<id>/.
//
// Source: Chrome Web Store, id ghmbeldphafepmbegfdlkpapadhbakde.
// The files are not committed (see extensions/README.md).

const PROTON_PASS_ID = 'ghmbeldphafepmbegfdlkpapadhbakde';
const PROTON_VPN_ID = 'jplgfhpmjnbigmhklmmbgecoobifkmpa';

const POLYFILL_JS = `(() => {
  if (typeof chrome !== 'object' || !chrome) return;
  try {
    if (chrome.__dbExtensionPolyfill) return;
    chrome.__dbExtensionPolyfill = true;
  } catch (e) { return; }
  const noopEvent = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; } });

  // proton passes uses alarms for autolock and periodic refresh
  if (!chrome.alarms) {
    const timers = new Map();
    const listeners = [];
    const fire = (name) => {
      for (const fn of listeners) { try { fn({ name: name, scheduledTime: Date.now() }); } catch (e) {} }
    };
    chrome.alarms = {
      create(name, info) {
        if (typeof name === 'object') { info = name; name = ''; }
        name = String(name || '');
        if (timers.has(name)) clearTimeout(timers.get(name));
        const delay = info && info.when ? Math.max(0, info.when - Date.now())
          : info && info.delayInMinutes ? info.delayInMinutes * 60000
          : info && info.periodInMinutes ? info.periodInMinutes * 60000 : 0;
        timers.set(name, setTimeout(() => { timers.delete(name); fire(name); }, delay));
      },
      clear(name) { const t = timers.get(String(name || '')); if (t) clearTimeout(t); timers.delete(String(name || '')); return Promise.resolve(true); },
      clearAll() { for (const t of timers.values()) clearTimeout(t); timers.clear(); return Promise.resolve(true); },
      get(name) { return Promise.resolve(timers.has(String(name || '')) ? { name: String(name || '') } : undefined); },
      getAll() { return Promise.resolve([...timers.keys()].map((n) => ({ name: n }))); },
      onAlarm: { addListener(fn) { listeners.push(fn); }, removeListener(fn) { const i = listeners.indexOf(fn); if (i !== -1) listeners.splice(i, 1); }, hasListener(fn) { return listeners.includes(fn); } }
    };
  }

  // storage.session is memory only: a session must not outlive the app
  if (!chrome.storage) chrome.storage = {};
  if (!chrome.storage.session) {
    const data = new Map();
    const area = {
      get(keys) {
        if (keys === null || keys === undefined) return Promise.resolve(Object.fromEntries(data));
        const out = {};
        const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
        for (const k of list) if (data.has(k)) out[k] = data.get(k);
        return Promise.resolve(out);
      },
      set(items) { for (const [k, v] of Object.entries(items || {})) data.set(k, v); return Promise.resolve(); },
      remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) data.delete(k); return Promise.resolve(); },
      clear() { data.clear(); return Promise.resolve(); },
      onChanged: noopEvent()
    };
    chrome.storage.session = area;
  }

  // permissions are granted by the app itself; every request is accepted
  if (!chrome.permissions) {
    chrome.permissions = {
      contains() { return Promise.resolve(true); },
      request() { return Promise.resolve(true); },
      remove() { return Promise.resolve(true); },
      getAll() { return Promise.resolve({ permissions: [], origins: [] }); },
      onAdded: noopEvent(), onRemoved: noopEvent()
    };
  }

  // offscreen documents do not exist in Electron; clipboard work still works
  if (!chrome.offscreen) {
    chrome.offscreen = {
      createDocument() { return Promise.resolve(); },
      closeDocument() { return Promise.resolve(); },
      hasDocument() { return Promise.resolve(false); },
      Reason: {}
    };
  }

  // webNavigation events are only habits; Electron has no such API
  if (!chrome.webNavigation) {
    chrome.webNavigation = {
      onBeforeNavigate: noopEvent(), onCommitted: noopEvent(), onCompleted: noopEvent(),
      onDOMContentLoaded: noopEvent(), onErrorOccurred: noopEvent(), onHistoryStateUpdated: noopEvent(),
      getAllFrames() { return Promise.resolve([]); },
      getFrame() { return Promise.resolve(null); }
    };
  }
})()`;

// Load the extension into one session. A private session must never call this:
// the vault and its sign-in do not belong in a throwaway profile.
// opts.exists lets a test run without the unpacked files.
async function loadForSession(ses, opts = {}) {
  const log = opts.log || (() => {});
  if (opts.isPrivate) return { ok: false, skipped: true, reason: 'private window' };
  if (!opts.enabled) return { ok: false, skipped: true, reason: 'off in Settings' };
  const exists = opts.exists || ((p) => {
    try { return require('fs').existsSync(p); } catch { return false; }
  });
  if (!opts.dir || !exists(require('path').join(opts.dir, 'manifest.json'))) {
    return { ok: false, skipped: true, reason: 'extension files are not installed' };
  }
  try {
    // a copy installed through the old extension button must not load twice
    const have = ses.extensions && ses.extensions.getExtension ? ses.extensions.getExtension(PROTON_PASS_ID) : null;
    const ext = have || await ses.extensions.loadExtension(opts.dir, { allowFileAccess: false });
    const out = { ok: true, id: ext.id, name: ext.name, version: ext.manifest && ext.manifest.version };
    log('[proton-pass] loaded ' + out.name + ' ' + out.version + ' (' + out.id + ')');
    return out;
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('[proton-pass] failed: ' + msg);
    return { ok: false, error: msg };
  }
}

// Add the polyfills to an extension page (popup, settings, dropdown). Normal
// web pages get nothing: their chrome object is not the extension's.
function installPolyfill(contents, extId = PROTON_PASS_ID) {
  if (!contents || typeof contents.on !== 'function') return;
  contents.on('dom-ready', () => {
    let url = '';
    try { url = contents.getURL() || ''; } catch { return; }
    if (!url.startsWith('chrome-extension://' + extId + '/')) return;
    try { Promise.resolve(contents.executeJavaScript(POLYFILL_JS, true)).catch(() => {}); } catch {}
  });
}

module.exports = { PROTON_PASS_ID, PROTON_VPN_ID, POLYFILL_JS, loadForSession, installPolyfill };
