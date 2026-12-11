// Page hooks shared by guest webviews (injected from renderer.js) and native
// popup windows (injected from main.js). Keep them in one place: the identity
// surface a page sees must not depend on whether it runs in a tab or a popup.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DB_HOOKS = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
// navigator.userAgentData: Chromium's compiled-in brand list never includes
// "Google Chrome", which Google's sign-in checks. Patch brands to match our
// Chrome UA masquerade.
const UA_HOOK = `(() => {
  if (window.__dbUADone || !navigator.userAgentData) return;
  window.__dbUADone = true;
  const m = navigator.userAgent.match(/Chrome\\/(\\d+(?:\\.\\d+)*)/);
  const major = m ? m[1].split('.')[0] : '156';
  const full = m ? m[1] : '156.0.0.0';
  const brands = [{ brand: 'Not:A-Brand', version: '24' }, { brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }];
  try {
    const uadProto = Object.getPrototypeOf(navigator.userAgentData);
    Object.defineProperty(uadProto, 'brands', { get: () => brands.map((b) => ({ ...b })), configurable: true });
  } catch {}
  try {
    const orig = navigator.userAgentData.getHighEntropyValues.bind(navigator.userAgentData);
    navigator.userAgentData.getHighEntropyValues = (hints) => orig(hints).then((v) => ({
      ...v, brands,
      fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.brand === 'Not:A-Brand' ? b.version : full }))
    }));
  } catch {}
})();`;

// Chrome-ish surface: Electron lacks the PDF plugin (navigator.plugins is
// empty — a classic "browser may not be secure" flag) and may differ on
// webdriver/window.chrome. Present the same surface a real Chrome would.
const CHROMEISH_HOOK = `(() => {
  if (window.__dbChromeish) return;
  window.__dbChromeish = true;
  try { if (navigator.webdriver !== false) Object.defineProperty(navigator, 'webdriver', { get: () => false, configurable: true }); } catch {}
  try {
    if (!navigator.plugins.length) {
      const PDF_NAMES = [['PDF Viewer', 'internal-pdf-viewer'], ['Chrome PDF Viewer', 'internal-pdf-viewer'],
        ['Chromium PDF Viewer', 'internal-pdf-viewer'], ['Microsoft Edge PDF Viewer', 'internal-pdf-viewer'],
        ['WebKit built-in PDF', 'internal-pdf-viewer']];
      const mime = Object.create(MimeType.prototype);
      Object.defineProperties(mime, {
        type: { get: () => 'application/pdf' }, suffixes: { get: () => 'pdf' },
        description: { get: () => 'Portable Document Format' }
      });
      const plugs = PDF_NAMES.map(([name, file]) => {
        const p = Object.create(Plugin.prototype);
        Object.defineProperties(p, {
          name: { get: () => name }, filename: { get: () => file },
          description: { get: () => 'Portable Document Format' }, length: { get: () => 1 },
          item: { value: (i) => (i === 0 ? mime : null) }, namedItem: { value: () => mime }
        });
        p[0] = mime;
        return p;
      });
      mime.enabledPlugin = plugs[0];
      const arr = { length: plugs.length, item: (i) => (i >= 0 && i < plugs.length ? plugs[i] : null),
        namedItem: (n) => plugs.find((p) => p.name === n) || null };
      plugs.forEach((p, i) => { arr[i] = p; });
      arr[Symbol.iterator] = function* () { yield* plugs; };
      Object.defineProperty(Navigator.prototype, 'plugins', { get: () => arr, configurable: true });
      const mimes = Object.assign(Object.create(Object.getPrototypeOf(navigator.mimeTypes)), {
        0: mime, length: 1, item: (i) => (i === 0 ? mime : null), namedItem: (n) => (n === 'application/pdf' ? mime : null)
      });
      mimes[Symbol.iterator] = function* () { yield mime; };
      Object.defineProperty(Navigator.prototype, 'mimeTypes', { get: () => mimes, configurable: true });
    }
  } catch {}
  try {
    const chromeish = { csi: () => ({ startE: Date.now(), onloadT: Date.now(), pageT: 100, tran: 15 }),
      loadTimes: () => ({ requestTime: Date.now() / 1000, startLoadTime: Date.now() / 1000, commitLoadTime: Date.now() / 1000,
        finishDocumentLoadTime: Date.now() / 1000, finishLoadTime: Date.now() / 1000, firstPaintTime: Date.now() / 1000,
        firstPaintAfterLoadTime: 0, navigationType: 'Other', wasFallbacked: false, wasNavigated: true,
        wasNavigatedInDocument: false, wasServerDiff: false, wasFetchedViaSpdy: true, wasServiceWorkerBroughtUp: false }),
      app: { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: () => null, getIsInstalled: () => false, installState: () => 'not_installed', runningState: () => 'cannot_run' } };
    let replaced = false;
    try { Object.defineProperty(window, 'chrome', { get: () => chromeish, configurable: true }); replaced = true; } catch {}
    if (!replaced) { window.chrome = window.chrome || {}; Object.assign(window.chrome, chromeish); }
  } catch {}
})();`;

/* ---------- passkeys: usernameless sign-in ---------- */
// Electron's WebAuthn delegate refuses navigator.credentials.get() with an empty
// allowCredentials — which is exactly how Google's bare "Sign in with a passkey"
// button (and every discoverable flow) asks. The provider already knows this
// profile's credential ids per rpId, so the hook hands them over as an allow
// list. Nothing is faked: the assertion still comes from the virtual
// authenticator, this only fills in which credentials to ask it for.
const PASSKEY_HOOK = (mapJson, loaded) => `(() => {
  if (!window.navigator || !navigator.credentials) return;
  window.__dbPkMap = ${mapJson};
  if (${loaded ? 'true' : 'false'}) window.__dbPkLoaded = true;
  if (window.__dbPkHooked) return;
  window.__dbPkHooked = true;
  const toBytes = (s) => {
    const std = String(s).split('-').join('+').split('_').join('/');
    const mod = std.length % 4;
    const bin = atob(mod ? std + '===='.slice(0, 4 - mod) : std);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const rpMatches = (host) => {
    const map = window.__dbPkMap || {};
    const hits = [];
    for (const rp in map) {
      if (host === rp || host.slice(-(rp.length + 1)) === '.' + rp) hits.push(rp);
    }
    return hits.sort((a, b) => b.length - a.length);
  };
  const used = (rp, kind) => { try { console.log('__db-passkey-used ' + (kind || 'get') + ' ' + (rp || location.hostname)); } catch (e) {} };
  const container = navigator.credentials;
  const origGet = container.get.bind(container);
  const origCreate = container.create.bind(container);
  const runGet = (options) => {
    let label = '';
    let opts = options;
    try {
      const pk = options && options.publicKey;
      if (pk) {
        label = pk.rpId || location.hostname;
        if (!pk.allowCredentials || pk.allowCredentials.length === 0) {
          const hits = rpMatches(location.hostname);
          const entries = [];
          for (const rp of hits) for (const e of (window.__dbPkMap[rp] || [])) entries.push(e);
          if (entries.length) {
            label = hits[0];
            opts = { ...options, publicKey: { ...pk, allowCredentials: entries.map((e) => ({ type: 'public-key', id: toBytes(e.id) })) } };
          }
        }
      }
    } catch (e) {}
    const p = origGet(opts);
    return p && typeof p.then === 'function' ? p.then((r) => { used(label, 'get'); return r; }) : p;
  };
  // The vault is not decrypted for page loads. A get() that arrives before it
  // is available waits here; main reads the vault once, fills __dbPkMap and
  // calls __dbPkResume(). All queued gets then run with the fresh map.
  container.get = function (options) {
    if (window.__dbPkLoaded) return runGet(options);
    const waiters = window.__dbPkWaiters || (window.__dbPkWaiters = []);
    return new Promise((resolve, reject) => {
      waiters.push({ options, resolve, reject });
      if (waiters.length > 1) return;
      window.__dbPkResume = () => {
        window.__dbPkLoaded = true;
        const queued = window.__dbPkWaiters || [];
        window.__dbPkWaiters = [];
        for (const w of queued) {
          try { w.resolve(runGet(w.options)); } catch (e) { w.reject(e); }
        }
      };
      try { console.log('__db-pk-load ' + ((options && options.publicKey && options.publicKey.rpId) || location.hostname)); } catch (e) {}
    });
  };
  container.create = function (options) {
    let label = location.hostname;
    try {
      if (options && options.publicKey && options.publicKey.rp && options.publicKey.rp.id) label = options.publicKey.rp.id;
    } catch (e) {}
    const p = origCreate(options);
    return p && typeof p.then === 'function' ? p.then((r) => { used(label, 'create'); return r; }) : p;
  };
})();`;

  // Only the browser's own dbapp pages may receive the privileged relays.
  // The old check was a URL suffix, so https://evil.example/settings.html
  // looked exactly like the settings page.
  const appPage = (url, name) => {
    try {
      const u = new URL(url);
      return u.protocol === 'dbapp:' && u.host === 'browser' &&
        u.pathname === '/' + name;
    } catch { return false; }
  };

  // One relay poll. The URL and the queued requests come from the same read, so
  // they belong to the same document. A page that navigated away may not hand
  // its requests to privileges meant for the app page, so the relay stops
  // (null) instead of answering them.
  const relayBatch = (snap, name) => {
    if (!snap || typeof snap !== 'object' || !appPage(snap.href, name)) return null;
    return Array.isArray(snap.reqs) ? snap.reqs : [];
  };

  return { UA_HOOK, CHROMEISH_HOOK, PASSKEY_HOOK, appPage, relayBatch };
});
