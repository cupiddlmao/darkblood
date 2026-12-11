'use strict';
// Main-process side of chrome.permissions.
//
// The extension-facing methods are installed in lib/proxy-api-late.preload.js.
// This bridge keeps the grants in one JSON file in the profile, so an answer
// given with permissions.request() is still there after the app restarts.
// Without it, electron-chrome-extensions rebuilds its grant map from the
// manifest on every launch and Proton VPN shows "Allow VPN permissions" again
// each time.

const path = require('path');
const { app, ipcMain } = require('electron');
const {
  readGrants,
  writeGrants,
  mergeGrants,
  containsGrants,
  nextGrants,
  removedGrants
} = require('./permission-grants.js');

const EXT_URL = /^chrome-extension:\/\/([a-p]{32})\//;

function extensionIdFromUrl(url) {
  return (String(url || '').match(EXT_URL) || [])[1] || '';
}

function setupPermissionsBridge(ses) {
  if (!ses) throw new Error('permissions bridge needs a session');

  const file = () => path.join(app.getPath('userData'), 'extension-permissions.json');
  let stored = readGrants(file());
  const save = () => {
    try {
      writeGrants(file(), stored);
    } catch (e) {
      console.log('[perm] save failed:', e.message);
    }
  };

  const extensionForUrl = (url) => {
    const id = extensionIdFromUrl(url);
    if (!id) return null;
    try { return ses.extensions.getExtension(id) || null; } catch { return null; }
  };

  const requireExtension = (ext) => {
    if (!ext) throw new Error('not an installed extension context');
    return ext;
  };

  const getAll = (ext) => mergeGrants(requireExtension(ext).manifest || {}, stored[ext.id]);
  const contains = (ext, request) => containsGrants(getAll(ext), request || {});
  const request = (ext, wanted) => {
    requireExtension(ext);
    stored[ext.id] = nextGrants(ext.manifest || {}, stored[ext.id], wanted || {});
    save();
    console.log('[perm] granted', ext.id, JSON.stringify(stored[ext.id]));
    return true;
  };
  const remove = (ext, wanted) => {
    requireExtension(ext);
    stored[ext.id] = removedGrants(stored[ext.id], wanted || {});
    save();
    return true;
  };

  // ---------- frame IPC ----------
  const frameContext = (event) => {
    let url = '';
    try { url = event.sender.getURL(); } catch {}
    return extensionForUrl(url);
  };
  ipcMain.handle('db-perm:getall', (event) => getAll(frameContext(event)));
  ipcMain.handle('db-perm:contains', (event, wanted) => contains(frameContext(event), wanted));
  ipcMain.handle('db-perm:request', (event, wanted) => request(frameContext(event), wanted));
  ipcMain.handle('db-perm:remove', (event, wanted) => remove(frameContext(event), wanted));

  // ---------- service-worker IPC ----------
  // A service worker has its own ipc endpoint; the proxy bridge does the same.
  const attached = new WeakSet();
  const attachWorker = (worker) => {
    if (!worker || attached.has(worker)) return;
    const ext = extensionForUrl(worker.scope);
    if (!ext) return;
    attached.add(worker);
    worker.ipc.handle('db-perm:getall', () => getAll(ext));
    worker.ipc.handle('db-perm:contains', (_event, wanted) => contains(ext, wanted));
    worker.ipc.handle('db-perm:request', (_event, wanted) => request(ext, wanted));
    worker.ipc.handle('db-perm:remove', (_event, wanted) => remove(ext, wanted));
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
  } catch (e) {
    console.log('[perm] service worker bridge:', e.message);
  }

  return { session: ses, getGrants: (id) => stored[id] || null };
}

module.exports = { setupPermissionsBridge };
