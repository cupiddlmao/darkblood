'use strict';
// Runs AFTER electron-chrome-extensions has built its API objects and frozen
// the top-level `chrome`. Its nested privacy objects are still writable.
// Without this patch its ChromeSetting methods are empty functions, so a
// privacy read returns undefined; Proton VPN expects real values.
//
// The proxy object and webRequest.onAuthRequired are installed by the early
// preload. This file only repairs what the library replaced or omitted.

const { contextBridge } = require('electron');

const isExtensionContext = process.type === 'service-worker' ||
  (typeof location === 'object' && String(location.href || '').startsWith('chrome-extension://'));

if (isExtensionContext) {
  contextBridge.executeInMainWorld({
    func: () => {
      const bridge = globalThis.__dbProxyBridge;
      const chrome = globalThis.chrome;
      if (!bridge || !chrome) return;

      const defaults = {
        'network.networkPredictionEnabled': true,
        'network.webRTCIPHandlingPolicy': 'default',
        'services.autofillAddressEnabled': true,
        'services.autofillCreditCardEnabled': true,
        'services.passwordSavingEnabled': true,
        'websites.hyperlinkAuditingEnabled': true
      };
      const fallback = (path) => ({
        value: defaults[path],
        levelOfControl: 'controllable_by_this_extension',
        incognitoSpecific: false
      });

      const event = (path) => {
        const ids = new WeakMap();
        return {
          addListener(callback) {
            if (typeof callback !== 'function' || ids.has(callback)) return;
            ids.set(callback, bridge.addPrivacyListener(path, callback));
          },
          removeListener(callback) {
            const id = ids.get(callback);
            if (!id) return;
            ids.delete(callback);
            bridge.removePrivacyListener(path, id);
          },
          hasListener(callback) {
            return ids.has(callback);
          }
        };
      };

      const call = (channel, path, details, callback) => {
        let p;
        try { p = bridge.invoke(channel, path, details || {}); }
        catch { p = Promise.reject(new Error('privacy bridge failed')); }
        p = p.catch(() => fallback(path));
        if (typeof callback === 'function') {
          p.then((r) => { try { callback(r || fallback(path)); } catch {} });
          return;
        }
        return p;
      };

      const patch = (group, key, path) => {
        let holder;
        try { holder = chrome.privacy && chrome.privacy[group]; } catch { return; }
        if (!holder || typeof holder !== 'object') return;
        let setting = holder[key];
        if (!setting || typeof setting !== 'object') {
          setting = {};
          try { holder[key] = setting; } catch { return; }
        }
        const get = (details, callback) => call('db-privacy:get', path, details, callback);
        const set = (details, callback) => {
          const p = bridge.invoke('db-privacy:set', path, details || {}).catch(() => ({ ok: false }));
          if (typeof callback === 'function') p.then(() => { try { callback(); } catch {} });
          return p;
        };
        const clear = (details, callback) => {
          const p = bridge.invoke('db-privacy:clear', path, details || {}).catch(() => ({ ok: false }));
          if (typeof callback === 'function') p.then(() => { try { callback(); } catch {} });
          return p;
        };
        const onChange = event(path);
        try {
          setting.get = get;
          setting.set = set;
          setting.clear = clear;
          setting.onChange = onChange;
        } catch {
          try { Object.defineProperty(setting, 'get', { value: get, configurable: true }); } catch {}
          try { Object.defineProperty(setting, 'set', { value: set, configurable: true }); } catch {}
          try { Object.defineProperty(setting, 'clear', { value: clear, configurable: true }); } catch {}
          try { Object.defineProperty(setting, 'onChange', { value: onChange, configurable: true }); } catch {}
        }
      };

      patch('network', 'networkPredictionEnabled', 'network.networkPredictionEnabled');
      patch('network', 'webRTCIPHandlingPolicy', 'network.webRTCIPHandlingPolicy');
      patch('services', 'autofillAddressEnabled', 'services.autofillAddressEnabled');
      patch('services', 'autofillCreditCardEnabled', 'services.autofillCreditCardEnabled');
      patch('services', 'passwordSavingEnabled', 'services.passwordSavingEnabled');
      patch('websites', 'hyperlinkAuditingEnabled', 'websites.hyperlinkAuditingEnabled');

      // The library answers chrome.permissions from a map it rebuilds from the
      // manifest on every launch, so an origin granted at runtime is lost on
      // quit and the extension shows its first-run page again. Keep the same
      // object and events, but answer from the main process, which stores the
      // grants in the profile.
      const perms = chrome.permissions;
      if (perms && typeof perms === 'object') {
        const wrap = (channel, fallback, keepError) => (details, callback) => {
          let p;
          try { p = bridge.invoke(channel, details || {}); }
          catch (e) { p = Promise.reject(e); }
          if (!keepError) p = p.catch(() => fallback);
          if (typeof callback === 'function') {
            p.then(
              (r) => { try { callback(r); } catch {} },
              () => { try { callback(fallback); } catch {} }
            );
            return;
          }
          return p;
        };
        const methods = {
          contains: wrap('db-perm:contains', false),
          request: wrap('db-perm:request', false, true),
          remove: wrap('db-perm:remove', false),
          getAll: wrap('db-perm:getall', { permissions: [], origins: [] })
        };
        for (const [name, fn] of Object.entries(methods)) {
          try { perms[name] = fn; } catch {
            try { Object.defineProperty(perms, name, { value: fn, configurable: true }); } catch {}
          }
        }
      }

      // If an older library build did not copy onAuthRequired from the early
      // preload, install the same event on its nested webRequest object.
      try {
        if (!chrome.webRequest) chrome.webRequest = {};
        const authIds = new WeakMap();
        chrome.webRequest.onAuthRequired = {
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
          hasListener(callback) { return authIds.has(callback); }
        };
      } catch {}
    }
  });
}
