// Action popups are extension pages but not browser tabs. Electron's chrome
// proxy keeps a native tabs property that is read-only for extensions which
// request it (Proton Pass does), so the library cannot install its tabs API
// there. Proton's Log in then has no way to open its sign-in page. Give
// extension pages a small tabs fallback through the browser when the real one
// is missing, and keep it installed while the page's own bundle initializes.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__dbOpenExtensionTab', (url) =>
  ipcRenderer.invoke('ext:open-url', String(url || '')));

contextBridge.executeInMainWorld({
  func: () => {
    if (location.protocol !== 'chrome-extension:') return;
    const openTab = globalThis.__dbOpenExtensionTab;
    if (typeof openTab !== 'function') return;

    const noop = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; } });
    const rawTabsOf = (obj) => {
      try { return obj && obj.tabs; } catch { return null; }
    };
    const fallback = (details, callback) => {
      const d = typeof details === 'string' ? { url: details } : (details || {});
      const url = String(d.url || '');
      const tab = { id: -1, windowId: -1, index: 0, active: d.active !== false, url };
      const p = Promise.resolve(openTab(url)).then((ok) => {
        if (!ok) throw new Error('could not open the extension tab');
        return tab;
      });
      if (typeof callback === 'function') {
        p.then((t) => callback(t), () => callback());
      }
      return p;
    };
    const tabsApi = (raw) => {
      const api = {
        TAB_ID_NONE: -1,
        create(details, callback) {
          if (raw) {
            try {
              if (typeof raw.create === 'function') {
                const r = raw.create(details, callback);
                if (r && typeof r.catch === 'function') {
                  return r.catch(() => fallback(details, callback));
                }
                return r;
              }
            } catch {}
          }
          return fallback(details, callback);
        },
        onCreated: (() => { try { return raw && raw.onCreated; } catch { return null; } })() || noop(),
        onUpdated: (() => { try { return raw && raw.onUpdated; } catch { return null; } })() || noop(),
        onActivated: (() => { try { return raw && raw.onActivated; } catch { return null; } })() || noop(),
        onRemoved: (() => { try { return raw && raw.onRemoved; } catch { return null; } })() || noop()
      };
      for (const name of ['query', 'get', 'getCurrent', 'getAllInWindow', 'update', 'remove',
        'reload', 'insertCSS', 'executeScript', 'goBack', 'goForward']) {
        try {
          if (raw && typeof raw[name] === 'function') {
            api[name] = (...args) => raw[name](...args);
          }
        } catch {}
      }
      return api;
    };
    const patch = (obj) => {
      if (!obj) return;
      const raw = rawTabsOf(obj);
      try {
        if (raw && typeof raw.create === 'function') return;
      } catch {}
      const api = tabsApi(raw);
      try { obj.tabs = api; } catch {}
      if (!obj.tabs) {
        try { Object.defineProperty(obj, 'tabs', { value: api, configurable: true }); } catch {}
      }
    };
    const install = () => {
      patch(globalThis.chrome);
      patch(globalThis.browser);
    };

    install();
    for (const ms of [0, 50, 250, 1000, 2000]) setTimeout(install, ms);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', install, { once: true });
    }
    addEventListener('load', install, { once: true });
  }
});
