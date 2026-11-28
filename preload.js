const { contextBridge, ipcRenderer } = require('electron');

// wires <browser-action-list> in index.html to the extension system
require('electron-chrome-extensions/browser-action').injectBrowserAction();

contextBridge.exposeInMainWorld('darkblood', {
  win: (action) => ipcRenderer.send('win', action),
  onNewTab: (cb) => ipcRenderer.on('open-in-new-tab', (_e, url) => cb(url)),
  onShields: (cb) => ipcRenderer.on('shields', (_e, count) => cb(count)),
  shieldsToggle: (url) => ipcRenderer.invoke('shields:toggle', url),
  shieldsState: (url) => ipcRenderer.invoke('shields:state', url),
  sessionGet: () => ipcRenderer.invoke('session:get'),
  sessionSave: (tabs) => ipcRenderer.send('session:save', tabs),
  sbSegments: (videoId) => ipcRenderer.invoke('sb:segments', videoId),
  omniSuggest: (q) => ipcRenderer.invoke('omni:suggest', q),
  historyAdd: (url, title) => ipcRenderer.send('history:add', url, title),
  historyList: () => ipcRenderer.invoke('history:list'),
  historyDelete: (entry) => ipcRenderer.invoke('history:delete', entry),
  historyClear: () => ipcRenderer.invoke('history:clear'),
  bookmarkToggle: (url, title) => ipcRenderer.invoke('bookmark:toggle', url, title),
  bookmarkState: (url) => ipcRenderer.invoke('bookmark:state', url),
  bookmarksList: () => ipcRenderer.invoke('bookmark:list'),
  extInstall: (idOrUrl) => ipcRenderer.invoke('ext:install', idOrUrl),
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),
  usGet: () => ipcRenderer.invoke('us:get'),
  usSave: (scripts) => ipcRenderer.invoke('us:save', scripts),
  usForUrl: (url) => ipcRenderer.invoke('us:for-url', url),
  usGmGet: (key, def, scriptId) => ipcRenderer.invoke('us:gm-get', key, def, scriptId),
  usGmSet: (key, val, scriptId) => ipcRenderer.send('us:gm-set', key, val, scriptId),
  reportActive: (url) => ipcRenderer.send('tabs:active', url),
  onNavigateActive: (cb) => ipcRenderer.on('navigate-active-tab', (_e, url) => cb(url)),
  onExtCreateTab: (cb) => ipcRenderer.on('ext-create-tab', (_e, url) => cb(url)),
  extAddTab: (wcId) => ipcRenderer.send('ext-add-tab', wcId),
  extTabCreated: (wcId) => ipcRenderer.send('ext-tab-created', wcId),
  extSelectTab: (wcId) => ipcRenderer.send('ext-select-tab', wcId),
  extRemoveTab: (wcId) => ipcRenderer.send('ext-remove-tab', wcId),
  dlOpen: (p) => ipcRenderer.send('dl:open', p),
  dlCancel: (id) => ipcRenderer.send('dl:cancel', id),
  onDownload: (cb) => ipcRenderer.on('dl:update', (_e, d) => cb(d)),
  ctxShow: (info) => ipcRenderer.send('ctx:show', info)
});
