'use strict';
// Main-process bridge for chrome.proxy, proxy authentication and privacy.
//
// One instance belongs to one Electron Session. In darkblood the extension
// session is persist:main, which is also the tab session; private windows use
// their own in-memory sessions and never load Proton Pass or Proton VPN, so
// their traffic is not touched.
//
// The browser's chrome.proxy API is not in electron-chrome-extensions. The
// preloads install the extension-facing objects; this file does the real work:
// session.setProxy(), holding an auth request while an extension answers, and
// turning proxy net errors into proxy.onProxyError.

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { app, ipcMain, webContents } = require('electron');
const {
  normalizeProxyConfig,
  toElectronProxy,
  isProxyError,
  PRIVACY_PATHS,
  privacyDefault
} = require('./proxy-config.js');

const AUTH_TIMEOUT_MS = 10000;
const EXT_URL = /^chrome-extension:\/\/([a-p]{32})\//;

function extensionIdFromUrl(url) {
  return (String(url || '').match(EXT_URL) || [])[1] || '';
}

function permissionsOf(ext) {
  const list = ext && ext.manifest && ext.manifest.permissions;
  return Array.isArray(list) ? list.map(String) : [];
}

function hasPermission(ext, permission) {
  return permissionsOf(ext).includes(permission);
}

function writePacFile(sessionDir, data) {
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, 'proxy-' + process.pid + '-' + Date.now() + '.pac');
  fs.writeFileSync(file, String(data), 'utf8');
  return file;
}

function setupProxyBridge(ses) {
  if (!ses) throw new Error('proxy bridge needs a session');

  const proxy = {
    config: { mode: 'system' },
    applied: { mode: 'system' },
    level: 'controllable_by_this_extension',
    owner: '',
    pacFile: ''
  };
  const privacy = {
    values: { ...Object.fromEntries(PRIVACY_PATHS.map((p) => [p, privacyDefault(p)])) },
    owners: new Map()
  };
  const authListeners = new Map();   // context key + listener id -> record
  const pendingAuth = new Map();
  const attachedWorkers = new WeakSet();
  let authSeq = 0;
  let operations = Promise.resolve();
  let errorsWatched = false;

  const serial = (fn) => {
    const run = operations.then(fn, fn);
    operations = run.catch(() => {});
    return run;
  };

  const extensionForFrame = (event) => {
    try {
      if (event.sender.session !== ses) return null;
      const id = extensionIdFromUrl(event.sender.getURL());
      return id ? (ses.extensions.getExtension(id) || null) : null;
    } catch { return null; }
  };

  const extensionForWorker = (worker) => {
    try {
      const id = extensionIdFromUrl(worker.scope);
      return id ? (ses.extensions.getExtension(id) || null) : null;
    } catch { return null; }
  };

  const requireExtension = (ctx, permission) => {
    if (!ctx || !ctx.ext) throw new Error('not an installed extension context');
    if (permission && !hasPermission(ctx.ext, permission)) {
      throw new Error('extension does not have the "' + permission + '" permission');
    }
    return ctx.ext;
  };

  const extensionUrl = (id) => 'chrome-extension://' + id + '/';

  // Send an event to an extension's own pages and its service worker. The
  // page send is synchronous; starting the worker is best-effort and must not
  // throw an unhandled rejection when an extension has no worker.
  const sendToExtension = (extId, channel, ...args) => {
    if (!extId) return;
    const prefix = extensionUrl(extId);
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (wc.session === ses && String(wc.getURL() || '').startsWith(prefix)) {
          wc.send(channel, ...args);
        }
      } catch {}
    }
    try {
      ses.serviceWorkers.startWorkerForScope(prefix)
        .then((worker) => worker.send(channel, ...args))
        .catch(() => {});
    } catch {}
  };

  const changedPayload = () => ({
    value: proxy.config,
    levelOfControl: proxy.level,
    incognitoSpecific: false
  });

  const notifyChanged = (ids) => {
    const unique = [...new Set(ids.filter(Boolean))];
    for (const id of unique) sendToExtension(id, 'db-proxy:changed', changedPayload());
  };

  const proxyGet = (ctx, details) => {
    requireExtension(ctx, 'proxy');
    if (details && details.incognito) {
      // Proton runs in the normal session only. Incognito proxy settings are
      // not a separate session here, so report the honest Chrome answer.
      return { value: proxy.config, levelOfControl: 'not_controllable', incognitoSpecific: false };
    }
    return changedPayload();
  };

  const proxySet = async (ctx, details) => {
    const ext = requireExtension(ctx, 'proxy');
    const d = details || {};
    if (d.scope && d.scope !== 'regular') {
      throw new Error('darkblood supports proxy scope "regular" only, not "' + d.scope + '"');
    }
    const normalized = normalizeProxyConfig(d.value);
    if (!normalized.ok) throw new Error(normalized.error);
    return serial(async () => {
      let pacFile = '';
      if (normalized.config.mode === 'pac_script' && normalized.config.pacScript.data) {
        pacFile = writePacFile(path.join(app.getPath('userData'), 'proxy'), normalized.config.pacScript.data);
      }
      const converted = toElectronProxy(normalized.config, pacFile);
      if (!converted.ok) {
        if (pacFile) { try { fs.rmSync(pacFile, { force: true }); } catch {} }
        throw new Error(converted.error);
      }
      const previousOwner = proxy.owner;
      await ses.setProxy(converted.proxy);
      try { if (typeof ses.closeAllConnections === 'function') await ses.closeAllConnections(); } catch {}
      if (proxy.pacFile && proxy.pacFile !== pacFile) {
        try { fs.rmSync(proxy.pacFile, { force: true }); } catch {}
      }
      proxy.config = normalized.config;
      proxy.applied = converted.proxy;
      proxy.owner = ext.id;
      proxy.level = 'controlled_by_this_extension';
      proxy.pacFile = pacFile;
      notifyChanged([previousOwner, ext.id]);
      return changedPayload();
    });
  };

  const proxyClear = async (ctx, details) => {
    const ext = requireExtension(ctx, 'proxy');
    const d = details || {};
    if (d.scope && d.scope !== 'regular') {
      throw new Error('darkblood supports proxy scope "regular" only, not "' + d.scope + '"');
    }
    return serial(async () => {
      const previousOwner = proxy.owner;
      await ses.setProxy({ mode: 'direct' });
      try { if (typeof ses.closeAllConnections === 'function') await ses.closeAllConnections(); } catch {}
      if (proxy.pacFile) {
        try { fs.rmSync(proxy.pacFile, { force: true }); } catch {}
      }
      proxy.config = { mode: 'direct' };
      proxy.applied = { mode: 'direct' };
      proxy.level = 'controllable_by_this_extension';
      proxy.owner = '';
      proxy.pacFile = '';
      notifyChanged([previousOwner, ext.id]);
      return changedPayload();
    });
  };

  // ---------- proxy authentication ----------
  const authContextKey = (ctx) => ctx.kind + ':' + (ctx.kind === 'frame' ? ctx.host.id : ctx.scope);
  const authKey = (ctx, id) => authContextKey(ctx) + ':' + id;

  const addAuthListener = (ctx, message) => {
    if (!ctx || !ctx.ext || !message || typeof message.id !== 'string') return;
    const ext = ctx.ext;
    if (!hasPermission(ext, 'webRequest') && !hasPermission(ext, 'webRequestAuthProvider')) return;
    const key = authKey(ctx, message.id);
    console.log('[proxy] auth listener', ctx.kind, ext.id, message.asyncBlocking ? 'asyncBlocking' : 'sync');
    const isNew = !authListeners.has(key);
    authListeners.set(key, ctx);
    if (isNew && ctx.kind === 'frame' && !ctx.host.isDestroyed()) {
      ctx.host.once('destroyed', () => { authListeners.delete(key); });
    }
  };

  const removeAuthListener = (ctx, message) => {
    if (!ctx || !message || typeof message.id !== 'string') return;
    authListeners.delete(authKey(ctx, message.id));
  };

  const updateAuthListener = (ctx, message) => {
    if (message?.op === 'remove') removeAuthListener(ctx, message);
    else addAuthListener(ctx, message);
  };

  const authTargets = (ownerId) => {
    const targets = new Map();
    if (!ownerId) return targets;
    const ext = ses.extensions.getExtension(ownerId);
    if (!ext || (!hasPermission(ext, 'webRequest') && !hasPermission(ext, 'webRequestAuthProvider'))) return targets;
    const prefix = extensionUrl(ownerId);
    for (const ctx of authListeners.values()) {
      if (ctx.ext.id !== ownerId) continue;
      if (ctx.kind === 'frame' && (ctx.host.isDestroyed() || !ctx.host.getURL().startsWith(prefix))) continue;
      targets.set(authContextKey(ctx), ctx);
    }
    // Wake the owner's worker even if its preload registration raced startup.
    const worker = { kind: 'service-worker', scope: prefix, ext, worker: null };
    const key = authContextKey(worker);
    if (!targets.has(key)) targets.set(key, worker);
    return targets;
  };

  const sendAuth = async (ctx, requestId, payload) => {
    if (ctx.kind === 'frame') {
      ctx.host.send('db-proxy:auth-required', requestId, payload);
      return;
    }
    const worker = ctx.worker && !ctx.worker.isDestroyed() ? ctx.worker
      : await ses.serviceWorkers.startWorkerForScope(ctx.scope);
    if (pendingAuth.has(requestId)) worker.send('db-proxy:auth-required', requestId, payload);
  };

  const authPayload = (requestId, wc, details, authInfo) => ({
    requestId: String(requestId),
    url: String(details && details.url || (wc && wc.getURL && wc.getURL()) || ''),
    method: '',
    frameId: 0,
    parentFrameId: -1,
    tabId: wc && typeof wc.id === 'number' ? wc.id : -1,
    type: details && details.isRequestForNavigation ? 'main_frame' : 'other',
    timeStamp: Date.now(),
    isProxy: !!(authInfo && authInfo.isProxy),
    scheme: authInfo && authInfo.scheme || '',
    realm: authInfo && authInfo.realm || '',
    challenger: {
      host: authInfo && authInfo.host || '',
      port: authInfo && authInfo.port || 0
    },
    statusCode: 407,
    statusLine: 'Proxy Authentication Required'
  });

  const handleLogin = (event, wc, details, authInfo, callback) => {
    if (!authInfo || !authInfo.isProxy) return; // leave ordinary HTTP auth alone
    if (wc && wc.session !== ses) return;
    console.log('[proxy] login event isProxy=' + !!authInfo.isProxy + ' scheme=' + authInfo.scheme +
      ' challenger=' + authInfo.host + ':' + authInfo.port);
    const owner = proxy.owner;
    const targets = authTargets(owner);
    if (!targets.size) return; // Electron's normal default (cancel) stays in charge
    try { event.preventDefault(); } catch {}

    const requestId = ++authSeq;
    let finished = false;
    const finish = (username, password) => {
      if (finished) return;
      finished = true;
      const pending = pendingAuth.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingAuth.delete(requestId);
      }
      try { username === undefined ? callback() : callback(username, password); } catch {}
    };
    const timer = setTimeout(() => {
      console.log('[proxy] auth request ' + requestId + ' timed out');
      finish();
      notifyProxyError('net::ERR_PROXY_AUTH_UNSUCCESSFUL', '');
    }, AUTH_TIMEOUT_MS);
    pendingAuth.set(requestId, { timer, finish, owner, remaining: new Set(targets.keys()) });
    const payload = authPayload(requestId, wc, details, authInfo);
    for (const target of targets.values()) {
      sendAuth(target, requestId, payload).catch(() => handleAuthResponse(target, requestId, null));
    }
  };

  const handleAuthResponse = (ctx, requestId, result) => {
    console.log('[proxy] auth response', ctx.kind, ctx.ext && ctx.ext.id, requestId,
      !!(result && result.authCredentials));
    const pending = pendingAuth.get(Number(requestId));
    if (!pending || !ctx.ext || ctx.ext.id !== pending.owner ||
        !pending.remaining.delete(authContextKey(ctx))) return;
    if (proxy.owner !== pending.owner || result?.cancel === true) return pending.finish();
    const credentials = result?.authCredentials;
    if (credentials && typeof credentials.username === 'string' &&
        typeof credentials.password === 'string') {
      pending.finish(credentials.username, credentials.password);
    } else if (!pending.remaining.size) {
      pending.finish();
    }
  };

  // ---------- proxy errors ----------
  const notifyProxyError = (error, url) => {
    if (!proxy.owner) return;
    const payload = {
      error: String(error || ''),
      details: String(url || ''),
      fatal: /ERR_MANDATORY_PROXY|ERR_PAC_SCRIPT/.test(String(error || ''))
    };
    sendToExtension(proxy.owner, 'db-proxy:error', payload);
  };

  const watchProxyErrors = () => {
    if (errorsWatched) return;
    errorsWatched = true;
    try {
      ses.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, (details) => {
        if (!proxy.owner) return;
        if (proxy.config.mode === 'direct' || proxy.config.mode === 'system') return;
        if (!isProxyError(details.error)) return;
        notifyProxyError(details.error, details.url);
      });
    } catch (err) {
      console.log('[proxy] error watcher:', err.message);
    }
  };

  // ---------- privacy flags ----------
  const privacyResult = (pathName, ext) => ({
    value: privacy.values[pathName],
    levelOfControl: privacy.owners.has(pathName) ? 'controlled_by_this_extension' : 'controllable_by_this_extension',
    incognitoSpecific: false
  });

  const applyPolicyTo = (wc) => {
    try {
      if (!wc || wc.session !== ses || wc.isDestroyed()) return;
      if (typeof wc.setWebRTCIPHandlingPolicy !== 'function') return;
      wc.setWebRTCIPHandlingPolicy(privacy.values['network.webRTCIPHandlingPolicy']);
    } catch {}
  };

  const applyWebRtcPolicy = () => {
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (String(wc.getURL() || '').startsWith('chrome-extension://')) continue;
      } catch { continue; }
      applyPolicyTo(wc);
    }
  };

  const privacyGet = (ctx, pathName) => {
    const ext = requireExtension(ctx, 'privacy');
    if (!PRIVACY_PATHS.includes(pathName)) throw new Error('unknown privacy setting');
    return privacyResult(pathName, ext);
  };

  const privacySet = async (ctx, pathName, details) => {
    const ext = requireExtension(ctx, 'privacy');
    if (!PRIVACY_PATHS.includes(pathName)) throw new Error('unknown privacy setting');
    const d = details || {};
    if (d.scope && d.scope !== 'regular') {
      throw new Error('darkblood supports privacy scope "regular" only, not "' + d.scope + '"');
    }
    const value = d.value;
    if (pathName === 'network.webRTCIPHandlingPolicy') {
      if (!['default', 'default_public_interface_only', 'default_public_and_private_interfaces', 'disable_non_proxied_udp'].includes(value)) {
        throw new Error('invalid webRTCIPHandlingPolicy');
      }
    } else if (typeof value !== 'boolean') {
      throw new Error('privacy value must be a boolean');
    }
    privacy.values[pathName] = value;
    privacy.owners.set(pathName, ext.id);
    if (pathName === 'network.webRTCIPHandlingPolicy') applyWebRtcPolicy();
    sendToExtension(ext.id, 'db-privacy:changed', {
      path: pathName,
      value,
      levelOfControl: 'controlled_by_this_extension',
      incognitoSpecific: false
    });
    return { ok: true, value, levelOfControl: 'controlled_by_this_extension', incognitoSpecific: false };
  };

  const privacyClear = (ctx, pathName) => {
    const ext = requireExtension(ctx, 'privacy');
    if (!PRIVACY_PATHS.includes(pathName)) throw new Error('unknown privacy setting');
    const value = privacyDefault(pathName);
    privacy.values[pathName] = value;
    privacy.owners.delete(pathName);
    if (pathName === 'network.webRTCIPHandlingPolicy') applyWebRtcPolicy();
    sendToExtension(ext.id, 'db-privacy:changed', {
      path: pathName,
      value,
      levelOfControl: 'controllable_by_this_extension',
      incognitoSpecific: false
    });
    return { ok: true, value, levelOfControl: 'controllable_by_this_extension', incognitoSpecific: false };
  };

  // ---------- frame IPC ----------
  const frameContext = (event) => ({ kind: 'frame', host: event.sender, ext: extensionForFrame(event) });
  const workerContext = (worker) => ({ kind: 'service-worker', worker, scope: worker.scope, ext: extensionForWorker(worker) });

  ipcMain.handle('db-proxy:get', (event, details) => proxyGet(frameContext(event), details));
  ipcMain.handle('db-proxy:set', (event, details) => proxySet(frameContext(event), details));
  ipcMain.handle('db-proxy:clear', (event, details) => proxyClear(frameContext(event), details));
  ipcMain.on('db-proxy:auth-listener', (event, message) => updateAuthListener(frameContext(event), message));
  ipcMain.on('db-proxy:auth-response', (event, requestId, result) => handleAuthResponse(frameContext(event), requestId, result));
  ipcMain.handle('db-privacy:get', (event, pathName) => privacyGet(frameContext(event), pathName));
  ipcMain.handle('db-privacy:set', (event, pathName, details) => privacySet(frameContext(event), pathName, details));
  ipcMain.handle('db-privacy:clear', (event, pathName, details) => privacyClear(frameContext(event), pathName));

  // ---------- service-worker IPC ----------
  const attachWorker = (worker) => {
    if (!worker || attachedWorkers.has(worker)) return;
    const ext = extensionForWorker(worker);
    if (!ext) return;
    attachedWorkers.add(worker);
    const ctx = () => workerContext(worker);
    worker.ipc.handle('db-proxy:get', (_event, details) => proxyGet(ctx(), details));
    worker.ipc.handle('db-proxy:set', (_event, details) => proxySet(ctx(), details));
    worker.ipc.handle('db-proxy:clear', (_event, details) => proxyClear(ctx(), details));
    worker.ipc.on('db-proxy:auth-listener', (_event, message) => updateAuthListener(ctx(), message));
    worker.ipc.on('db-proxy:auth-response', (_event, requestId, result) => handleAuthResponse(ctx(), requestId, result));
    worker.ipc.handle('db-privacy:get', (_event, pathName) => privacyGet(ctx(), pathName));
    worker.ipc.handle('db-privacy:set', (_event, pathName, details) => privacySet(ctx(), pathName, details));
    worker.ipc.handle('db-privacy:clear', (_event, pathName, details) => privacyClear(ctx(), pathName, details));
  };

  try {
    for (const versionId of Object.keys(ses.serviceWorkers.getAllRunning())) {
      attachWorker(ses.serviceWorkers.getWorkerFromVersionID(Number(versionId)));
    }
    ses.serviceWorkers.on('running-status-changed', (details) => {
      if (!details || details.runningStatus !== 'starting') return;
      const worker = ses.serviceWorkers.getWorkerFromVersionID(details.versionId);
      if (worker) attachWorker(worker);
    });
  } catch (err) {
    console.log('[proxy] service worker bridge:', err.message);
  }

  // Electron emits proxy auth in two places depending on the request. Tabs and
  // popups get their own webContents event; requests from an extension worker
  // or utility process have no webContents and use the app event. Do not handle
  // a webContents auth twice: the app event only covers the no-webContents case.
  const attachWebContentsLogin = (wc) => {
    if (!wc || wc.session !== ses) return;
    if (wc.__dbProxyLoginAttached) return;
    try {
      wc.__dbProxyLoginAttached = true;
      wc.on('login', (event, details, authInfo, callback) =>
        handleLogin(event, wc, details, authInfo, callback));
    } catch {}
  };
  app.on('web-contents-created', (_event, wc) => {
    attachWebContentsLogin(wc);
    // New tabs must not leak WebRTC traffic after the extension set a policy.
    applyPolicyTo(wc);
  });
  for (const wc of webContents.getAllWebContents()) attachWebContentsLogin(wc);
  app.on('login', (event, wc, details, authInfo, callback) => {
    if (wc) return; // the scoped webContents listener above owns it
    handleLogin(event, null, details, authInfo, callback);
  });
  watchProxyErrors();

  return {
    session: ses,
    getConfig: () => ({ ...proxy.config }),
    getPrivacy: (pathName) => privacy.values[pathName]
  };
}

module.exports = { setupProxyBridge };
