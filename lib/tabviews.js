// Tab views: one WebContentsView per tab, owned by the shell window.
// Pure helpers live here so the bounds and owner rules can be tested without
// Electron. The store talks to Electron objects passed in by main.js.
'use strict';

// webContents.id -> shell BrowserWindow. A WebContentsView has no
// hostWebContents, so every "which window does this page belong to?" question
// goes through this map.
const owners = new Map();

function setOwner(contents, win) {
  if (!contents || !win) return;
  owners.set(contents.id, win);
}

function ownerOf(contents) {
  if (!contents) return null;
  const w = owners.get(contents.id);
  if (w && !w.isDestroyed()) return w;
  owners.delete(contents.id);
  return null;
}

function forgetOwner(contents) {
  if (contents) owners.delete(contents.id);
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(n) || 0)));

// Fullscreen can be requested by the window or the page. While the compositor
// is catching up, an explicit request wins over its last reported state.
class FullscreenState {
  constructor() {
    this.pageFull = false;        // a view asked for HTML fullscreen
    this.userWindowFull = false;  // F11 or the window control asked for fullscreen
    this.pendingWindow = null;    // native transition not yet acknowledged
  }

  enterPage() { this.pageFull = true; }
  leavePage() { this.pageFull = false; }
  setUserWindow(on) { this.userWindowFull = !!on; }
  requestWindow(on) { this.pendingWindow = !!on; }
  acknowledgeWindow(on) {
    if (this.pendingWindow === !!on) this.pendingWindow = null;
    return this.pendingWindow === null;
  }
  cancelWindowRequest() { this.pendingWindow = null; }

  chromeHidden(nativeFullscreen) {
    return this.pendingWindow ?? (this.pageFull || !!nativeFullscreen);
  }

  leaveWindow() {
    // leaving the window ends a page fullscreen too, so the chrome comes back
    this.pageFull = false;
    this.userWindowFull = false;
  }

  // true when the window is fullscreen only because a page raised it, so the
  // page's exit must take the window out again
  pageOwnsWindow(windowFull) { return !!windowFull && !this.userWindowFull; }
}

// Keep a reported hole inside the window. A view with width or height 0 does
// not paint, so never report one.
function clampBounds(rect, width, height) {
  const w = Math.max(1, Math.round(Number(width) || 1));
  const h = Math.max(1, Math.round(Number(height) || 1));
  const x = clamp(rect && rect.x, 0, w - 1);
  const y = clamp(rect && rect.y, 0, h - 1);
  const rw = rect && rect.width != null ? rect.width : w;
  const rh = rect && rect.height != null ? rect.height : h;
  return {
    x,
    y,
    width: clamp(rw, 1, w - x),
    height: clamp(rh, 1, h - y)
  };
}

function isUserScriptUrl(u) {
  try {
    const x = new URL(u);
    return /^https?:$/.test(x.protocol) && /\.user\.js$/i.test(x.pathname);
  } catch { return false; }
}

class TabViewStore {
  constructor(opts) {
    this.win = opts.win;
    this.makeView = opts.makeView;       // () => WebContentsView
    this.wire = opts.wire;               // (contents) => void
    this.onEvent = opts.onEvent;         // (tabId, type, payload) => void
    this.addTab = opts.addTab;           // (contents) => void (extension API)
    this.selectTab = opts.selectTab;
    this.removeTab = opts.removeTab;
    this.views = new Map();              // tabId -> view
    this.bounds = null;
    this.closed = false;
    this.fullWc = 0;                     // view webContents id in HTML fullscreen
    this.activeTab = 0;
  }

  get(tabId) {
    return this.views.get(Number(tabId)) || null;
  }

  has(tabId) {
    return this.views.has(Number(tabId));
  }

  // Create the view but do not load anything: the shell navigates after its
  // create call returns, so it already knows the webContents id.
  create(tabId) {
    const id = Number(tabId);
    if (!id || this.closed || this.views.has(id)) return null;
    const view = this.makeView();
    if (!view || !view.webContents) return null;
    const wc = view.webContents;
    // before the shell reports its hole, use the whole window so the first
    // page still has a size to lay out in
    if (!this.bounds) {
      let w = 1280, h = 820;
      try { [w, h] = this.win.getContentSize(); } catch {}
      this.bounds = clampBounds({ x: 0, y: 0, width: w, height: h }, w, h);
    }
    setOwner(wc, this.win);
    this.views.set(id, view);
    this.win.contentView.addChildView(view);
    if (view.setVisible) view.setVisible(false);
    if (this.bounds) view.setBounds(this.bounds);

    const send = (type, payload) => {
      if (this.closed) return;
      try { this.onEvent(id, type, payload || {}); } catch {}
    };
    // fn returns false to stay in main; anything else is forwarded
    const on = (type, fn) => wc.on(type, (...args) => {
      const payload = fn ? fn(...args) : {};
      if (payload !== false) send(type, payload);
    });

    on('dom-ready');
    on('did-navigate', (_e, url) => ({ url }));
    on('did-navigate-in-page', (_e, url, isMainFrame) => ({ url, isMainFrame: !!isMainFrame }));
    on('page-title-updated', (_e, title) => ({ title }));
    on('page-favicon-updated', (_e, favs) => ({ favUrl: (favs && favs[0]) || '' }));
    on('media-started-playing', () => ({ audible: safeAudible(wc) }));
    on('media-paused', () => ({ audible: false }));
    on('found-in-page', (_e, result) => ({ result }));
    on('update-target-url', (_e, url) => ({ url }));
    on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) =>
      ({ errorCode, errorDescription, validatedURL, isMainFrame: !!isMainFrame }));
    on('did-start-loading');
    on('did-stop-loading');
    wc.on('will-navigate', (e, url) => {
      if (isUserScriptUrl(url)) { e.preventDefault(); send('userscript', { url }); return; }
      send('will-navigate', { url });
    });
    wc.on('will-redirect', (e, url) => {
      if (isUserScriptUrl(url)) { e.preventDefault(); send('userscript', { url }); }
    });
    const leaveFullscreen = () => {
      if (this.fullWc !== wc.id) return;
      this.fullWc = 0;
      send('html-fullscreen', { on: false, wcId: wc.id });
    };
    wc.on('enter-html-full-screen', () => {
      if (this.activeTab !== id) {
        exitDocumentFullscreen(wc);
        return;
      }
      this.fullWc = wc.id;
      send('html-fullscreen', { on: true, wcId: wc.id });
    });
    wc.on('leave-html-full-screen', leaveFullscreen);
    wc.on('did-navigate', leaveFullscreen);
    wc.on('render-process-gone', leaveFullscreen);
    wc.once('destroyed', () => {
      forgetOwner(wc);
      leaveFullscreen(); // closing/crashing need not emit leave-html-full-screen
    });

    if (this.wire) this.wire(wc, send);
    if (this.addTab) this.addTab(wc);
    return view;
  }

  show(tabId) {
    const id = Number(tabId);
    if (!this.views.has(id)) return null;
    if (this.activeTab !== id && this.fullWc) this.endPageFullscreen(true);
    this.activeTab = id;
    for (const [otherId, view] of this.views) {
      if (view.setVisible) view.setVisible(otherId === id);
    }
    const view = this.views.get(id);
    if (this.bounds) view.setBounds(this.bounds);
    if (this.selectTab) {
      try { this.selectTab(view.webContents); } catch {}
    }
    return view;
  }

  hide(tabId) {
    const view = this.get(tabId);
    if (view && view.setVisible) view.setVisible(false);
    return view;
  }

  // The view whose page is in HTML fullscreen. Main uses it to end the page's
  // fullscreen when the window leaves fullscreen by another path.
  pageFullscreenContents() {
    if (!this.fullWc) return null;
    for (const view of this.views.values()) {
      const wc = view.webContents;
      if (wc && !wc.isDestroyed() && wc.id === this.fullWc) return wc;
    }
    return null;
  }

  endPageFullscreen(notify = false) {
    const wc = this.pageFullscreenContents();
    this.fullWc = 0;
    if (!wc) return;
    exitDocumentFullscreen(wc);
    if (notify && !this.closed) {
      this.onEvent(this.activeTab, 'html-fullscreen', { on: false, wcId: wc.id });
    }
  }

  setBounds(rect) {
    if (this.closed) return null;
    let w = 1280, h = 820;
    try { [w, h] = this.win.getContentSize(); } catch {}
    this.bounds = clampBounds(rect, w, h);
    for (const view of this.views.values()) {
      try { view.setBounds(this.bounds); } catch {}
    }
    return this.bounds;
  }

  close(tabId) {
    const id = Number(tabId);
    const view = this.views.get(id);
    if (!view) return false;
    if (this.fullWc === view.webContents.id) this.endPageFullscreen(true);
    if (this.activeTab === id) this.activeTab = 0;
    this.views.delete(id);
    if (this.removeTab) {
      try { this.removeTab(view.webContents); } catch {}
    }
    try { this.win.contentView.removeChildView(view); } catch {}
    forgetOwner(view.webContents);
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    } catch {}
    return true;
  }

  destroyAll() {
    this.closed = true;
    for (const id of [...this.views.keys()]) this.close(id);
  }
}

function exitDocumentFullscreen(wc) {
  if (!wc.isDestroyed()) {
    wc.executeJavaScript('document.fullscreenElement && document.exitFullscreen()', true).catch(() => {});
  }
}

function safeAudible(wc) {
  try { return !!wc.isCurrentlyAudible(); } catch { return false; }
}

module.exports = {
  setOwner, ownerOf, forgetOwner, clampBounds, isUserScriptUrl,
  FullscreenState, TabViewStore
};
