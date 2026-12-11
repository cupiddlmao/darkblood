'use strict';
// Chrome proxy and proxy-auth APIs for extension contexts.
//
// This preload runs BEFORE electron-chrome-extensions builds its API objects
// and freezes `chrome`. That is the only time a new top-level API (chrome.proxy)
// can be added. The library copies unknown properties from the native
// chrome.webRequest object, so onAuthRequired survives its later wrapping.
//
// The IPC side is implemented in lib/proxy-bridge.js and kept out of normal
// web pages: this file does nothing unless the context is an extension page or
// an extension service worker.

const { contextBridge, ipcRenderer } = require('electron');

const isExtensionContext = process.type === 'service-worker' ||
  (typeof location === 'object' && String(location.href || '').startsWith('chrome-extension://'));

if (isExtensionContext) {
  const authCallbacks = new Map();       // listener id -> extension callback
  const proxyEvents = new Map();        // event name -> Map(id -> callback)
  const privacyEvents = new Map();      // privacy path -> Map(id -> callback)
  let nextId = 0;

  const addTo = (map, key, callback) => {
    const id = 'db' + (++nextId);
    if (!map.has(key)) map.set(key, new Map());
    map.get(key).set(id, callback);
    return id;
  };
  const removeFrom = (map, key, id) => {
    const one = map.get(key);
    if (!one) return;
    one.delete(id);
    if (!one.size) map.delete(key);
  };

  // The main world cannot use ipcRenderer. Keep only plain functions and
  // callbacks here; Chrome objects live in the main world.
  const bridge = {
    invoke(channel, ...args) {
      return ipcRenderer.invoke(channel, ...args);
    },
    addAuthListener(callback, filter, extraInfoSpec) {
      const asyncBlocking = Array.isArray(extraInfoSpec) && extraInfoSpec.includes('asyncBlocking');
      const id = addTo(authCallbacks, 'auth', { callback, asyncBlocking });
      try {
        ipcRenderer.send('db-proxy:auth-listener', {
          op: 'add',
          id,
          filter: filter || null,
          asyncBlocking
        });
      } catch {}
      return id;
    },
    removeAuthListener(id) {
      if (!authCallbacks.size) return;
      const all = authCallbacks.get('auth');
      if (!all || !all.has(id)) return;
      all.delete(id);
      if (!all.size) authCallbacks.delete('auth');
      try { ipcRenderer.send('db-proxy:auth-listener', { op: 'remove', id }); } catch {}
    },
    addProxyListener(name, callback) {
      return addTo(proxyEvents, String(name), callback);
    },
    removeProxyListener(name, id) {
      removeFrom(proxyEvents, String(name), id);
    },
    addPrivacyListener(path, callback) {
      return addTo(privacyEvents, String(path), callback);
    },
    removePrivacyListener(path, id) {
      removeFrom(privacyEvents, String(path), id);
    },
    // chrome.permissions grants are stored by the main process; the late
    // preload replaces the library's memory-only methods with these.
    permGetAll() { return ipcRenderer.invoke('db-perm:getall'); },
    permContains(request) { return ipcRenderer.invoke('db-perm:contains', request || {}); },
    permRequest(request) { return ipcRenderer.invoke('db-perm:request', request || {}); },
    permRemove(request) { return ipcRenderer.invoke('db-perm:remove', request || {}); }
  };

  contextBridge.exposeInMainWorld('__dbProxyBridge', bridge);

  // An empty result is an abstention, not a cancellation of other listeners.
  ipcRenderer.on('db-proxy:auth-required', (_event, requestId, details) => {
    const listeners = [...(authCallbacks.get('auth') || new Map()).values()];
    let remaining = listeners.length;
    let answered = false;
    const send = (result) => {
      if (answered) return;
      answered = true;
      try { ipcRenderer.send('db-proxy:auth-response', requestId, result); } catch {}
    };
    if (!remaining) send(null);
    for (const { callback, asyncBlocking } of listeners) {
      let settled = false;
      const answer = (result) => {
        if (settled || answered) return;
        settled = true;
        const credentials = result?.authCredentials;
        if (result?.cancel === true || (typeof credentials?.username === 'string' &&
            typeof credentials?.password === 'string')) return send(result);
        if (--remaining === 0) send(null);
      };
      try {
        const ret = callback(details, answer);
        if (ret && typeof ret.then === 'function') ret.then(answer, () => answer(null));
        else if (ret !== undefined || !asyncBlocking) answer(ret);
      } catch { answer(null); }
    }
  });

  const emitProxy = (name, payload) => {
    for (const callback of (proxyEvents.get(name) || new Map()).values()) {
      try { callback(payload); } catch {}
    }
  };
  ipcRenderer.on('db-proxy:changed', (_event, payload) => emitProxy('changed', payload));
  ipcRenderer.on('db-proxy:error', (_event, payload) => emitProxy('error', payload));

  ipcRenderer.on('db-privacy:changed', (_event, payload) => {
    const path = payload && payload.path;
    for (const callback of (privacyEvents.get(String(path)) || new Map()).values()) {
      try { callback(payload); } catch {}
    }
  });

  contextBridge.executeInMainWorld({
    func: () => {
      const bridge = globalThis.__dbProxyBridge;
      const chrome = globalThis.chrome;
      if (!bridge || !chrome) return;

      const event = (name) => {
        const ids = new WeakMap();
        return {
          addListener(callback) {
            if (typeof callback !== 'function' || ids.has(callback)) return;
            ids.set(callback, bridge.addProxyListener(name, callback));
          },
          removeListener(callback) {
            const id = ids.get(callback);
            if (!id) return;
            ids.delete(callback);
            bridge.removeProxyListener(name, id);
          },
          hasListener(callback) {
            return ids.has(callback);
          }
        };
      };

      const authIds = new WeakMap();
      const authEvent = {
        addListener(callback, filter, extraInfoSpec) {
          if (typeof callback !== 'function' || authIds.has(callback)) return;
          authIds.set(callback, bridge.addAuthListener(callback, filter, extraInfoSpec));
        },
        removeListener(callback) {
          const id = authIds.get(callback);
          if (!id) return;
          authIds.delete(callback);
          bridge.removeAuthListener(id);
        },
        hasListener(callback) {
          return authIds.has(callback);
        }
      };

      const call = (name, details, callback) => {
        const p = bridge.invoke('db-proxy:' + name, details || {});
        if (typeof callback === 'function') {
          p.then((r) => { try { callback(r); } catch {} }, () => { try { callback(); } catch {} });
          return;
        }
        return p;
      };

      try {
        chrome.proxy = {
          settings: {
            get(details, callback) { return call('get', details, callback); },
            set(details, callback) { return call('set', details, callback); },
            clear(details, callback) { return call('clear', details, callback); },
            onChange: event('changed')
          },
          onProxyError: event('error')
        };
      } catch {}

      try {
        if (!chrome.webRequest) chrome.webRequest = {};
        // Electron may expose a native event object that accepts listeners but
        // never calls them. Replace it; this is the only implementation that
        // is backed by the session login event.
        chrome.webRequest.onAuthRequired = authEvent;
      } catch {}
    }
  });
}
