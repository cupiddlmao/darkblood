const { app, BrowserWindow, WebContentsView, dialog, ipcMain, session, net, webContents, protocol, shell, Menu, clipboard, safeStorage, nativeImage, ClipboardItem, screen, powerSaveBlocker } = require('electron');

// Startup tracing: silent unless DB_TRACE=1. Every line carries the process
// clock (ms since spawn), so phases can be compared across runs.
const TRACE_ON = !!process.env.DB_TRACE;
const trace = (label) => {
  if (TRACE_ON) console.log('[trace] ' + label + ' ' + (process.uptime() * 1000).toFixed(1));
};
trace('boot:electron-required');

const copyText = (text) => { try { clipboard.writeText(String(text || '')); } catch {} };

// UI is served from a privileged scheme: file:// is an opaque origin that
// cannot even request custom schemes like crx:// (extension icons)
protocol.registerSchemesAsPrivileged([
  { scheme: 'dbapp', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true, stream: true, corsEnabled: true } }
]);

const { ElectronChromeExtensions } = require('electron-chrome-extensions');
// identity hooks are shared with the renderer so tabs and popups present the
// exact same page surface (see hooks.js)
const { UA_HOOK, CHROMEISH_HOOK, PASSKEY_HOOK, appPage } = require('./hooks.js');
const { resolveDbappPath, isDbappAsset, isDbappUrl, isShellUrl } = require('./lib/dbapp-path.js');
const { passkeyHost, hostMatchesRpId } = require('./lib/passkey-host.js');
const { isPermissionAllowed, mediaOrigin, mediaTypesOf } = require('./lib/permissions.js');
const {
  kindsOfMedia, kindOfMediaType, sentenceFor, decisionFor,
  remember: rememberPermission, normalizeSitePermissions
} = require('./lib/site-permissions.js');
const { PromptBook } = require('./lib/permission-prompt.js');
const { keyringState } = require('./lib/keyring.js');
const { readCapped } = require('./lib/read-capped.js');
const { isGoogleUrl } = require('./lib/google-host.js');
const { search: omniSearch } = require('./lib/omni.js');
const { createMediaSleepTracker } = require('./lib/media-sleep.js');
const { openInMpv, isMpvUrl, isVideoFileUrl, usableVideoAddress, copyableVideoAddress } = require('./lib/mpv.js');
const { saveShot } = require('./lib/screenshot.js');
const { PROTON_PASS_ID, PROTON_VPN_ID, loadForSession, installPolyfill } = require('./lib/extensions.js');
const { setupProxyBridge } = require('./lib/proxy-bridge.js');
const { setupPermissionsBridge } = require('./lib/permissions-bridge.js');
const { TabViewStore, FullscreenState, setOwner, ownerOf, isUserScriptUrl, clampBounds } = require('./lib/tabviews.js');
const { spawn } = require('child_process');
trace('boot:requires-done');
// electron-chrome-extensions touches guest webContents that may already be
// destroyed (ExtensionStore.removeTab race): swallow only that, log the rest
process.on('uncaughtException', (err) => {
  console.log('[main] uncaught', err && err.message);
  if (!/Object has been destroyed/.test(err?.message || '') &&
      !/electron-chrome-extensions/.test(err?.stack || '')) console.log(err?.stack);
});

const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { ElectronBlocker } = require('@ghostery/adblocker-electron');

// The profile has always lived in <config>/darkblood-browser: every file the app
// saves, the README and scripts/import-brave.py all point there. package.json was
// renamed to "darkblood" for the project metadata, and Electron derives its
// default userData from that name — so the next start quietly opened a brand-new
// empty profile and left history, session, bookmarks and the encrypted passkey
// vault behind. Pin the established directory so a metadata rename can never move
// the profile (and orphan the vault) again.
const PROFILE_DIR = path.join(app.getPath('appData'), 'darkblood-browser');
try {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  app.setPath('userData', PROFILE_DIR);
} catch (e) {
  console.log('[profile] could not pin userData:', e.message);
}

// NVIDIA + native Wayland can render a black window. Prefer the known-good
// XWayland backend there when available, without overriding an explicit choice.
if (process.platform === 'linux' && process.env.DISPLAY && process.env.WAYLAND_DISPLAY &&
    fs.existsSync('/sys/module/nvidia') && !process.env.ELECTRON_OZONE_PLATFORM_HINT &&
    !app.commandLine.hasSwitch('ozone-platform') && !app.commandLine.hasSwitch('ozone-platform-hint')) {
  app.commandLine.appendSwitch('ozone-platform', 'x11');
}
// background tabs shouldn't get throttled into uselessness
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// Colour scheme: pages must see exactly what Brave/Chromium sees on this box,
// so nativeTheme.themeSource is deliberately left at 'system' and no guest gets
// a prefers-color-scheme override. Measured here: Electron 45 and Brave 158 both
// report prefers-color-scheme: dark (GTK's forced-dark wins; the XDG portal's
// prefer-light is not what Chromium uses), and both render pinterest.com light /
// youtube.com dark. A themeSource override would also repaint our own chrome.
// Google Identity Services (Pinterest's "Continue with Google", many others)
// uses FedCM whenever Chromium advertises it. Electron ships the API but no
// FedCM account-chooser UI, so the click dies with a NetworkError and no window
// ever opens. Without FedCM, GSI falls back to the classic OAuth popup, which
// this browser can present as a real window.
const disabledFeatures = new Set(
  app.commandLine.getSwitchValue('disable-features').split(',').map((s) => s.trim()).filter(Boolean)
);
disabledFeatures.add('FedCm');
app.commandLine.appendSwitch('disable-features', [...disabledFeatures].join(','));

let win;                       // the primary window: owns session.json
// windows opened by dragging a tab out. The Set is also the strong reference
// that keeps their BrowserWindow JS objects from being collected.
const detachedWins = new Set();
// window.open() child windows. Kept referenced and recognizable so they never
// get mistaken for a shell (no tab strip) and are closed with their opener.
const popupWins = new Set();
const popupOwner = new Map();   // popup BrowserWindow -> opener WebContents

// one process, many windows — Chrome's model: profile files must not be
// opened by two separate processes, so a second launch opens a new window
// in the existing process instead of forking a whole second browser
// default-browser duties: URLs the OS hands us become tabs. Second launch
// passes its argv here; a cold start keeps argv for after the UI is up.
const argvUrls = (argv) => (argv || []).filter((a) => /^https?:\/\//.test(a));
let coldUrlsSent = false;

// URLs the OS handed us. Until the renderer says it has finished its startup
// tabs ('ext:pending-urls') they wait in this queue; after that they're pushed
// straight at it. A URL leaves through exactly one path, never both.
let pendingUrls = [];
let rendererReady = false;

function deliverUrls(urls) {
  for (const u of argvUrls(urls)) {
    if (rendererReady && win && !win.isDestroyed()) win.webContents.send('ext-create-tab', u, true);
    else if (!pendingUrls.includes(u)) pendingUrls.push(u);
  }
}

ipcMain.handle('ext:pending-urls', (e) => {
  if (BrowserWindow.fromWebContents(e.sender) !== win) return [];
  rendererReady = true;
  const out = pendingUrls;
  pendingUrls = [];
  return out;
});

if (!app.requestSingleInstanceLock()) {
  // second launch: argv is already on its way to the primary's
  // 'second-instance' handler — this process only has to leave, not start a UI
  app.quit();
} else {
  // second launch (xdg-open while running): never a second window — bring the
  // existing one up and turn the URL into a new tab in it
  app.on('second-instance', (_e, argv) => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      deliverUrls(argv);
    } else {
      deliverUrls(argv);   // queued for the window this creates
      app.whenReady().then(() => { if (!win || win.isDestroyed()) createWindow(); });
    }
  });
}

// one shell, many windows. opts.detached opens a window for a tab that was
// dragged out of a strip: same UI and persist:main partition, but it is not the
// primary window, so it neither restores nor rewrites the saved session.
// the last geometry the primary window was closed with. A saved window that
// no longer fits the current display (unplugged monitor, resolution change)
// must not open off-screen, so it is clamped onto the display it overlaps.
function savedWindowBounds() {
  const b = settings.windowBounds;
  if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return null;
  try {
    const area = screen.getDisplayMatching({
      x: Number.isFinite(b.x) ? b.x : 0,
      y: Number.isFinite(b.y) ? b.y : 0,
      width: b.width,
      height: b.height
    }).workArea;
    const width = Math.min(Math.max(720, Math.round(b.width)), area.width);
    const height = Math.min(Math.max(480, Math.round(b.height)), area.height);
    const x = Math.min(Math.max(Number.isFinite(b.x) ? Math.round(b.x) : area.x, area.x), area.x + area.width - width);
    const y = Math.min(Math.max(Number.isFinite(b.y) ? Math.round(b.y) : area.y, area.y), area.y + area.height - height);
    return { x, y, width, height };
  } catch { return null; }
}

// persist the primary window's placement (debounced: a drag or a maximize
// animation fires dozens of resize/move events). While maximized the normal
// (restored) bounds are what gets stored, so unmaximizing later still lands
// where the user left it.
function trackWindowBounds(w) {
  let timer = 0;
  const save = () => {
    // never record the pre-show frame: the window is still at the constructor's
    // size then, and that value would clobber a saved maximized/geometry state
    if (w.isDestroyed() || !w.isVisible() || w.isMinimized() || w.isFullScreen()) return;
    const maximized = w.isMaximized();
    const b = maximized ? w.getNormalBounds() : w.getBounds();
    settings = { ...settings, windowBounds: { ...b, maximized } };
    saveSettings();
  };
  const soon = () => { clearTimeout(timer); timer = setTimeout(save, 400); };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) w.on(ev, soon);
  w.on('close', () => { clearTimeout(timer); save(); });
}

// ---------- private windows ----------
// One in-memory session for all private windows in this run. The name has no
// persist: prefix, so Chromium drops it at quit; closing the last private
// window clears it at once. Private pages never write history or the session.
let privateSession = null;
let privatePartitionName = '';
const privateWins = new Set();
let dbappHandler = null;   // set once the dbapp protocol handler exists

function getPrivateSession() {
  if (privateSession) return privateSession;
  privatePartitionName = 'private-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  privateSession = session.fromPartition(privatePartitionName);
  initPermissions(privateSession);
  initShields(privateSession, false);
  if (dbappHandler) privateSession.protocol.handle('dbapp', dbappHandler);
  return privateSession;
}

async function clearPrivateSession() {
  const ses = privateSession;
  privateSession = null;
  privatePartitionName = '';
  if (!ses) return;
  try { await ses.clearStorageData(); } catch {}
  try { await ses.clearCache(); } catch {}
  try { await ses.clearAuthCache(); } catch {}
}

function createWindow(opts = {}) {
  const saved = opts.detached || opts.private ? null : savedWindowBounds();
  const shellSession = opts.session || (opts.private ? getPrivateSession() : null);
  const w = new BrowserWindow({
    width: saved ? saved.width : 1280,
    height: saved ? saved.height : 820,
    ...(saved ? { x: saved.x, y: saved.y } : {}),
    minWidth: 720,
    ...(opts.bounds || {}),
    frame: false,               // custom tab strip doubles as the titlebar
    // Shell/base colour: regions nothing paints (the drag area behind the tab
    // strip, gaps while the window resizes) show this instead of a flash of
    // white. Guests do NOT inherit it: style.css gives every webview a white
    // base, because a page that leaves html/body transparent is a light page
    // expecting the browser's default white canvas.
    backgroundColor: '#171321',
    show: false,                // paint once, then appear — no white/blank flash
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: false,  // needed by extension preload scripts (browser-action etc.)
      ...(shellSession ? { session: shellSession } : {})
    }
  });
  if (!opts.detached && !opts.private) win = w;
  // One view per tab, owned by this window. The shell's session decides: a
  // normal window uses persist:main, a private window its in-memory session.
  // Proton Pass is loaded in persist:main only, so a private view never sees it.
  const tabSession = opts.private
    ? (shellSession || getPrivateSession())
    : (opts.session || normalSession || session.fromPartition('persist:main'));
  // Native fullscreen acknowledgments are asynchronous on some window managers.
  const full = new FullscreenState();
  let checkFullscreen = null;
  const syncFullscreen = (why) => {
    if (w.isDestroyed()) return;
    const native = w.isFullScreen();
    const on = full.chromeHidden(native);
    if (TRACE_ON) trace('fs:' + why + ' win=' + native + ' page=' + full.pageFull + ' hidden=' + on);
    w.webContents.send('fullscreen', on);
  };
  const cancelFullscreenCheck = () => {
    if (checkFullscreen) clearTimeout(checkFullscreen);
    checkFullscreen = null;
  };
  const requestNativeFullscreen = (on, why) => {
    if (w.isDestroyed()) return;
    cancelFullscreenCheck();
    const previous = full.pendingWindow;
    full.requestWindow(on);
    syncFullscreen(why); // restore chrome now, not when an exit event eventually arrives
    if (w.isFullScreen() !== on || (previous !== null && previous !== on)) w.setFullScreen(on);
    if (full.pendingWindow === null) return; // synchronous acknowledgment
    let attempts = 0;
    const reconcile = () => {
      checkFullscreen = null;
      if (w.isDestroyed() || full.pendingWindow !== on) return;
      if (w.isFullScreen() === on) {
        full.acknowledgeWindow(on);
        syncFullscreen('settled');
      } else if (attempts++ === 0) {
        w.setFullScreen(on);
        if (full.pendingWindow === on) checkFullscreen = setTimeout(reconcile, 450);
      } else if (on) {
        // A denied enter must not leave the chrome hidden. For an unconfirmed
        // exit keep the chrome visible and let a future native event settle it.
        full.cancelWindowRequest();
        full.leaveWindow();
        store.endPageFullscreen();
        syncFullscreen('enter-denied');
      }
    };
    checkFullscreen = setTimeout(reconcile, 180);
  };
  const setWindowFullscreen = (on) => {
    if (w.isDestroyed()) return;
    if (typeof on !== 'boolean') on = !full.chromeHidden(w.isFullScreen());
    full.setUserWindow(on);
    if (!on) {
      full.leavePage();
      store.endPageFullscreen();
    }
    requestNativeFullscreen(on, 'user');
  };
  w._dbSetWindowFullscreen = setWindowFullscreen;
  w._dbChromeFullscreen = () => !w.isDestroyed() && full.chromeHidden(w.isFullScreen());
  const store = new TabViewStore({
    win: w,
    makeView: () => new WebContentsView({
      webPreferences: { session: tabSession, plugins: true, sandbox: true }
    }),
    wire: (contents, send) => {
      wirePageZoom(contents, (factor) => send('page-zoom', { factor }));
      wireGuest(contents, { owner: w });
    },
    onEvent: (tabId, type, payload) => {
      if (w.isDestroyed()) return;
      if (type === 'html-fullscreen') {
        if (payload && payload.on) {
          if (full.pendingWindow === false) { store.endPageFullscreen(); return; }
          full.enterPage();
          if (!w.isFullScreen()) requestNativeFullscreen(true, 'page-enter');
          else syncFullscreen('page-enter');
        } else {
          full.leavePage();
          if (full.pageOwnsWindow(w.isFullScreen()) ||
              (full.pendingWindow === true && !full.userWindowFull)) {
            requestNativeFullscreen(false, 'page-leave');
          } else syncFullscreen('page-leave');
        }
        return;
      }
      w.webContents.send('tabview:event', { tabId, type, payload });
    },
    addTab: (contents) => { try { if (chromeExtensions) chromeExtensions.addTab(contents, w); } catch {} },
    selectTab: (contents) => { try { if (chromeExtensions) chromeExtensions.selectTab(contents); } catch {} },
    removeTab: (contents) => { try { if (chromeExtensions) chromeExtensions.removeTab(contents, w); } catch {} }
  });
  tabStores.set(w.id, store);
  w.on('closed', () => { cancelFullscreenCheck(); store.destroyAll(); tabStores.delete(w.id); });
  const nativeFullscreenChanged = (on) => {
    if (w.isDestroyed()) return;
    // A delayed opposite event must not undo a newer request.
    if (on !== w.isFullScreen() || !full.acknowledgeWindow(on)) return;
    cancelFullscreenCheck();
    if (!on) {
      full.leaveWindow();
      store.endPageFullscreen();
    }
    syncFullscreen(on ? 'window-enter' : 'window-leave');
  };
  w.on('enter-full-screen', () => nativeFullscreenChanged(true));
  w.on('leave-full-screen', () => nativeFullscreenChanged(false));
  w.on('resize', () => syncFullscreen('resize'));
  w.on('restore', () => syncFullscreen('restore'));
  w.on('focus', () => syncFullscreen('focus'));
  w.on('show', () => syncFullscreen('show'));
  w.webContents.on('did-finish-load', () => syncFullscreen('shell-ready'));
  const q = [];
  if (opts.url) q.push('url=' + encodeURIComponent(opts.url));
  if (opts.private) q.push('private=1', 'partition=' + encodeURIComponent(opts.partition || privatePartitionName));
  // tell the shell the restored width so it can hold its first guest until the
  // saved-maximized window has actually reached the work area (see
  // waitForStartWidth in renderer.js).
  if (saved && settings.windowBounds.maximized) {
    q.push('max=1', 'w=' + saved.width);
  }
  trace('win:constructed');
  // The shell's preload exposes the whole browser IPC bridge, so this window
  // must never render anything but our own dbapp UI. Chromium will navigate a
  // page on a dropped link or file; without this guard that page would inherit
  // window.darkblood.
  const guardShellNavigation = (event, url) => {
    if (isShellUrl(url)) return;
    event.preventDefault();
    console.log('[shell] blocked navigation to', String(url).slice(0, 120));
  };
  w.webContents.on('will-navigate', guardShellNavigation);
  w.webContents.on('will-redirect', guardShellNavigation);
  // display sleep follows the screen: a shown window can hold it for a video,
  // a hidden or minimized one releases it. Hiding is not the same as closing:
  // a video that resumes after restore must block again.
  const shellShown = () => { visibleShells.add(w); syncShellVisible(); };
  const shellHidden = () => { visibleShells.delete(w); syncShellVisible(); };
  w.on('show', shellShown);
  w.on('restore', shellShown);
  w.on('hide', shellHidden);
  w.on('minimize', shellHidden);
  w.on('closed', shellHidden);
  w.webContents.once('dom-ready', () => trace('shell:dom-ready'));
  w.webContents.once('did-finish-load', () => trace('shell:did-finish-load'));
  w.loadURL('dbapp://browser/index.html' + (q.length ? '?' + q.join('&') : ''));
  trace('win:loadurl-called');
  w.once('ready-to-show', () => {
    trace('win:ready-to-show');
    // maximize before the first paint: opening at 1280 and maximizing after
    // show made every page load lay out twice (and left the guest's masonry
    // measuring the wrong width)
    if (saved && settings.windowBounds.maximized) w.maximize();
    w.show();
    trace('win:shown');
  });

  if (!opts.detached && !opts.private) {
    rendererReady = false;   // fresh renderer: queue handoffs until it asks
    w.on('closed', () => { win = null; rendererReady = false; });
    trackWindowBounds(w);
  }
  if (opts.private) privateWins.add(w);
  w.on('closed', () => {
    detachedWins.delete(w);
    if (opts.private) {
      privateWins.delete(w);
      if (!privateWins.size) clearPrivateSession();
    }
  });
  // surface renderer errors on our stdout so failures aren't silent
  w.webContents.on('console-message', (e) => {
    console.log('[renderer]', e.message);
  });
  // keep new windows (popups, target=_blank) inside the same webview user,
  // opening in the system default is fine for now
  w.webContents.setWindowOpenHandler(({ url }) => {
    w.webContents.send('open-in-new-tab', url);
    return { action: 'deny' };
  });
  return w;
}

// ---------- popups opened by page content ----------
// A <webview> without allowpopups blocks window.open() before any JS handler
// sees it, so OAuth ("Continue with Google"), passkey and payment popups used
// to return null and do nothing. main.js now decides every request: a window
// with features becomes a real child BrowserWindow — native opener,
// window.close() and postMessage all keep working, which is what the OAuth
// handshake needs — while a plain new-window request still becomes a tab in
// the shell that hosts the page.

function popupFeatures(features) {
  const out = {};
  for (const part of String(features || '').split(',')) {
    const eq = part.indexOf('=');
    const key = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (key) out[key] = eq < 0 ? true : part.slice(eq + 1).trim();
  }
  return out;
}

const featurePx = (value, fallback, min, max) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(n, max)) : fallback;
};

function wantsPopup(details) {
  // Chromium makes a popup only when window features are present. target=_blank
  // and middle-click carry none and belong in the tab strip. about:blank is the
  // script scratchpad case (window.open then document.write) and needs the
  // opener proxy a tab cannot provide.
  if (String(details?.features || '').trim()) return true;
  return /^about:blank(?:[?#]|$)/i.test(String(details?.url || ''));
}

// the shell window that owns a page: its host webContents for a guest, itself
// for a shell page, and the primary window for windows without a tab strip
function shellFor(contents) {
  if (!contents || contents.isDestroyed()) return win;
  // a tab view has no hostWebContents; its owner window was recorded at create
  const owned = ownerOf(contents);
  if (owned && !owned.isDestroyed()) return owned;
  const host = contents.hostWebContents;
  if (host) {
    const hostWin = BrowserWindow.fromWebContents(host);
    if (hostWin && !hostWin.isDestroyed()) return hostWin;
  }
  const own = BrowserWindow.fromWebContents(contents);
  if (own && !own.isDestroyed()) {
    if (!popupWins.has(own)) return own;
    // a popup belongs to the window that opened it, not the primary: a private
    // popup's permission card and new tabs must stay in the private window
    const opener = popupOwner.get(own);
    const ownerWin = opener && !opener.isDestroyed() ? shellFor(opener) : null;
    if (ownerWin && !ownerWin.isDestroyed()) return ownerWin;
  }
  return win;
}

function popupWindowOptions(details, opener) {
  const f = popupFeatures(details?.features);
  const width = featurePx(f.width, 800, 240, 2400);
  const height = featurePx(f.height, 600, 200, 2000);
  const opts = {
    width,
    height,
    minWidth: 240,
    minHeight: 200,
    // native close button: a site that never calls window.close() (failed or
    // abandoned sign-in) must not strand the user with no way out
    frame: true,
    autoHideMenuBar: true,
    backgroundColor: '#171321',
    // same session as the opener: a private popup must not fall back to the
    // persistent store
    webPreferences: { session: opener && !opener.isDestroyed() ? opener.session : session.fromPartition('persist:main') }
  };
  const left = parseInt(f.left, 10);
  const top = parseInt(f.top, 10);
  if (Number.isFinite(left)) opts.x = left;
  if (Number.isFinite(top)) opts.y = top;
  if (!('x' in opts) && !('y' in opts)) {
    const shell = shellFor(opener);
    if (shell && !shell.isDestroyed()) {
      const b = shell.getBounds();
      opts.x = Math.round(b.x + (b.width - width) / 2);
      opts.y = Math.round(b.y + (b.height - height) / 2);
    }
  }
  const resizable = String(f.resizable ?? '').toLowerCase();
  if (resizable === 'no' || resizable === '0') opts.resizable = false;
  return opts;
}

function routeWindowOpen(opener, details) {
  if (wantsPopup(details)) {
    return { action: 'allow', overrideBrowserWindowOptions: popupWindowOptions(details, opener) };
  }
  const shell = shellFor(opener);
  if (shell && !shell.isDestroyed()) {
    shell.webContents.send('open-in-new-tab', details?.url || 'about:blank');
  }
  return { action: 'deny' };
}

function injectIdentity(contents) {
  if (!contents || contents.isDestroyed()) return;
  contents.executeJavaScript(CHROMEISH_HOOK + UA_HOOK, true).catch(() => {});
  try {
    const host = passkeyHost(contents.getURL());
    contents.executeJavaScript(
      PASSKEY_HOOK(JSON.stringify(passkeyMap(host, passkeyCache || [])), !!passkeyCache),
      false).catch(() => {});
  } catch {}
}

// a child window Electron created for an allowed window.open()
function adoptPopup(child, opener) {
  popupWins.add(child);
  popupOwner.set(child, opener);
  child.setMenuBarVisibility(false);
  // popups never had a tab's worth of wiring: same authenticator, hooks and
  // new-window routing as a guest, but no tab strip and no session entry
  const ownerWin = shellFor(opener);
  setOwner(child.webContents, ownerWin);
  wireGuest(child.webContents, { owner: ownerWin, injectIdentity: true });
  // destroy, not close(): a page with a beforeunload handler (any half-filled
  // sign-in form) can veto close(), and a popup must never outlive its opener
  const closeWithOpener = () => { if (!child.isDestroyed()) child.destroy(); };
  if (opener && !opener.isDestroyed()) opener.once('destroyed', closeWithOpener);
  child.once('closed', () => {
    popupWins.delete(child);
    popupOwner.delete(child);
    if (opener && !opener.isDestroyed()) opener.removeListener('destroyed', closeWithOpener);
  });
  console.log('[popup]', child.getSize().join('x'));
}

// drag a tab below the strip: it becomes its own window of the same session
function openDetachedWindow(url, from) {
  const b = from && !from.isDestroyed() ? from.getBounds()
    : (win && !win.isDestroyed() ? win.getBounds() : null);
  // offset, so it reads as a new window rather than a modal clone
  const bounds = b ? { x: b.x + 40, y: b.y + 40, width: b.width, height: b.height } : undefined;
  const ses = from && !from.isDestroyed() ? from.webContents.session : null;
  const isPrivate = !!privateSession && ses === privateSession;
  const w = createWindow({
    detached: true, private: isPrivate,
    session: isPrivate ? ses : undefined,
    partition: isPrivate ? privatePartitionName : undefined,
    url, bounds
  });
  detachedWins.add(w);
  return w;
}


// ---------- session restore ----------
const SESSION_FILE = () => path.join(app.getPath('userData'), 'session.json');
// session.json belongs to the primary window. A torn-out window restores its one
// tab from the URL and its saves are dropped here, so detaching can neither
// duplicate nor corrupt the saved session (documented limitation: a detached
// tab is not part of session restore until it is closed in its own window).
const isPrimarySender = (e) => BrowserWindow.fromWebContents(e.sender) === win;
// The renderer reads the session once at startup and then owns the file.
// Until that read happened, a save would be the shell reporting the tabs it
// has *so far* (usually none) and would wipe the session we are about to
// restore - so saves are ignored until the session has been read.
let sessionRead = false;
let lastSessionTabs = null;
ipcMain.handle('session:get', (e) => {
  if (!isPrimarySender(e)) return [];
  const t = process.uptime() * 1000;
  let out = [];
  try { out = JSON.parse(fs.readFileSync(SESSION_FILE(), 'utf8')); } catch { out = []; }
  if (!Array.isArray(out)) out = [];
  if (!out.length) {
    try {
      const bak = JSON.parse(fs.readFileSync(SESSION_FILE() + '.bak', 'utf8'));
      if (Array.isArray(bak) && bak.length) out = bak;
    } catch {}
  }
  sessionRead = true;
  trace('io:session-get ' + (process.uptime() * 1000 - t).toFixed(1) + 'ms tabs=' + out.length);
  return out;
});
ipcMain.on('session:save', (e, tabs) => {
  if (!isPrimarySender(e)) return;
  if (!sessionRead) return;   // still starting up: would overwrite the session
  lastSessionTabs = tabs;
  // written right away: the renderer already throttles how often it sends,
  // and a delayed write can be lost when the browser quits
  try { writeFileAtomicKeepBackup(SESSION_FILE(), JSON.stringify(tabs)); } catch {}
});

ipcMain.handle('tab:detach', (e, url) => {
  const from = BrowserWindow.fromWebContents(e.sender);
  if (!from || !/^https?:\/\//i.test(String(url || ''))) return false;
  openDetachedWindow(String(url), from);
  return true;
});

// window controls for the frameless titlebar (per-window)
ipcMain.on('win', (e, action, arg) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return;
  if (action === 'minimize') w.minimize();
  else if (action === 'maximize') w.isMaximized() ? w.unmaximize() : w.maximize();
  else if (action === 'fullscreen') {
    if (w._dbSetWindowFullscreen) w._dbSetWindowFullscreen(arg);
    else w.setFullScreen(typeof arg === 'boolean' ? arg : !w.isFullScreen());
  }
  else if (action === 'close') w.close();
});
ipcMain.on('win:private', () => createWindow({ private: true }));

let blockedCount = 0;
let blocker = null;                // the engine; null until it is deserialized
let shieldsOff = new Set();        // hostnames with shields disabled by the user
const OFF_FILE = () => path.join(app.getPath('userData'), 'shields-off.json');

const hostOf = (url) => {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
};
const shieldsOffFor = (url) => shieldsOff.has(hostOf(url));

// shields: easylist + easyprivacy, engine cached in userData after first build.
// Wired by hand instead of enableBlockingInSession() so we can gate EVERYTHING
// (network + cosmetics) per-hostname: click the shield to toggle a site off.
//
// Startup order matters here. Deserializing the 6 MB engine is ~30 ms of main-
// thread work, and the old code spent it before the window existed. It now runs
// once the shell has loaded (and before the first tab can navigate), off the
// path to the window appearing. Requests that arrive meanwhile are HELD, not
// dropped: Electron keeps a request pending until its webRequest callback
// fires, so shields still filter the first page. The hold is capped at
// SHIELD_HOLD_MS — a first-run build fetches the lists from the network and
// could take seconds; past the cap requests pass unfiltered, exactly as they
// did before, when these handlers did not exist yet.
const SHIELD_HOLD_MS = 1000;
let shieldHold = [];          // [{kind, details, cb}] while the engine loads
let shieldHoldTimer = 0;      // null once requests dispatch straight through

function dispatchShield(kind, details, cb) {
  try {
    if (!blocker) return cb({});
    if (kind === 'request') blocker.onBeforeRequest(details, cb);
    else blocker.onHeadersReceived(details, cb);
  } catch { cb({}); }
}

function flushShieldHold() {
  clearTimeout(shieldHoldTimer);
  shieldHoldTimer = 0;
  if (!shieldHold) return;
  const held = shieldHold;
  shieldHold = null;            // from here requests dispatch straight through
  if (TRACE_ON && held.length) trace('shields:held-flushed ' + held.length);
  for (const h of held) dispatchShield(h.kind, h.details, h.cb);
}

// synchronous and engine-free: called before the window is created so no tab
// can ever make a request that this session has no listener for
function initShields(sess, registerIpc = true) {
  try {
    if (fs.existsSync(OFF_FILE())) {
      shieldsOff = new Set(JSON.parse(fs.readFileSync(OFF_FILE(), 'utf8')));
    }
  } catch {}

  // network filters, gated per-host and scheme — never touch extension,
  // devtools or internal schemes (the blocker would cancel them)
  const shiedlable = (u) => /^https?:\/\//.test(u);
  const gate = (kind) => (details, cb) => {
    if (!shiedlable(details.url) || shieldsOffFor(details.url)) return cb({});
    if (blocker) return dispatchShield(kind, details, cb);
    if (!shieldHold) return cb({});
    shieldHold.push({ kind, details, cb });
    if (!shieldHoldTimer) shieldHoldTimer = setTimeout(flushShieldHold, SHIELD_HOLD_MS);
  };
  sess.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, gate('request'));
  sess.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, gate('headers'));

  // a second session (private) needs the filters, not a second copy of the
  // global IPC handlers
  if (!registerIpc) return;

  // per-site toggle API for the shield button. Registered here, not with the
  // engine: the shell asks for the state of the first tab immediately.
  ipcMain.handle('shields:toggle', (_e, url) => {
    const host = hostOf(url);
    if (!host) return true;
    if (shieldsOff.has(host)) shieldsOff.delete(host);
    else shieldsOff.add(host);
    fs.writeFileSync(OFF_FILE(), JSON.stringify([...shieldsOff]));
    console.log('[shields]', host, shieldsOff.has(host) ? 'OFF' : 'ON');
    return !shieldsOff.has(host);
  });
  ipcMain.handle('shields:state', (_e, url) => !shieldsOffFor(url));
  ipcMain.handle('shields:count', () => blockedCount);
}

// the engine itself: read/deserialize (or build on first run). Called once the
// shell page has loaded, never before the window is created.
async function startShieldEngine() {
  const tShields = process.uptime() * 1000;
  trace('shields:start');
  try {
    const ENGINE_FILE = path.join(app.getPath('userData'), 'adblocker-engine.bin');
    // filter lists are a moving target — rebuild if the cache is older than 7 days
    const stale = fs.existsSync(ENGINE_FILE) &&
      (Date.now() - fs.statSync(ENGINE_FILE).mtimeMs) > 7 * 24 * 3600 * 1000;
    if (stale) console.log('[shields] cache is stale, rebuilding...');
    if (fs.existsSync(ENGINE_FILE) && !stale) {
      const tRead = process.uptime() * 1000;
      const raw = fs.readFileSync(ENGINE_FILE);
      trace('shields:engine-read ' + (process.uptime() * 1000 - tRead).toFixed(1) + 'ms');
      const tDe = process.uptime() * 1000;
      blocker = await ElectronBlocker.deserialize(raw);
      trace('shields:engine-deserialize ' + (process.uptime() * 1000 - tDe).toFixed(1) + 'ms');
      console.log('[shields] engine loaded from cache');
    } else {
      console.log('[shields] building engine from lists (first run)...');
      blocker = await ElectronBlocker.fromLists(fetch, [
        'https://easylist.to/easylist/easylist.txt',
        'https://easylist.to/easylist/easyprivacy.txt',
        // uBlock Origin's live lists — 'quick-fixes' is the one that fights YouTube ads
        'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt',
        'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/quick-fixes.txt',
        'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/badware.txt',
        'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/annoyances.txt'
      ]);
      fs.writeFileSync(ENGINE_FILE, blocker.serialize());
      console.log('[shields] engine built and cached');
    }

    // NOTE: the library's cosmetic-filter preload (dist/commonjs/preload_path.js)
    // cannot run in a sandboxed webview — it requires node:path, which fails as
    // "module not found" on every page load. Element hiding is done by the
    // in-page kill-list in renderer.js instead, so the preload is not registered.

    blocker.on('request-blocked', (request) => {
      blockedCount++;
      if (TRACE_ON && blockedCount <= 3) {
        trace('shields:blocked ' + String(request && request.url ? request.url : request).slice(0, 80));
      }
      for (const w of BrowserWindow.getAllWindows()) {
        w.webContents.send('shields', blockedCount);
      }
    });

    console.log('[shields] enabled on persist:main');
    trace('shields:ready ' + (process.uptime() * 1000 - tShields).toFixed(1) + 'ms');
  } catch (e) {
    console.log('[shields] failed:', e.message);
  } finally {
    // held requests go out either way: filtered when the engine is up,
    // untouched when the build failed (never left hanging)
    flushShieldHold();
  }
}

// Camera, microphone, clipboard reads and location share one prompt. main asks
// the shell that owns the page and stores the answer per origin in
// settings.json, so a site is not asked again on every launch; Settings has a
// reset that clears them. Closing the tab or window while the card is open is
// not an answer, so it writes nothing.
const permissionPrompts = new PromptBook();

const sitePermissions = () => normalizeSitePermissions(settings.sitePermissions);
const saveSitePermissions = (next) => {
  settings = { ...settings, sitePermissions: next };
  saveSettings();
};
const decidePermission = (origin, kinds, allow) => saveSitePermissions(
  rememberPermission(sitePermissions(), origin, kinds, allow)
);

// Where the request came from. Chromium supplies the security origin for most
// permissions; the tab's own URL is the last resort (and is already checked by
// mediaOrigin, so dbapp:// and file:// never get a stored answer).
const permissionOrigin = (contents, details, fallback) => mediaOrigin(
  (details && details.securityOrigin) ||
  (details && details.requestingUrl) ||
  fallback ||
  (contents && !contents.isDestroyed() && contents.getURL())
);

// What Electron's permission names mean in the store: 'media' is camera
// (video) and microphone (audio). Anything else has no kinds and is not asked.
function permissionKinds(permission, details) {
  if (permission === 'media') return kindsOfMedia(mediaTypesOf(details));
  if (permission === 'clipboard-read') return ['clipboard'];
  if (permission === 'geolocation') return ['location'];
  return [];
}

function settlePermission(prompt, allow, { persist = true, dismiss = false } = {}) {
  if (permissionPrompts.settle(prompt.id) !== prompt) return;
  prompt.cleanup();
  // The card lives in the shell, so clicking it moved keyboard focus off the
  // page that asked. Hand focus back: a clipboard read fails with "document
  // is not focused" even once it has been granted.
  try { if (prompt.guest && !prompt.guest.isDestroyed()) prompt.guest.focus(); } catch {}
  if (persist && !prompt.private) decidePermission(prompt.origin, prompt.kinds, allow);
  for (const callback of prompt.callbacks) {
    try { callback(!!allow); } catch {}
  }
  if (dismiss && !prompt.host.isDestroyed()) {
    try { prompt.host.send('permission-cancel', prompt.id); } catch {}
  }
}

// Watch one request's tab. Navigating to another page (not a hash change) or
// closing the tab withdraws that request only. Returns the detach function.
function watchGuest(contents, onGone) {
  const onNavigate = (e, url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) onGone();
  };
  const onDestroyed = () => onGone();
  contents.on('did-start-navigation', onNavigate);
  contents.once('destroyed', onDestroyed);
  return () => {
    try { contents.removeListener('did-start-navigation', onNavigate); } catch {}
    try { contents.removeListener('destroyed', onDestroyed); } catch {}
  };
}

// A request that gave up is not an answer, so nothing is stored. The card
// closes only when no request is still waiting on it.
function withdrawRequest(prompt, callback) {
  if (!permissionPrompts.drop(prompt, callback)) return;
  prompt.leaves.get(callback)?.();
  prompt.leaves.delete(callback);
  try { callback(false); } catch {}
  if (!prompt.callbacks.length) settlePermission(prompt, false, { persist: false, dismiss: true });
}

// The check handler runs first (and says no while undecided); Electron then
// makes the request, which lands here and opens the shell prompt.
function askPermission(contents, callback, kinds, origin) {
  if (!origin || !kinds.length) return callback(false);
  if (contents && contents.isDestroyed()) return callback(false);
  // a private window starts with no remembered answers and stores none
  const isPrivate = !!privateSession && contents && contents.session === privateSession;
  if (!isPrivate) {
    const decision = decisionFor(sitePermissions(), origin, kinds);
    if (decision === 'allow') return callback(true);
    if (decision === 'block') return callback(false);
  }

  // a popup has no shell of its own, but the primary window can still ask
  const shell = shellFor(contents);
  const host = shell && !shell.isDestroyed() ? shell.webContents : null;
  if (!host || host.isDestroyed()) return callback(false);

  // one card per window/origin/kind set: a page that asks twice while the user
  // is deciding joins the prompt that is already open
  const { prompt, joined } = permissionPrompts.open(host, origin, kinds, callback);
  if (!joined) {
    prompt.guest = contents;
    prompt.private = isPrivate;
    prompt.leaves = new Map();
  }
  // every joined request keeps its own tab watch
  prompt.leaves.set(callback, watchGuest(contents, () => withdrawRequest(prompt, callback)));
  if (joined) return;

  const hostGone = () => settlePermission(prompt, false, { persist: false });
  prompt.cleanup = () => {
    try { host.removeListener('destroyed', hostGone); } catch {}
    for (const detach of prompt.leaves.values()) detach();
    prompt.leaves.clear();
  };
  host.once('destroyed', hostGone);
  try {
    host.send('permission-request', {
      id: prompt.id, origin, kinds, what: sentenceFor(kinds),
      wcId: contents && contents.id
    });
  } catch { settlePermission(prompt, false, { persist: false }); }
}

ipcMain.on('permission-response', (event, id, allow) => {
  const prompt = permissionPrompts.get(Number(id));
  if (!prompt || event.sender !== prompt.host) return;
  settlePermission(prompt, allow === true);
});

function initPermissions(sess) {
  sess.setPermissionRequestHandler((contents, permission, callback, details) => {
    const kinds = permissionKinds(permission, details);
    if (kinds.length) return askPermission(contents, callback, kinds, permissionOrigin(contents, details));
    callback(isPermissionAllowed(permission));
  });
  sess.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (permission === 'media' || permission === 'clipboard-read' || permission === 'geolocation') {
      const kinds = permission === 'media'
        ? kindOfMediaType(details && details.mediaType)
        : permissionKinds(permission, details);
      const origin = permissionOrigin(contents, details, requestingOrigin);
      if (privateSession && contents && contents.session === privateSession) return false;
      return decisionFor(sitePermissions(), origin, kinds) === 'allow';
    }
    return isPermissionAllowed(permission);
  });
}

// ---------- settings ----------
const DATA = (f) => path.join(app.getPath('userData'), f);
// A plain write can be cut in half by a crash or a full disk, and a
// truncated file reads back as "no bookmarks", "no session", "no settings" -
// the browser looks like it forgot everything. The helpers in lib/store.js
// write atomically and keep the previous good copy as a fallback.
const {
  writeFileAtomic, writeFileAtomicKeepBackup, readJsonFile, removeFileCopies, serializeFileOperations
} = require('./lib/store.js');
const { checkForUpdate } = require('./lib/update.js');
const readJson = (f, fallback) => readJsonFile(DATA(f), fallback);
// one debounce per file — a single shared timer let a history write cancel a
// pending bookmarks write (losing saved scroll positions)
// file -> { timer, data }: only files with a pending write are in the map
const saveTimers = new Map();
const writeJsonSoon = (f, data) => {
  clearTimeout(saveTimers.get(f)?.timer);
  const timer = setTimeout(() => {
    saveTimers.delete(f);
    try { writeFileAtomicKeepBackup(DATA(f), JSON.stringify(data)); } catch {}
  }, 500);
  saveTimers.set(f, { timer, data });
};
const purgeSavedJson = (f, replacement) => {
  clearTimeout(saveTimers.get(f)?.timer);
  saveTimers.delete(f);
  removeFileCopies(DATA(f));
  if (replacement !== undefined) writeFileAtomic(DATA(f), JSON.stringify(replacement));
};
// before-quit has to beat the 500 ms debounce: otherwise the last bookmark,
// scroll position or history entry never reaches disk. Only the files that
// are still pending are written.
const flushDebouncedJson = () => {
  for (const [f, { timer, data }] of saveTimers) {
    clearTimeout(timer);
    try { writeFileAtomicKeepBackup(DATA(f), JSON.stringify(data)); } catch {}
  }
  saveTimers.clear();
};

const SETTINGS_DEFAULTS = {
  searchEngine: 'ddg',       // key into SEARCH_ENGINES
  aiSite: 'chatgpt',         // key into AI_SITES in renderer.js
  sleepMinutes: 15,          // park background tabs after this long
  accent: '#eb6f92',         // UI accent color
  downloadsUseAbd: true,     // hand downloads to AB Download Manager
  downloadsPort: 15151,      // AB DM REST port
  startup: 'resume',         // 'resume' saved session | 'fresh' new tab
  protonPass: true,          // load the real Proton Pass extension in the normal session
  mpvPath: 'mpv',            // command used for "open video in mpv"
  mpvArgs: '',               // extra arguments before the address
  mpvShortcut: false,        // Ctrl+Shift+M opens the page video in mpv
  screenshotDir: path.join(app.getPath('pictures'), 'darkblood'),   // PNG files go here
  windowBounds: null,        // last primary-window geometry + maximized flag
  sitePermissions: {}        // origin -> { camera|microphone|clipboard|location: 'allow'|'block' }
};
const SEARCH_ENGINES = {
  ddg:       { name: 'DuckDuckGo',   url: 'https://duckduckgo.com/?q=%s' },
  google:    { name: 'Google',       url: 'https://www.google.com/search?q=%s' },
  startpage: { name: 'Startpage',    url: 'https://www.startpage.com/sp/search?query=%s' },
  brave:     { name: 'Brave Search', url: 'https://search.brave.com/search?q=%s' }
};

const tSettings = process.uptime() * 1000;
let settings = { ...SETTINGS_DEFAULTS, ...readJson('settings.json', {}) };
// a hand-edited or truncated file must not become a grant for a bogus origin
settings.sitePermissions = normalizeSitePermissions(settings.sitePermissions);
trace('io:settings-read ' + (process.uptime() * 1000 - tSettings).toFixed(1) + 'ms');
const saveSettings = () => {
  try { writeFileAtomicKeepBackup(DATA('settings.json'), JSON.stringify(settings, null, 2)); } catch {}
};
// what the settings page and the host renderer see: the stored values plus
// the derived search template, so only main.js knows the engine URLs
const STORE_MARK = 0x45;               // 'E'
// The shell loads Settings at launch, and probing safeStorage on Electron 44
// can open KWallet. A format marker shows encryption, not which key protected it.
const keyringStatus = () => {
  try {
    const buf = fs.readFileSync(DATA('passkeys.json'));
    return keyringState(buf[0] === STORE_MARK, 'unknown');
  } catch (error) {
    return error.code === 'ENOENT' ? null : keyringState(null, 'unknown');
  }
};
const settingsView = () => {
  const eng = SEARCH_ENGINES[settings.searchEngine] || SEARCH_ENGINES.ddg;
  return {
    ...settings, searchUrl: eng.url, searchName: eng.name,
    sitePermissions: normalizeSitePermissions(settings.sitePermissions),
    protonPass: { ...protonPass },
    protonVpn: protonVpnStatus(),
    version: app.getVersion(), keyring: keyringStatus()
  };
};

ipcMain.handle('settings:get', () => settingsView());
// the Ask bar's last resort: by the time the AI site shows a sign-in page, the
// renderer's click may be too old to write the clipboard; main needs no gesture
ipcMain.handle('clip:write', (_e, text) => { copyText(text); return true; });
// settings page "Check for updates": asks GitHub for the latest published release
ipcMain.handle('update:check', () => checkForUpdate({ fetch: net.fetch, current: app.getVersion() }));
// One validator for the settings page and a restored backup: a file must not
// set fields the page itself cannot write.
const SETTINGS_PATCH_KEYS = new Set([
  'searchEngine', 'aiSite', 'sleepMinutes', 'accent',
  'downloadsUseAbd', 'downloadsPort', 'startup',
  'mpvPath', 'mpvArgs', 'mpvShortcut', 'screenshotDir', 'protonPass'
]);
function sanitizeSettingsPatch(patch, onlyKnown = false) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const next = { ...patch };
  if (onlyKnown) for (const k of Object.keys(next)) if (!SETTINGS_PATCH_KEYS.has(k)) delete next[k];
  // only the reset handler and the prompt write these; a page patch must not
  if ('sitePermissions' in next) delete next.sitePermissions;
  if ('searchEngine' in next && !SEARCH_ENGINES[next.searchEngine]) delete next.searchEngine;
  if ('aiSite' in next && !/^(chatgpt|claude|perplexity|grok|deepseek)$/.test(String(next.aiSite))) delete next.aiSite;
  if ('sleepMinutes' in next) {
    const n = Number(next.sleepMinutes);
    next.sleepMinutes = Number.isFinite(n) ? Math.min(240, Math.max(1, Math.round(n))) : SETTINGS_DEFAULTS.sleepMinutes;
  }
  if ('downloadsPort' in next) {
    const n = Number(next.downloadsPort);
    next.downloadsPort = Number.isFinite(n) ? Math.min(65535, Math.max(1, Math.round(n))) : SETTINGS_DEFAULTS.downloadsPort;
  }
  if ('accent' in next && !/^#[0-9a-f]{6}$/i.test(String(next.accent))) delete next.accent;
  if ('downloadsUseAbd' in next) next.downloadsUseAbd = !!next.downloadsUseAbd;
  if ('startup' in next && !/^(resume|fresh)$/.test(String(next.startup))) delete next.startup;
  if ('mpvPath' in next) next.mpvPath = String(next.mpvPath || '').trim().slice(0, 400) || 'mpv';
  if ('mpvArgs' in next) next.mpvArgs = String(next.mpvArgs || '').slice(0, 400);
  if ('mpvShortcut' in next) next.mpvShortcut = !!next.mpvShortcut;
  if ('protonPass' in next) next.protonPass = !!next.protonPass;
  if ('screenshotDir' in next) {
    const d = String(next.screenshotDir || '').trim();
    next.screenshotDir = d && path.isAbsolute(d) ? d : path.join(app.getPath('pictures'), 'darkblood');
  }
  return next;
}

ipcMain.handle('settings:set', async (_e, patch) => {
  const next = sanitizeSettingsPatch(patch);
  if (Object.keys(next).length) {
    settings = { ...settings, ...next };
    saveSettings();
    // the Proton Pass switch takes effect at once, not after a restart
    if ('protonPass' in next) await applyProtonPass(settings.protonPass);
  }
  return settingsView();
});

// Settings' reset control: forget every site answer. Cards that are still open
// keep running (they belong to a request the user is looking at right now).
ipcMain.handle('permissions:reset', () => {
  saveSitePermissions({});
  return settingsView();
});

// ---------- cookies import (bootstrap a session from another browser) ----------
// Netscape cookies.txt, the format every "export cookies" extension writes:
//   domain \t includeSubdomains \t path \t secure \t expiry \t name \t value
// Lines starting with '#' are comments EXCEPT '#HttpOnly_<domain>' — those are
// real cookies (Google's auth cookies are httpOnly), so they are imported too.
async function importCookies(file) {
  const out = { imported: 0, failed: 0, error: '' };
  let text;
  try {
    const p = String(file || '').trim().replace(/^~(?=\/)/, os.homedir());
    if (!p) { out.error = 'No file path given'; return out; }
    text = fs.readFileSync(p, 'utf8');
  } catch (e) {
    out.error = e.message;
    return out;
  }
  const sess = session.fromPartition('persist:main');
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    let httpOnly = false;
    if (/^#HttpOnly_/i.test(line)) { httpOnly = true; line = line.replace(/^#HttpOnly_/i, ''); }
    else if (line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f.length < 7) { if (f.length > 1) out.failed++; continue; }
    const [domain, , cpath, secureFlag, expiry, name, ...rest] = f;
    const value = rest.join('\t');
    if (!domain || !name) { out.failed++; continue; }
    const secure = String(secureFlag).trim().toUpperCase() === 'TRUE';
    // a leading dot marks a domain cookie: keep it in `domain`, the url host must not have it
    const host = domain.replace(/^\./, '');
    const cookie = {
      url: (secure ? 'https' : 'http') + '://' + host + (cpath || '/'),
      name, value, domain, path: cpath || '/', httpOnly
    };
    if (secure) cookie.secure = true;
    const exp = Number(expiry);
    if (Number.isFinite(exp) && exp > 0) cookie.expirationDate = exp;
    try { await sess.cookies.set(cookie); out.imported++; }
    catch (e) { out.failed++; if (!out.error) out.error = e.message; }
  }
  console.log('[cookies] imported', out.imported, 'failed', out.failed, out.error || '');
  return out;
}
ipcMain.handle('cookies:import', (_e, file) => importCookies(file));

// ---------- passkeys (built-in WebAuthn provider) ----------
// Chromium's DevTools protocol ships a spec-compliant software authenticator:
// WebAuthn.enable + addVirtualAuthenticator gives every guest webview a real
// platform authenticator, so navigator.credentials.create()/get() work in-page
// (no JS shims, no fake dialog). getCredentials exports the resident
// credential — private key included — so passkeys survive a restart; we keep
// them in userData/passkeys.json and re-add them on every attach.
// The store holds private keys, so it is encrypted at rest with the OS keyring
// (safeStorage: kwallet/gnome-keyring). Encrypted files start with the marker
// byte 'E' followed by the base64 ciphertext; plaintext JSON starts with '[' so
// the two are always distinguishable. Without a keyring it stays plaintext.
const PASSKEYS_FILE = () => DATA('passkeys.json');
// safeStorage.isEncryptionAvailable() is deprecated in Electron 45: every
// store write consulted it and earned a deprecation notice. There is no
// non-async replacement (isAsyncEncryptionAvailable() would make every store
// read/write async), and availability cannot change during a process
// lifetime — so consult it exactly once.
let encryptionAvailable = null;
const canEncrypt = () => {
  if (encryptionAvailable === null) encryptionAvailable = safeStorage.isEncryptionAvailable();
  return encryptionAvailable;
};
let storeMode = '';                    // 'encrypted' | 'plain'
const storeModeOnce = () => {
  if (!storeMode) {
    storeMode = canEncrypt() ? 'encrypted' : 'plain';
    console.log('[passkey] store:', storeMode);
  }
  return storeMode;
};
// A vault that exists but cannot be read is NOT an empty vault. When readStore
// answered [] here (as it used to), a later harvest/import merged fresh entries
// into "nothing" and wrote that back over the only copy — losing every stored
// passkey. Missing file = empty; anything else = throw.
class StoreError extends Error {}

const readStore = (file) => {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new StoreError('cannot read ' + path.basename(file) + ': ' + e.message);
  }
  if (!buf.length) return [];
  let text;
  if (buf[0] === STORE_MARK) {
    try {
      text = safeStorage.decryptString(Buffer.from(buf.slice(1).toString('utf8'), 'base64'));
    } catch (e) {
      throw new StoreError(path.basename(file) +
        ' is encrypted but the OS keyring could not decrypt it (' + (e.message || e) + ')');
    }
  } else {
    text = buf.toString('utf8');
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new StoreError(path.basename(file) + ' is corrupt: ' + e.message);
  }
};

// Writes must not be able to destroy the vault either:
//  * an encrypted file is never rewritten while the keyring is unavailable;
//    that would replace the ciphertext with plaintext private keys on disk
//  * a passkey write may not empty a non-empty vault unless the caller owns
//    that decision (deleting the last passkey passes allowEmpty)
//  * the previous copy is kept as .bak beside the atomically replaced file
const writeStore = (file, list, opts = {}) => {
  const { isPasskeys = false, allowEmpty = true } = opts;
  const json = JSON.stringify(list, null, 2);
  let existing = null;
  try { existing = fs.readFileSync(file); } catch {}
  const encrypted = !!(existing && existing.length && existing[0] === STORE_MARK);
  if (encrypted && !canEncrypt()) {
    throw new StoreError('refusing to rewrite ' + path.basename(file) +
      ' in plaintext: it is encrypted and the OS keyring is unavailable');
  }
  if (isPasskeys && !allowEmpty && Array.isArray(list) && !list.length &&
      existing && existing.length > 2) {
    throw new StoreError('refusing to empty the passkey vault');
  }
  if (canEncrypt()) {
    const blob = safeStorage.encryptString(json).toString('base64');
    writeFileAtomicKeepBackup(file, Buffer.concat([
      Buffer.from([STORE_MARK]), Buffer.from(blob, 'utf8')
    ]));
  } else {
    writeFileAtomicKeepBackup(file, json);
  }
  fs.chmodSync(file, 0o600);
  try { fs.chmodSync(file + '.bak', 0o600); } catch {}
};

const readPasskeys = () => {
  const list = readStore(PASSKEYS_FILE());
  if (!Array.isArray(list)) throw new StoreError('passkeys.json is not a list');
  return list.filter((p) => p && p.id && p.rpId && p.privateKeyPkcs8B64);
};
// The map is rebuilt on every page load. Reading and decrypting the vault is
// the expensive part, so keep the last list until something writes it.
let passkeyCache = null;
const readPasskeysCached = () => {
  if (!passkeyCache) passkeyCache = readPasskeys();
  return passkeyCache;
};
const writePasskeys = (list, opts = {}) => {
  try {
    return writeStore(PASSKEYS_FILE(), list, { isPasskeys: true, allowEmpty: !!opts.allowEmpty });
  } finally {
    passkeyCache = null;
  }
};

// a plaintext store from an earlier version is upgraded once, in place
function migratePasskeyStore() {
  let buf;
  try { buf = fs.readFileSync(PASSKEYS_FILE()); } catch { return; }
  // An encrypted vault needs no migration, and asking the keyring here is what
  // opened KWallet on every launch. Only a plaintext vault may touch it.
  if (!buf.length || buf[0] === STORE_MARK) return;
  if (storeModeOnce() !== 'encrypted') return;
  const list = (() => { try { return JSON.parse(buf.toString('utf8')); } catch { return null; } })();
  if (!Array.isArray(list)) return;
  try {
    writeStore(PASSKEYS_FILE(), list);
    console.log('[passkey] migrated plaintext store -> encrypted (' + list.length + ' passkey(s))');
  } catch (e) { console.log('[passkey] migration skipped:', e.message); }
}
const publicPasskey = (p) => ({ id: p.id, rpId: p.rpId, name: p.name, created: p.created });

// ---------- session cookies ----------
// Chromium throws session cookies away when the process exits, so a site you
// logged into without "remember me" logs you out on the next start - your
// tabs come back, but the session behind them does not. We keep the session
// half of the cookie jar in the OS keyring and put it back before the first
// page loads, which is what "continue where you left off" does elsewhere.
// Cookies that carry an expiry already survive a restart on their own.
const COOKIE_FILE = () => DATA('session-cookies.json');
const cookieSnapshot = async () => {
  const sess = session.fromPartition('persist:main');
  const all = await sess.cookies.get({});
  return all.filter((c) => c.session).map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    hostOnly: !!c.hostOnly,
    path: c.path || '/',
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    sameSite: c.sameSite || 'unspecified'
  }));
};
// Timer and quit snapshots must not restore cookies erased by Settings.
const sessionCookieOp = serializeFileOperations();
const saveSessionCookies = () => sessionCookieOp(async () => {
  if (!app.isReady()) return;
  try {
    const cookies = await cookieSnapshot();
    if (cookies.length) writeStore(COOKIE_FILE(), cookies);
    else removeFileCopies(COOKIE_FILE());
  } catch (e) { console.log('[cookies] save:', e.message); }
});
const restoreSessionCookies = async () => {
  const list = readStore(COOKIE_FILE());
  if (!Array.isArray(list) || !list.length) return 0;
  const sess = session.fromPartition('persist:main');
  let ok = 0;
  for (const c of list) {
    const domain = String(c.domain || '').replace(/^\./, '');
    if (!domain || !c.name) continue;
    const url = (c.secure ? 'https://' : 'http://') + domain + (c.path || '/');
    try {
      await sess.cookies.set({
        url,
        name: c.name,
        value: c.value,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        sameSite: c.sameSite || 'unspecified',
        // a host-only cookie stays host-only: handing it a domain would let it
        // leak to every subdomain
        ...(c.hostOnly ? {} : { domain: c.domain })
      });
      ok++;
    } catch (e) { console.log('[cookies] restore failed:', c.domain, c.name, e.message); }
  }
  if (ok) console.log('[cookies] restored', ok, 'session cookie(s)');
  return ok;
};

const authenticators = new Map();   // webContents.id -> { authenticatorId, wc }

// pull whatever the authenticator holds into passkeys.json; returns new entries
async function harvestPasskeys(state) {
  const wc = state.wc;
  if (!wc || wc.isDestroyed() || !wc.debugger.isAttached()) return [];
  // a passkey made in a private window stays in that window's authenticator
  if (privateSession && wc.session === privateSession) return [];
  let credentials = [];
  try {
    ({ credentials } = await wc.debugger.sendCommand(
      'WebAuthn.getCredentials', { authenticatorId: state.authenticatorId }));
  } catch (e) { console.log('[passkey] getCredentials:', e.message); return []; }
  // Nothing was created in this tab, so there is nothing to merge: do not read
  // (and decrypt) the vault on ordinary navigations.
  if (!credentials || !credentials.length) return [];
  let stored;
  try { stored = readPasskeysCached(); }
  catch (e) {
    // never merge into a vault that could not be read: the write would replace
    // the encrypted file with only the freshly harvested entries
    console.log('[passkey] harvest skipped, vault unreadable:', e.message);
    return [];
  }
  const known = new Set(stored.map((p) => p.id));
  const fresh = [];
  for (const c of credentials || []) {
    if (!c || !c.credentialId || !c.privateKey || !c.rpId || known.has(c.credentialId)) continue;
    fresh.push({
      id: c.credentialId,
      rpId: c.rpId,
      userHandleB64: c.userHandle || '',
      privateKeyPkcs8B64: c.privateKey,
      name: c.userName || c.rpId,
      created: Date.now()
    });
  }
  if (fresh.length) {
    try { writePasskeys(stored.concat(fresh)); }
    catch (e) { console.log('[passkey] harvest write failed:', e.message); return []; }
    console.log('[passkey] stored', fresh.length, 'new passkey(s):',
      fresh.map((p) => p.rpId).join(', '));
    // a trusted notice, unlike the page console message it replaces
    hostNotify(fresh.length === 1
      ? 'Passkey saved for ' + fresh[0].rpId
      : fresh.length + ' passkeys saved');
  }
  return fresh;
}

// ---------- restore: several stored passkeys for the same account ----------
// Chromium's virtual authenticator holds at most ONE discoverable credential
// per (rpId, userHandle) pair. device/fido/virtual_fido_device.cc
// State::InjectResidentKey() walks the existing registrations and returns
// false for a second one with the same RP ID hash and user id; the protocol
// reports that as "An error occurred trying to create the credential". A second
// internal (platform) authenticator does not get around it either: the CDP
// handler's AddVirtualAuthenticator() answers "Chrome only supports one
// internal authenticator per environment". Both were verified against this
// build (Electron 45.5.0 / Chromium 156) and read in the Chromium sources.
//
// A credential does not have to be discoverable to be usable here. The page
// hook (hooks.js, PASSKEY_HOOK) always hands the site an explicit allow-list,
// because Electron's WebAuthn delegate refuses an empty one, and a
// non-discoverable registration answers an allow-list get() with a normal
// assertion signed by its own key (verified end to end against a local relying
// party). Non-discoverable registrations have no per-account limit, so the
// second and later passkeys of an account are restored that way.
//
// Exactly one credential per account stays discoverable: the newest, so a site
// that asks without a list still gets the account's most recent credential.
const passkeyAccountKey = (p) => String(p.rpId) + '\u0000' + String(p.userHandleB64 || '');

// credential id -> true when that credential is the discoverable one for its
// account (the newest one; the vault is newest-first)
function passkeyPlan(list) {
  const seen = new Set();
  const plan = new Map();
  for (const p of list.slice().sort((a, b) => (b.created || 0) - (a.created || 0))) {
    const key = passkeyAccountKey(p);
    plan.set(p.id, !seen.has(key));
    seen.add(key);
  }
  return plan;
}

// install one stored passkey into a live virtual authenticator. Returns
// 'discoverable' for a resident (discoverable) registration, 'usable' when it
// had to be restored as an allow-list-only one, null when it could not be
// added at all.
async function addCredentialTo(state, p, opts = {}) {
  const wc = state?.wc;
  if (!wc || wc.isDestroyed() || !wc.debugger.isAttached()) return null;
  const add = (resident, extra) => wc.debugger.sendCommand('WebAuthn.addCredential', {
    authenticatorId: state.authenticatorId,
    credential: {
      credentialId: p.id,
      // NOTE: the protocol's Credential type spells this isResidentCredential
      // (not isResidentKey); credentialId, isResidentCredential, privateKey and
      // signCount are required, and a missing or misspelled one is rejected as
      // "Invalid parameters" before Chromium ever sees the credential.
      isResidentCredential: resident,
      rpId: p.rpId,
      privateKey: p.privateKeyPkcs8B64,
      signCount: 0,
      ...extra
    }
  });
  let residentError = '';
  if (opts.discoverable !== false) {
    try {
      await add(true, { userHandle: p.userHandleB64 || '' });
      return 'discoverable';
    } catch (e) {
      // the account already has a discoverable credential in this authenticator
      residentError = e.message;
    }
  }
  try {
    // No user handle: a non-discoverable credential is not attached to one
    // (Chromium's AddRegistration() ignores the field), and leaving it out
    // keeps a corrupt handle from being rejected as "Invalid parameters"
    // instead of installing the credential.
    await add(false);
    if (residentError) console.log('[passkey] restored by allow-list only:', p.rpId, p.name, '|', residentError);
    return 'usable';
  } catch (e) {
    console.log('[passkey] addCredential failed:', p.rpId || p.id,
      '| discoverable:', residentError || 'not attempted', '| allow-list only:', e.message);
    return null;
  }
}

// a fresh authenticator has no credentials: replay the ones we saved
async function restorePasskeys(state) {
  let list;
  try { list = readPasskeysCached(); }
  catch (e) { console.log('[passkey] restore skipped, vault unreadable:', e.message); return false; }
  // newest first, so the credential a site would offer by default is the most
  // recent one for that account
  const ordered = list.slice().sort((a, b) => (b.created || 0) - (a.created || 0));
  const plan = passkeyPlan(ordered);
  let ok = 0;
  let discoverable = 0;
  let allowListOnly = 0;
  for (const p of ordered) {
    const how = await addCredentialTo(state, p, { discoverable: plan.get(p.id) });
    if (!how) continue;
    ok++;
    if (how === 'discoverable') discoverable++; else allowListOnly++;
  }
  if (list.length) {
    console.log('[passkey] restored', ok + '/' + list.length, 'passkey(s) —',
      discoverable, 'discoverable,', allowListOnly, 'by allow-list');
  }
  return true;
}

async function attachAuthenticator(wc) {
  if (authenticators.has(wc.id)) return authenticators.get(wc.id);
  const tAttach = process.uptime() * 1000;
  try {
    wc.debugger.attach('1.3');
  } catch (e) {
    console.log('[passkey] debugger attach:', e.message);
    return null;
  }
  try {
    await wc.debugger.sendCommand('WebAuthn.enable');
    const { authenticatorId } = await wc.debugger.sendCommand('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true
      }
    });
    const state = { authenticatorId, wc };
    authenticators.set(wc.id, state);
    console.log('[passkey] attached', wc.id, authenticatorId);
    trace('passkey:attach-core ' + (process.uptime() * 1000 - tAttach).toFixed(1) + 'ms');
    // Credentials are restored lazily, on the first get() this tab makes:
    // decrypting the vault here is what prompted for KWallet on every load.
    return state;
  } catch (e) {
    console.log('[passkey] virtual authenticator:', e.message);
    try { wc.debugger.detach(); } catch {}
    return null;
  }
}

// DevTools and webContents.debugger share one CDP session, so the provider
// steps aside while the page inspector is open and comes back when it closes.
function detachAuthenticator(wc) {
  const state = authenticators.get(wc.id);
  authenticators.delete(wc.id);
  if (!state) return false;
  try { wc.debugger.detach(); } catch {}
  return true;
}

// the page hook reports each resolved get()/create(); reuse the toast channel
const hostNotify = (text) => {
  for (const b of BrowserWindow.getAllWindows()) {
    if (!b.isDestroyed()) b.webContents.send('dl:update', { kind: 'toast', text });
  }
};

ipcMain.handle('passkey:list', () => readPasskeys().map(publicPasskey));
// rpId -> stored credential ids, for the page hook that makes usernameless
// get() work (Electron's WebAuthn delegate refuses an empty allowCredentials)
const toB64u = (b64) => String(b64 || '')
  .split('+').join('-').split('/').join('_').replace(/=+$/, '');
const passkeyMap = (host, list) => {
  const map = {};
  // never hand the whole vault to a page: only rpIds that can actually answer
  // a get() from this hostname. No host means no map.
  const h = String(host || '').toLowerCase();
  if (!h || !Array.isArray(list)) return map;
  // Only the discoverable credential of each account is offered here. The hook
  // uses this map for exactly one thing: a get() whose allowCredentials is
  // EMPTY (the site's usernameless flow). An assertion from a discoverable
  // credential carries the account's user handle — how the site knows who
  // signed in — while an allow-list-only registration carries none. We cannot
  // steer that choice either: measured on this build, Chromium ranks the
  // candidates by credential id (the smaller id won with the allow list in both
  // orders), not by the order we send, so a non-discoverable entry here would
  // sometimes win and break usernameless sign-in. A site that names a
  // credential explicitly still reaches them: the hook only fills an empty
  // list, and an explicit id is passed through untouched.
  const plan = passkeyPlan(list);
  for (const p of list) {
    if (!plan.get(p.id)) continue;
    if (!hostMatchesRpId(h, p.rpId)) continue;
    (map[p.rpId] = map[p.rpId] || []).push({
      id: toB64u(p.id),
      userHandle: toB64u(p.userHandleB64)
    });
  }
  return map;
};
// inject only what is already decrypted: page loads must not touch the vault
ipcMain.handle('passkey:map', (_e, host) => passkeyMap(host, passkeyCache || []));

// One decrypt per tab, and only when that tab actually asks for a passkey.
const passkeyLoads = new Map();
function loadPasskeysFor(contents) {
  if (!contents || contents.isDestroyed()) return Promise.resolve();
  // The page supplies the console message, so its text is not trusted to pick
  // the map: use the tab's real URL, exactly like the eager injection did.
  const host = passkeyHost(contents.getURL());
  const id = contents.id;
  const resume = () => {
    try { contents.executeJavaScript('window.__dbPkResume && window.__dbPkResume()', false).catch(() => {}); } catch {}
  };
  if (privateSession && contents.session === privateSession) {
    resume();                       // private tabs never restore the shared vault
    return Promise.resolve();
  }
  if (passkeyLoads.has(id)) return passkeyLoads.get(id);
  const p = (async () => {
    try {
      const state = authenticators.get(id);
      if (state && !state.restored) state.restored = (await restorePasskeys(state)) === true;
    } catch (e) {
      console.log('[passkey] lazy load:', e.message);
    }
    if (contents.isDestroyed()) return;
    try {
      await contents.executeJavaScript(
        PASSKEY_HOOK(JSON.stringify(passkeyMap(host, passkeyCache || [])), true), false);
    } catch (e) { console.log('[passkey] lazy inject:', e.message); }
    resume();
  })().finally(() => passkeyLoads.delete(id));
  passkeyLoads.set(id, p);
  return p;
}
ipcMain.handle('passkey:refresh', async () => {
  // harvest every live tab's authenticator, not just the active one: the
  // settings page itself is a webview, so "active tab" is never the login tab
  for (const state of [...authenticators.values()]) await harvestPasskeys(state);
  return readPasskeys().map(publicPasskey);
});
ipcMain.handle('passkey:delete', async (_e, id) => {
  const list = readPasskeys();
  const next = list.filter((p) => p.id !== id);
  // deleting the last passkey is a legitimate way to empty the vault, so this
  // path owns that decision (see the empty-list guard in writeStore)
  if (next.length !== list.length) writePasskeys(next, { allowEmpty: true });
  for (const state of [...authenticators.values()]) {
    try {
      await state.wc.debugger.sendCommand('WebAuthn.removeCredential', {
        authenticatorId: state.authenticatorId, credentialId: id
      });
    } catch (e) { console.log('[passkey] removeCredential:', e.message); }
  }
  return next.map(publicPasskey);
});

// ---------- Proton Pass passkey import ----------
// Proton's export carries passkeys in Proton's own encoding. A login's
// content.passkeys[] entry holds `content`: base64 of a double MessagePack value
//     { c: <MessagePack ProtonPassKey>, v: 1 }
// ProtonPassKey = { key: { kty, kid, alg, kops, biv, par }, cid, rid, uhd, cnt,
// ext, udn, un }, and key.par is the COSE key itself (labels -1 crv, -2 x,
// -3 y, -4 d). CDP's WebAuthn.addCredential wants "the ECDSA P-256 private key
// in PKCS#8 format", so the COSE key is re-encoded here. That is the only key
// type the virtual authenticator can sign with, so Ed25519 and ML-DSA passkeys
// are reported as unusable rather than stored and left to fail at sign-in.
const pkCrypto = require('crypto');

// minimal MessagePack reader: rmp-serde writes named structs as maps, tagged
// enums as {t,c}, and Vec<u8> as an array of integer bytes (not a bin type)
function mpDecode(buf) {
  let p = 0;
  const take = (n) => {
    if (p + n > buf.length) throw new Error('msgpack: truncated');
    const b = buf.subarray(p, p + n); p += n; return b;
  };
  const u8 = () => take(1)[0];
  const u16 = () => take(2).readUInt16BE(0);
  const u32 = () => take(4).readUInt32BE(0);
  const u64 = () => { const hi = u32(), lo = u32(); return hi * 4294967296 + lo; };
  const str = (n) => take(n).toString('utf8');
  const bin = (n) => Buffer.from(take(n));
  const arr = (n) => { const a = new Array(n); for (let i = 0; i < n; i++) a[i] = val(); return a; };
  const map = (n) => {
    const o = {};
    for (let i = 0; i < n; i++) { const k = val(); o[typeof k === 'string' ? k : String(k)] = val(); }
    return o;
  };
  function val() {
    const t = u8();
    if (t <= 0x7f) return t;
    if (t >= 0xe0) return t - 0x100;
    if (t >= 0x80 && t <= 0x8f) return map(t & 0x0f);
    if (t >= 0x90 && t <= 0x9f) return arr(t & 0x0f);
    if (t >= 0xa0 && t <= 0xbf) return str(t & 0x1f);
    switch (t) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return bin(u8());
      case 0xc5: return bin(u16());
      case 0xc6: return bin(u32());
      case 0xca: return take(4).readFloatBE(0);
      case 0xcb: return take(8).readDoubleBE(0);
      case 0xcc: return u8();
      case 0xcd: return u16();
      case 0xce: return u32();
      case 0xcf: return u64();
      case 0xd0: { const v = u8(); return v > 0x7f ? v - 0x100 : v; }
      case 0xd1: { const v = u16(); return v > 0x7fff ? v - 0x10000 : v; }
      case 0xd2: return u32() | 0;
      case 0xd3: return u64();
      case 0xd9: return str(u8());
      case 0xda: return str(u16());
      case 0xdb: return str(u32());
      case 0xdc: return arr(u16());
      case 0xdd: return arr(u32());
      case 0xde: return map(u16());
      case 0xdf: return map(u32());
      default: throw new Error('msgpack: type 0x' + t.toString(16));
    }
  }
  return val();
}

// Vec<u8> arrives as either a MessagePack bin or an array of integers, and the
// COSE params wrap it in a tagged value ({t:'bytes',c:[...]}) — unwrap both.
const mpBytes = (v) => {
  if (!v) return null;
  if (Buffer.isBuffer(v)) return v;
  if (Array.isArray(v)) return Buffer.from(v.map((n) => Number(n) & 0xff));
  if (typeof v === 'string') return v ? Buffer.from(v, 'base64') : null;
  if (typeof v === 'object' && v.t === 'bytes') return mpBytes(v.c);
  return null;
};
const mpInt = (v) => {
  if (typeof v === 'number') return v;
  if (!v || typeof v !== 'object') return null;
  if (v.t === 'int') {
    if (typeof v.c === 'number') return v.c;
    // large integers ride as a 16-byte little-endian i128
    if (v.c && Array.isArray(v.c.inner)) {
      const b = Buffer.from(v.c.inner.map((n) => n & 0xff));
      let big = 0n;
      for (let i = b.length - 1; i >= 0; i--) big = (big << 8n) | BigInt(b[i]);
      if (b.length === 16 && b[15] & 0x80) big -= (1n << 128n);
      return Number(big);
    }
  }
  return null;
};

const DER = (() => {
  const len = (n) => {
    if (n < 0x80) return Buffer.from([n]);
    const a = [];
    for (let v = n; v > 0; v >>>= 8) a.unshift(v & 0xff);
    return Buffer.from([0x80 | a.length, ...a]);
  };
  const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
  return {
    seq: (...xs) => tlv(0x30, Buffer.concat(xs)),
    int: (n) => {
      const a = [];
      let v = n;
      do { a.unshift(v & 0xff); v >>>= 8; } while (v);
      if (a[0] & 0x80) a.unshift(0);
      return tlv(0x02, Buffer.from(a));
    },
    octet: (b) => tlv(0x04, b),
    bitstr: (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b])),
    oid: (b) => tlv(0x06, b),
    ctx: (n, body) => tlv(0xa0 + n, body)
  };
})();
const OID_EC_PUBLIC = Buffer.from('2a8648ce3d0201', 'hex');
const OID_P256 = Buffer.from('2a8648ce3d030107', 'hex');

// COSE key -> { der: PKCS#8, pub: uncompressed point } or { error }
function coseToPkcs8(key) {
  const kty = key && key.kty && typeof key.kty.c === 'string' ? key.kty.c : '';
  const par = new Map();
  for (const pair of (key && key.par) || []) {
    const label = mpInt(pair && pair[0]);
    if (label != null) par.set(label, pair[1]);
  }
  const crv = mpInt(par.get(-1));
  const d = mpBytes(par.get(-4));
  if (kty === 'OKP') return { error: 'Ed25519 passkey — WebAuthn.addCredential takes ECDSA P-256 only' };
  if (kty !== 'EC2' || crv !== 1) return { error: 'unsupported key type ' + (kty || '?') + '/crv' };
  const x = mpBytes(par.get(-2));
  const y = mpBytes(par.get(-3));
  if (!d || !x || !y) return { error: 'incomplete EC2 key (need x, y and d)' };
  if (x.length !== 32 || y.length !== 32 || d.length !== 32) return { error: 'EC2 key is not P-256 sized' };
  const pub = Buffer.concat([Buffer.from([4]), x, y]);
  const ec = DER.seq(
    DER.int(1), DER.octet(d),
    DER.ctx(0, DER.oid(OID_P256)),
    DER.ctx(1, DER.bitstr(pub))
  );
  return {
    der: DER.seq(DER.int(0), DER.seq(DER.oid(OID_EC_PUBLIC), DER.oid(OID_P256)), DER.octet(ec)),
    pub
  };
}

// the key must parse and its derived public key must match the stored one,
// otherwise the entry would land in the store and fail only at sign-in time
function pkcs8MatchesPublic(der, pub) {
  const priv = pkCrypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const spki = pkCrypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
  return spki.length >= pub.length && spki.subarray(spki.length - pub.length).equals(pub);
}

const protonPasskeys = (doc) => {
  const out = [];
  const vaults = doc && typeof doc === 'object' && doc.vaults && typeof doc.vaults === 'object'
    ? Object.values(doc.vaults) : [doc];
  for (const vault of vaults) {
    for (const item of (vault && vault.items) || []) {
      const list = item && item.data && item.data.content && item.data.content.passkeys;
      if (!Array.isArray(list)) continue;
      const name = (item.data.metadata && item.data.metadata.name) || '';
      for (const pk of list) out.push({ pk, name });
    }
  }
  return out;
};

function passkeyFromProton(pk, itemName) {
  const raw = Buffer.from(String((pk && pk.content) || ''), 'base64');
  if (!raw.length) return { error: 'no passkey content' };
  const outer = mpDecode(raw);
  if (!outer || outer.v !== 1) return { error: 'unsupported passkey format v' + (outer && outer.v) };
  const blob = mpDecode(mpBytes(outer.c));
  if (!blob || !blob.key) return { error: 'no key in passkey content' };
  const key = coseToPkcs8(blob.key);
  if (key.error) return { error: key.error };
  if (!pkcs8MatchesPublic(key.der, key.pub)) return { error: 'private key does not match public key' };
  const id = mpBytes(blob.cid) || Buffer.from(String((pk && pk.credentialId) || ''), 'base64');
  const rpId = blob.rid || (pk && pk.rpId) || '';
  const uh = mpBytes(blob.uhd) || Buffer.from(String((pk && pk.userHandle) || ''), 'base64');
  if (!id || !id.length || !rpId) return { error: 'missing credential id or relying party' };
  const created = Number(pk && pk.createTime);
  return {
    // CDP carries credentialId and userHandle as plain base64 over JSON (the
    // page hook turns them into base64url itself), so store them the same way
    entry: {
      id: id.toString('base64'),
      rpId,
      userHandleB64: uh && uh.length ? uh.toString('base64') : '',
      privateKeyPkcs8B64: key.der.toString('base64'),
      name: (pk && pk.userName) || blob.un || itemName || rpId,
      created: Number.isFinite(created) && created > 0 ? created * 1000 : Date.now()
    }
  };
}

// accepts Proton's unencrypted export: the .zip, or the data.json inside it
async function importPasskeys(file) {
  const out = { imported: 0, duplicates: 0, failed: 0, total: 0, error: '', entries: [] };
  let buf;
  try {
    const p = String(file || '').trim().replace(/^~(?=\/)/, os.homedir());
    if (!p) { out.error = 'No file path given'; return out; }
    buf = fs.readFileSync(p);
  } catch (e) {
    out.error = e.message;
    return out;
  }
  let text;
  if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
    try {
      const AdmZip = require('adm-zip');
      const zip = new AdmZip(buf);
      const files = zip.getEntries().filter((e) => !e.isDirectory && /\.json$/i.test(e.entryName));
      const chosen = files.find((e) => /(^|\/)data\.json$/i.test(e.entryName)) || files[0];
      if (!chosen) { out.error = 'no data.json in that archive — use the unencrypted export'; return out; }
      text = chosen.getData().toString('utf8');
    } catch (e) {
      out.error = 'archive: ' + e.message;
      return out;
    }
  } else {
    text = buf.toString('utf8');
    if (text.trimStart().startsWith('-----BEGIN PGP')) {
      out.error = 'that is the PGP-encrypted export — use the unencrypted ZIP';
      return out;
    }
  }
  let doc;
  try { doc = JSON.parse(text); } catch (e) { out.error = 'json: ' + e.message; return out; }
  const found = protonPasskeys(doc);
  out.total = found.length;
  if (!found.length) { out.error = 'no passkeys in that export'; return out; }

  let stored;
  try { stored = readPasskeys(); }
  catch (e) { out.error = 'passkey vault is unreadable: ' + e.message; return out; }
  const seen = new Set(stored.map((p) => p.id));
  const fresh = [];
  for (const { pk, name } of found) {
    let conv;
    try { conv = passkeyFromProton(pk, name); } catch (e) { conv = { error: e.message }; }
    if (conv.error) { out.failed++; console.log('[passkey] import skipped:', conv.error); continue; }
    if (seen.has(conv.entry.id)) { out.duplicates++; continue; }
    seen.add(conv.entry.id);
    fresh.push(conv.entry);
    out.entries.push({ rpId: conv.entry.rpId, name: conv.entry.name });
  }
  if (fresh.length) {
    try { writePasskeys(stored.concat(fresh)); }   // encrypted at rest, same path as a harvest
    catch (e) { out.error = 'could not save passkeys: ' + e.message; return out; }
    for (const state of [...authenticators.values()]) {
      for (const p of fresh) await addCredentialTo(state, p);
    }
  }
  out.imported = fresh.length;
  console.log('[passkey] imported', out.imported, 'duplicate', out.duplicates,
    'unusable', out.failed, 'of', out.total);
  return out;
}
ipcMain.handle('passkey:import', (_e, file) => importPasskeys(file));

// ---------- bookmarks + history ----------

const tStore = process.uptime() * 1000;
let bookmarks = readJson('bookmarks.json', []);   // [{url, title, ts, scrollY}]
let history  = readJson('history.json', []);      // [{url, title, ts}], newest last
trace('io:bookmarks+history-read ' + (process.uptime() * 1000 - tStore).toFixed(1) + 'ms b=' + bookmarks.length + ' h=' + history.length);

ipcMain.handle('bookmark:toggle', (_e, url, title, scrollY) => {
  const i = bookmarks.findIndex((b) => b.url === url);
  if (i >= 0) bookmarks.splice(i, 1);
  else bookmarks.push({
    url, title: title || url, ts: Date.now(),
    scrollY: Math.max(0, Math.round(Number(scrollY) || 0))
  });
  writeJsonSoon('bookmarks.json', bookmarks);
  return i < 0;   // true = now bookmarked
});
// reading position updates: navigation away / tab close
ipcMain.handle('bookmark:scroll', (_e, url, scrollY) => {
  const b = bookmarks.find((x) => x.url === url);
  if (!b) return false;
  const y = Number(scrollY);
  if (Number.isFinite(y) && y >= 0) {
    b.scrollY = Math.round(y);
    writeJsonSoon('bookmarks.json', bookmarks);
  }
  return true;
});
ipcMain.handle('bookmark:get', (_e, url) => bookmarks.find((b) => b.url === url) || null);
ipcMain.handle('bookmark:state', (_e, url) => bookmarks.some((b) => b.url === url));
ipcMain.handle('bookmark:list', () => bookmarks);
ipcMain.handle('bookmark:delete', (_e, url) => {
  bookmarks = bookmarks.filter((b) => b.url !== url);
  writeJsonSoon('bookmarks.json', bookmarks);
  return bookmarks;
});

// OAuth callbacks carry live one-time auth codes/tokens — keep the page but
// drop the sensitive query params so they never land in history/suggestions.
// The rebuild lives in lib/scrub-url.js (URLSearchParams over the parsed
// query) so a removed middle param can never leave a stray '?' behind, and
// the behaviour is covered by tests.
const { scrubUrl } = require('./lib/scrub-url.js');

ipcMain.on('history:add', (_e, url, title) => {
  if (!/^https?:\/\//.test(url)) return;
  url = scrubUrl(url);
  const last = history[history.length - 1];
  if (last && last.url === url) {
    last.ts = Date.now();
    last.visits = Math.min(Number.MAX_SAFE_INTEGER, (Number.isSafeInteger(last.visits) && last.visits > 0 ? last.visits : 1) + 1);
    if (title) last.title = title;
  } else history.push({ url, title: title || url, ts: Date.now() });
  if (history.length > 5000) history = history.slice(-5000);
  writeJsonSoon('history.json', history);
});

// A navigation commits before its title is known, so history:add sees the
// previous page's title. Name the entry when the real title arrives; never add
// a second one for the same visit.
ipcMain.on('history:title', (_e, url, title) => {
  if (!/^https?:\/\//.test(String(url || '')) || !title) return;
  const clean = scrubUrl(String(url));
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].url === clean) {
      if (history[i].title !== String(title)) {
        history[i].title = String(title);
        writeJsonSoon('history.json', history);
      }
      return;
    }
  }
});

// history page: newest last in the file, the page sorts for display
ipcMain.handle('history:list', () => history);
ipcMain.handle('history:delete', (_e, entry) => {
  const url = entry?.url;
  let i = history.findIndex((h) => h.url === url && h.ts === entry?.ts);
  // a revisit can change the entry's ts after the panel read the row; the user
  // still clicked that address, so remove the entry nearest to the row's time
  if (i < 0 && url) {
    const at = Number(entry?.ts);
    let best = -1;
    for (let j = 0; j < history.length; j++) {
      if (history[j].url !== url) continue;
      if (best < 0 || Math.abs(history[j].ts - at) < Math.abs(history[best].ts - at)) best = j;
    }
    i = best;
  }
  if (i >= 0) history.splice(i, 1);
  writeJsonSoon('history.json', history);
  return history;
});
ipcMain.handle('history:clear', () => {
  history = [];
  writeJsonSoon('history.json', history);
  return history;
});

// URL bar suggestions: history and bookmarks filtered and ranked on every
// keystroke by lib/omni.js. An empty query is the recent history list.
ipcMain.handle('omni:suggest', (_e, q) => omniSearch(history, bookmarks, q));

// ---------- userscripts (built-in manager — no Tampermonkey needed) ----------
// A script is { id, name, enabled, matches: [pattern], code }. Patterns are
// @match-style globs ("*://*.example.com/*") or @include-style globs.
const MATCH_CACHE = new Map();
function matchRegExp(pattern) {
  const p = String(pattern || '').trim();
  if (!p) return null;
  if (MATCH_CACHE.has(p)) return MATCH_CACHE.get(p);
  const withScheme = /^[a-z*]+:\/\//i.test(p);
  let out = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p.startsWith('*://', i)) { out += '(?:https?|file|ftp)://'; i += 3; }
      // "*.example.com" right after the scheme also matches the bare domain
      else if (p[i - 1] === '/' && p.startsWith('*.', i)) { out += '(?:[^/]*\\.)?'; i += 1; }
      else out += '.*';
    } else if ('.+?$^{}()|[]\\'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  let re = null;
  // no scheme = @include-style simple glob: match anywhere in the URL
  try { re = withScheme ? new RegExp('^' + out + '$', 'i') : new RegExp(out, 'i'); } catch { re = null; }
  MATCH_CACHE.set(p, re);
  return re;
}

const usScripts = () => readJson('userscripts.json', []);
const urlMatches = (pattern, url) => {
  const p = String(pattern || '').trim();
  // @include may be a regex literal as well as a glob
  if (p.startsWith('/') && p.lastIndexOf('/') > 0) {
    const end = p.lastIndexOf('/');
    const flags = p.slice(end + 1);
    // only a regex when the suffix is a valid flag set; /path/glob stays a glob
    if (/^[dgimsuvy]*$/.test(flags)) {
      try { return new RegExp(p.slice(1, end), flags).test(url); } catch {}
    }
  }
  const re = matchRegExp(p);
  return !!re && re.test(url);
};

ipcMain.handle('us:get', () => usScripts());
ipcMain.handle('us:save', (_e, scripts) => {
  if (!Array.isArray(scripts)) return false;
  try { writeFileAtomicKeepBackup(DATA('userscripts.json'), JSON.stringify(scripts, null, 2)); }
  catch { return false; }
  return true;
});

// ---------- one-click .user.js install ----------
// A .user.js link is a program for the browser, not a page. Fetch it in main
// (the page has no network access to the target), parse the metadata, and let
// the host show a confirmation. Nothing runs until the user clicks Install.
const US_MAX_FETCH = 1024 * 1024;
const US_MAX_CODE = 500000;
const US_FETCH_TIMEOUT = 10000;
function parseUserscript(code) {
  const block = /\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/.exec(code);
  if (!block) return { error: 'the file has no UserScript metadata' };
  let name = '', description = '';
  const matches = [];
  for (const line of block[1].split(/\r?\n/)) {
    const m = /^\s*\/\/\s*@([A-Za-z:-]+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'name') name = val.slice(0, 200);
    else if (key === 'description') description = val.slice(0, 500);
    else if ((key === 'match' || key === 'include') && val.length <= 500 && matches.length < 200) {
      if (!matches.includes(val)) matches.push(val);
    }
  }
  if (!name) return { error: 'the script has no @name' };
  if (!matches.length) return { error: 'the script has no @match or @include' };
  return { name, description, matches };
}
ipcMain.handle('us:fetch', async (_e, rawUrl) => {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch { return { error: 'invalid URL' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'only http(s) URLs are allowed' };
  if (!/\.user\.js$/i.test(u.pathname)) return { error: 'not a .user.js URL' };
  try {
    const r = await session.fromPartition('persist:main').fetch(u.href, {
      redirect: 'follow', signal: AbortSignal.timeout(US_FETCH_TIMEOUT)
    });
    if (!r.ok) { try { await r.body?.cancel(); } catch {} return { error: 'HTTP ' + r.status }; }
    const declared = Number(r.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > US_MAX_FETCH) {
      try { await r.body?.cancel(); } catch {}
      return { error: 'script is larger than 1 MB' };
    }
    let code;
    try { code = (await readCapped(r.body, US_MAX_FETCH)).toString('utf8'); }
    catch { return { error: 'script is larger than 1 MB' }; }
    if (code.length > US_MAX_CODE) return { error: 'script is larger than 500 KB' };
    const meta = parseUserscript(code);
    if (meta.error) return { error: meta.error };
    const id = 'us_' + require('crypto').createHash('sha256').update(code).digest('hex').slice(0, 16);
    if (usScripts().some((s) => s && s.id === id)) return { error: 'this script is already installed' };
    return { url: u.href, id, code, ...meta };
  } catch (e) {
    return { error: 'could not fetch the script (' + (e?.message || 'network error') + ')' };
  }
});

// ---------- profile backup ----------
// A backup carries what is painful to recreate and safe to move: settings,
// bookmarks and userscripts. Passkeys are sealed to this machine's keyring,
// cookies are live credentials, and history/tabs are private, so they stay out.
const BACKUP_APP = 'darkblood';
const BACKUP_MAX_BYTES = 5 * 1024 * 1024;
const BACKUP_SETTINGS_KEYS = ['searchEngine', 'aiSite', 'sleepMinutes', 'accent', 'downloadsUseAbd', 'downloadsPort', 'startup'];
const backupSettingValues = () => Object.fromEntries(
  BACKUP_SETTINGS_KEYS.filter((k) => k in settings).map((k) => [k, settings[k]])
);
const backupPayload = () => {
  const scripts = usScripts();
  return {
    app: BACKUP_APP,
    version: app.getVersion(),
    created: new Date().toISOString(),
    settings: backupSettingValues(),
    bookmarks: bookmarks.filter((b) => b && typeof b.url === 'string')
      .slice(0, 10000).map(({ url, title, ts, scrollY }) => ({ url, title, ts, scrollY })),
    userscripts: (Array.isArray(scripts) ? scripts : []).slice(0, 500)
  };
};
const saveDialog = (owner, opts) => owner ? dialog.showSaveDialog(owner, opts) : dialog.showSaveDialog(opts);
const openDialog = (owner, opts) => owner ? dialog.showOpenDialog(owner, opts) : dialog.showOpenDialog(opts);

ipcMain.handle('backup:export', async () => {
  const name = 'darkblood-backup-' + new Date().toISOString().slice(0, 10) + '.json';
  const r = await saveDialog(BrowserWindow.getFocusedWindow(), {
    title: 'Export backup',
    defaultPath: path.join(app.getPath('downloads'), name),
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return { canceled: true };
  const data = backupPayload();
  writeFileAtomic(r.filePath, JSON.stringify(data, null, 2));
  return {
    canceled: false, file: r.filePath, settings: Object.keys(data.settings).length,
    bookmarks: data.bookmarks.length, userscripts: data.userscripts.length
  };
});

ipcMain.handle('backup:import', async () => {
  const r = await openDialog(BrowserWindow.getFocusedWindow(), {
    title: 'Restore backup',
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePaths?.[0]) return { canceled: true };
  const file = r.filePaths[0];
  if (fs.statSync(file).size > BACKUP_MAX_BYTES) throw new Error('backup is larger than 5 MB');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('backup is not valid JSON'); }
  if (!data || data.app !== BACKUP_APP) throw new Error('not a darkblood backup');

  const next = sanitizeSettingsPatch(data.settings, true);
  if (Object.keys(next).length) {
    settings = { ...settings, ...next };
    saveSettings();
  }

  const isHttp = (u) => typeof u === 'string' && u.length <= 2048 && /^https?:\/\//i.test(u);
  const haveBm = new Set(bookmarks.map((b) => b && b.url));
  let addedBm = 0;
  for (const b of Array.isArray(data.bookmarks) ? data.bookmarks.slice(0, 10000) : []) {
    if (!b || !isHttp(b.url) || haveBm.has(b.url)) continue;
    bookmarks.push({
      url: b.url,
      title: typeof b.title === 'string' ? b.title.slice(0, 300) : b.url,
      ts: Number.isFinite(Number(b.ts)) ? Number(b.ts) : Date.now(),
      scrollY: Number.isFinite(Number(b.scrollY)) ? Math.max(0, Number(b.scrollY)) : 0
    });
    haveBm.add(b.url);
    addedBm++;
  }
  if (addedBm) writeJsonSoon('bookmarks.json', bookmarks);

  const stored = usScripts();
  const scripts = Array.isArray(stored) ? stored : [];
  const haveUs = new Set(scripts.map((s) => s && s.id));
  const validScript = (s) => s && typeof s === 'object' &&
    typeof s.id === 'string' && s.id.length > 0 && s.id.length <= 200 &&
    typeof s.name === 'string' &&
    typeof s.code === 'string' && s.code.length <= 500000 &&
    Array.isArray(s.matches) && s.matches.length <= 200 &&
    s.matches.every((m) => typeof m === 'string' && m.length <= 500) &&
    (s.enabled === undefined || typeof s.enabled === 'boolean');
  let addedUs = 0;
  for (const s of Array.isArray(data.userscripts) ? data.userscripts.slice(0, 200) : []) {
    if (!validScript(s) || haveUs.has(s.id)) continue;
    scripts.push({
      id: s.id, name: s.name.slice(0, 200), code: s.code,
      matches: s.matches.slice(0, 200), enabled: s.enabled !== false
    });
    haveUs.add(s.id);
    addedUs++;
  }
  if (addedUs) writeFileAtomicKeepBackup(DATA('userscripts.json'), JSON.stringify(scripts, null, 2));

  return {
    canceled: false, settings: Object.keys(next).length,
    bookmarks: addedBm, userscripts: addedUs, view: settingsView()
  };
});
ipcMain.handle('us:for-url', (_e, url) => {
  if (!/^https?:\/\//i.test(url || '')) return [];
  const gm = readJson('gmstore.json', {});
  return usScripts()
    .filter((s) => s && s.enabled && Array.isArray(s.matches) &&
      s.matches.some((p) => urlMatches(p, url)))
    .map((s) => ({ id: s.id, name: s.name, code: s.code, values: gm[s.id] || {} }));
});

// GM_* values live per script id; a null value deletes the key
ipcMain.on('us:gm-set', (_e, key, val, scriptId) => {
  const all = readJson('gmstore.json', {});
  const bag = all[scriptId] = all[scriptId] || {};
  if (val === null) delete bag[key]; else bag[key] = val;
  try { writeFileAtomicKeepBackup(DATA('gmstore.json'), JSON.stringify(all)); } catch {}
});

// ---------- GM_xmlhttpRequest --------------------------------------------
// Page-context XHR is bound by CORS, so the shim's requests are carried here:
// guest queue -> host pump (renderer.js) -> ipcMain 'us:gmxhr' -> this session's
// network stack, which is not subject to CORS. The page only ever names a URL;
// every trust decision (@match, @connect, scheme) is made in this process, so a
// forged request from a compromised page cannot reach a host it is not allowed.
const GMXHR_LIVE = new Map();       // host request id -> AbortController
const GMXHR_PRE_ABORT = new Set();  // aborted before the invoke reached us
const GMXHR_MAX_BYTES = 25 * 1024 * 1024;

// @connect / @match / @grant out of the ==UserScript== block
function parseScriptMeta(code) {
  const meta = { connect: [], matches: [], grants: [] };
  const m = /\/\/\s*==UserScript==([\s\S]*?)==\/UserScript==/.exec(String(code || ''));
  if (!m) return meta;
  for (const line of m[1].split('\n')) {
    const mm = /^[\s/*]*@([A-Za-z:_-]+)\s+(.+?)\s*$/.exec(line);
    if (!mm) continue;
    const k = mm[1].toLowerCase();
    const v = mm[2].trim();
    if (k === 'connect') meta.connect.push(v);
    else if (k === 'match' || k === 'include') meta.matches.push(v);
    else if (k === 'grant') meta.grants.push(v);
  }
  return meta;
}

// host part of an @match glob ("*://*.example.com/*" -> "example.com"); an
// @include-style glob carries no host, so it contributes none
function matchPatternHost(p) {
  let s = String(p || '').trim().toLowerCase();
  const i = s.indexOf('://');
  if (i < 0) return '';
  s = s.slice(i + 3);
  let j = s.length;
  for (const c of ['/', '?', '#']) {
    const k = s.indexOf(c);
    if (k >= 0 && k < j) j = k;
  }
  s = s.slice(0, j);
  if (s.startsWith('*.')) s = s.slice(2);
  const ci = s.lastIndexOf(':');
  if (ci > 0) s = s.slice(0, ci);
  return s;
}

// One @connect entry against a URL. Tampermonkey semantics: "*" is everything,
// a bare domain covers its subdomains, "*.example.com" is the same thing, and
// an explicit ":port" narrows it to that port (a bare host allows any port).
function connectEntryAllows(entry, u) {
  let e = String(entry || '').trim().toLowerCase();
  if (!e) return false;
  if (e === '*') return true;
  const si = e.indexOf('://');
  if (si >= 0) e = e.slice(si + 3);
  const slash = e.indexOf('/');
  if (slash >= 0) e = e.slice(0, slash);
  let port = '';
  const ci = e.lastIndexOf(':');
  if (ci > 0 && e.indexOf(']') < ci) { port = e.slice(ci + 1); e = e.slice(0, ci); }
  const at = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (port && port !== at) return false;
  const host = u.hostname.toLowerCase();
  if (e.startsWith('*.')) e = e.slice(2);
  if (!e) return false;
  return host === e || host.endsWith('.' + e);
}

// The rule: with @connect, only those entries (plus "self") are reachable.
// Without @connect, the strict default applies — only the hosts the script's own
// @match patterns point at. A script that wants a third-party API must say so
// with @connect; nothing is silently allowed just because it granted GM_xmlhttpRequest.
function gmPermission(script, url, pageUrl) {
  const meta = parseScriptMeta(script.code);
  if (!meta.matches.length) return { ok: false, reason: 'script has no @match' };
  if (!meta.matches.some((p) => urlMatches(p, pageUrl))) {
    return { ok: false, reason: 'page is not one the script runs on' };
  }
  const pu = new URL(pageUrl);
  if (meta.connect.length) {
    for (const e of meta.connect) {
      if (String(e).trim().toLowerCase() === 'self') {
        if (connectEntryAllows(pu.hostname, url)) return { ok: true };
      } else if (connectEntryAllows(e, url)) return { ok: true };
    }
    return { ok: false, reason: '@connect does not allow ' + url.host };
  }
  const hosts = meta.matches.map(matchPatternHost).filter(Boolean);
  if (hosts.includes('*')) return { ok: true };
  const host = url.hostname.toLowerCase();
  if (hosts.some((h) => host === h || host.endsWith('.' + h))) return { ok: true };
  return { ok: false, reason: 'no @connect for ' + url.host + ' (default allows only its own @match hosts)' };
}

async function gmXhrRun(req) {
  const hostId = String((req && req.hostId) || '');
  if (!hostId) return { error: 'bad request id' };
  if (GMXHR_PRE_ABORT.has(hostId)) { GMXHR_PRE_ABORT.delete(hostId); return { aborted: true, error: 'aborted' }; }
  const ctl = new AbortController();
  GMXHR_LIVE.set(hostId, ctl);
  let timer = null;
  let timedOut = false;
  try {
    const script = usScripts().find((s) => s && s.id === req.sid);
    if (!script || !script.enabled) return { error: 'unknown or disabled userscript' };
    let u;
    try { u = new URL(String(req.url || '')); } catch { return { error: 'invalid URL' }; }
    // whitelist: the shim must never become a file:// / data: / ftp: reader
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { error: 'only http(s) URLs are allowed (' + u.protocol + ')' };
    }
    const pageUrl = String(req.pageUrl || '');
    if (!/^https?:\/\//i.test(pageUrl)) return { error: 'no http(s) page context' };
    const perm = gmPermission(script, u, pageUrl);
    if (!perm.ok) return { error: 'GM_xmlhttpRequest blocked: ' + perm.reason };

    const method = String(req.method || 'GET').toUpperCase();
    const headers = {};
    const raw = req.headers && typeof req.headers === 'object' ? req.headers : {};
    for (const k of Object.keys(raw)) {
      const name = String(k).replace(/[\r\n]/g, '');
      const val = String(raw[k]).replace(/[\r\n]/g, ' ');
      if (name) headers[name] = val;
    }
    if (req.user && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers.Authorization = 'Basic ' +
        Buffer.from(String(req.user) + ':' + String(req.pass || ''), 'utf8').toString('base64');
    }
    const opts = {
      method,
      headers,
      redirect: 'follow',
      // cookies for the target origin come from the session's jar (this is a
      // main-process request, so the page's origin plays no part); anonymous
      // requests opt out of them entirely
      credentials: req.anonymous ? 'omit' : 'include',
      signal: ctl.signal
    };
    if (method !== 'GET' && method !== 'HEAD' && req.data != null) opts.body = String(req.data);
    const to = Math.min(Math.max(Number(req.timeout) || 0, 0), 120000);
    if (to > 0) timer = setTimeout(() => { timedOut = true; ctl.abort(); }, to);

    const r = await session.fromPartition('persist:main').fetch(u.href, opts);
    // Check the declared size before touching the body, then stream with a
    // running cap. arrayBuffer() would allocate a whole multi-GB response in
    // the process that hosts every tab before the length check could run.
    const tooLarge = (n) => ({ error: 'response too large (' + n + ' bytes)' });
    const declared = Number(r.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > GMXHR_MAX_BYTES) {
      try { await r.body?.cancel(); } catch {}
      return tooLarge(declared);
    }
    let buf;
    try {
      buf = await readCapped(r.body, GMXHR_MAX_BYTES);
    } catch (e) {
      if (e && e.name === 'ResponseTooLarge') return tooLarge(e.bytes);
      throw e;
    }
    const outHeaders = {};
    let headersText = '';
    r.headers.forEach((v, k) => {
      outHeaders[String(k).toLowerCase()] = v;
      headersText += k + ': ' + v + '\r\n';
    });
    const rt = String(req.responseType || (req.binary ? 'arraybuffer' : '')).toLowerCase();
    const out = {
      status: r.status,
      statusText: r.statusText || '',
      finalUrl: r.url || u.href,
      headers: outHeaders,
      headersText
    };
    if (rt === 'arraybuffer' || rt === 'blob') out.bodyB64 = buf.toString('base64');
    else out.body = buf.toString('utf8');
    return out;
  } catch (e) {
    if (ctl.signal.aborted) {
      return timedOut ? { timeout: true, error: 'timeout' } : { aborted: true, error: 'aborted' };
    }
    return { error: String((e && e.message) || e) };
  } finally {
    if (timer) clearTimeout(timer);
    GMXHR_LIVE.delete(hostId);
  }
}

ipcMain.handle('us:gmxhr', (_e, req) => gmXhrRun(req || {}));
ipcMain.on('us:gmxhr-abort', (_e, hostId) => {
  const id = String(hostId || '');
  const ctl = GMXHR_LIVE.get(id);
  if (ctl) { try { ctl.abort(); } catch {} return; }
  // abort raced ahead of the invoke: remember it so the request never starts
  GMXHR_PRE_ABORT.add(id);
  if (GMXHR_PRE_ABORT.size > 64) GMXHR_PRE_ABORT.clear();
});

// Notes pictures: a page in the notes webview cannot fetch cross-site images
// (CORS), so it asks the host, which fetches them here with the same session.
// Only http(s) responses that declare an image type and fit the cap come back.
const NOTE_IMG_MAX = 10 * 1024 * 1024;
ipcMain.handle('notes:image', async (_e, url) => {
  let u;
  try { u = new URL(String(url || '')); } catch { return { error: 'invalid URL' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'only http(s) URLs' };
  try {
    const r = await session.fromPartition('persist:main').fetch(u.href, {
      redirect: 'follow', signal: AbortSignal.timeout(20000)
    });
    if (!r.ok) { try { await r.body?.cancel(); } catch {} return { error: 'HTTP ' + r.status }; }
    const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/')) { try { await r.body?.cancel(); } catch {} return { error: 'not an image' }; }
    const declared = Number(r.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > NOTE_IMG_MAX) { try { await r.body?.cancel(); } catch {} return { error: 'image too large' }; }
    const buf = await readCapped(r.body, NOTE_IMG_MAX);
    return { type, b64: buf.toString('base64') };
  } catch (e) {
    if (e && e.name === 'ResponseTooLarge') return { error: 'image too large' };
    return { error: String((e && e.message) || e) };
  }
});

// ---------- extensions (Chrome Web Store compatible) ----------
const EXT_DIR = () => path.join(app.getPath('userData'), 'extensions');
const extensions = new Map();   // id -> Extension

// ---------- Proton Pass (real extension, normal session only) ----------
// The vault stays inside Proton's extension. darkblood only loads the Chrome
// Web Store build and adds the Chrome APIs it needs; no password is kept here.
const PROTON_PASS_DIR = path.join(__dirname, 'extensions', 'proton-pass');
let normalSession = null;   // persist:main; private windows use their own session
let protonPass = { enabled: true, loaded: false, skipped: false, reason: '', version: '', error: '' };
let protonVpnError = '';

async function applyProtonPass(enabled) {
  const on = !!enabled;
  if (!normalSession) { protonPass = { ...protonPass, enabled: on }; return protonPass; }
  const ses = normalSession;
  if (!on) {
    const have = ses.extensions && ses.extensions.getExtension ? ses.extensions.getExtension(PROTON_PASS_ID) : null;
    if (have) {
      try { await ses.extensions.removeExtension(have.id); console.log('[proton-pass] unloaded'); }
      catch (e) { console.log('[proton-pass] unload failed:', e.message); }
    }
    protonPass = { enabled: false, loaded: false, skipped: true, reason: 'off in Settings', version: '', error: '' };
    return protonPass;
  }
  const r = await loadForSession(ses, {
    dir: PROTON_PASS_DIR,
    enabled: true,
    log: (m) => console.log(m)
  });
  protonPass = {
    enabled: true,
    loaded: !!r.ok,
    skipped: !!r.skipped,
    reason: r.reason || '',
    version: r.version || '',
    error: r.error || ''
  };
  if (!r.ok) console.log('[proton-pass] not loaded: ' + (r.error || r.reason));
  return protonPass;
}

async function loadAllExtensions() {
  const tExt = process.uptime() * 1000;
  trace('ext:start');
  const dir = EXT_DIR();
  fs.mkdirSync(dir, { recursive: true });
  const sess = session.fromPartition('persist:main');
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (!fs.statSync(p).isDirectory()) continue;
    try {
      const ext = await sess.extensions.loadExtension(p, { allowFileAccess: false });
      extensions.set(ext.id, ext);
      if (ext.id === PROTON_VPN_ID) protonVpnError = '';
      console.log('[ext] loaded:', ext.name, ext.id);
    } catch (e) {
      if (name === PROTON_VPN_ID) protonVpnError = e.message;
      console.log('[ext] failed to load', name + ':', e.message);
    }
  }
  trace('ext:done ' + (process.uptime() * 1000 - tExt).toFixed(1) + 'ms');
}

function protonVpnStatus() {
  let ext = null;
  let installed = false;
  try { ext = normalSession?.extensions?.getExtension?.(PROTON_VPN_ID) || null; } catch {}
  try { installed = fs.existsSync(path.join(EXT_DIR(), PROTON_VPN_ID, 'manifest.json')); } catch {}
  return {
    installed,
    loaded: !!ext,
    version: ext?.manifest?.version || '',
    error: protonVpnError
  };
}

// install from a Chrome Web Store extension id (or any string containing one)
async function installCwsExtension(idOrUrl) {
  const id = (String(idOrUrl).match(/[a-p]{32}/) || [])[0];
  if (!id) return { ok: false, error: 'No extension id found' };
  const ses = session.fromPartition('persist:main');
  const dest = path.join(EXT_DIR(), id);
  const staging = path.join(EXT_DIR(), id + '.installing');
  const zipFile = path.join(os.tmpdir(), id + '.zip');
  try {
    fs.mkdirSync(EXT_DIR(), { recursive: true });
    const u = 'https://clients2.google.com/service/update2/crx' +
      '?response=redirect&acceptformat=crx2,crx3&prodversion=138.0.7204.251' +
      '&prodchannel=stable&os=linux&arch=x64' +
      '&x=' + encodeURIComponent('id=' + id + '&installsource=ondemand&uc');
    const r = await net.fetch(u, { redirect: 'follow' });
    if (!r.ok) return { ok: false, error: 'Download failed (HTTP ' + r.status + ')' };
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.slice(0, 4).toString() !== 'Cr24') return { ok: false, error: 'Not a CRX file' };
    const headerLen = buf.readUInt32LE(8);
    fs.writeFileSync(zipFile, buf.slice(12 + headerLen));
    // Extract beside the target first: a broken update must not remove the
    // copy that is already installed and working.
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    new (require('adm-zip'))(zipFile).extractAllTo(staging, true);
    const old = ses.extensions.getExtension(id);
    if (old) { try { await ses.extensions.removeExtension(id); } catch {} }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staging, dest);
    const ext = await ses.extensions.loadExtension(dest, { allowFileAccess: false });
    extensions.set(ext.id, ext);
    if (chromeExtensions) {
      try { chromeExtensions.api.browserAction.processExtension(ext); } catch {}
    }
    if (id === PROTON_VPN_ID) protonVpnError = '';
    console.log('[ext] installed:', ext.name, ext.id);
    return { ok: true, id: ext.id, name: ext.name, version: ext.manifest?.version || '' };
  } catch (e) {
    if (id === PROTON_VPN_ID) protonVpnError = e.message;
    console.log('[ext] install failed:', e.message);
    return { ok: false, error: e.message };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(zipFile, { force: true }); } catch {}
  }
}

ipcMain.handle('ext:install', (_e, idOrUrl) => installCwsExtension(idOrUrl));

// ---------- SponsorBlock: skip sponsored segments inside videos ----------
const SB_CATEGORIES = ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'preview'];
ipcMain.handle('sb:segments', async (_e, videoId) => {
  if (!/^[-\w]{11}$/.test(videoId)) return [];
  try {
    const r = await session.fromPartition('persist:main').fetch(
      'https://sponsor.ajay.app/api/skipSegments?videoID=' + videoId +
      '&categories=' + encodeURIComponent(JSON.stringify(SB_CATEGORIES)));
    if (!r.ok) return [];
    return (await r.json())
      .filter((s) => s.actionType === 'skip')
      .map((s) => ({ start: s.segment[0], end: s.segment[1], category: s.category }));
  } catch { return []; }
});

// ---------- downloads (AB Download Manager bridge, built-in fallback) ----------
// AB DM ships a local REST server (REST-API.yml): POST /add with a JSON array of
// { link, headers, downloadPage }. Port 15151 is its default; configurable in app settings.
// read live so a settings change applies without a restart; the env var still
// wins so tests can point at a throwaway port
const abdPort = () => Number(process.env.DB_ABD_PORT) || settings.downloadsPort || 15151;
const dlItems = new Map(); // id -> DownloadItem (for cancel / open)
let dlId = 0;

const sendDlAll = (payload) => {
  for (const b of BrowserWindow.getAllWindows()) b.webContents.send('dl:update', payload);
};

function abdAdd(link, headers, downloadPage) {
  return new Promise((resolve) => {
    const body = JSON.stringify([{ link, ...(headers && Object.keys(headers).length ? { headers } : {}), ...(downloadPage ? { downloadPage } : {}) }]);
    const req = http.request({
      host: '127.0.0.1', port: abdPort(), path: '/add', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      timeout: 1500
    }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end(body);
  });
}

const nameFromUrl = (u) => {
  try {
    const p = new URL(u).pathname.split('/').filter(Boolean).pop();
    return p ? decodeURIComponent(p) : 'download';
  } catch { return 'download'; }
};

// One place for a handoff: send, log a row, toast. The will-download bridge
// and the three context-menu actions all use it, so every handoff is visible
// in the Downloads panel and can be retried.
async function abdHandoff(link, headers, page, name) {
  const ok = await abdAdd(link, headers, page);
  if (!ok) return false;
  const label = name || nameFromUrl(link);
  const id = ++dlId;
  dlLog.unshift({
    id, name: label, url: link, path: '', state: 'abd',
    received: 0, total: 0, ts: Date.now(),
    referrer: /^https?:/i.test(page || '') ? page : ''
  });
  if (dlLog.length > DL_LOG_MAX) dlLog.length = DL_LOG_MAX;
  saveDlLog();
  sendDlAll({ kind: 'toast', text: '\u21E3 Sent to AB Download Manager: ' + label });
  return true;
}

// The downloads bar in the shell is transient; this file is the record the
// Downloads panel shows. Only built-in downloads land here: a transfer handed
// to AB Download Manager never becomes an Electron item, so it cannot be listed.
const DL_LOG_MAX = 50;
let dlLog = readJson('downloads.json', []);
if (!Array.isArray(dlLog)) dlLog = [];
// anything still marked in-flight was cut off by the last quit and cannot resume
dlLog = dlLog
  .filter((d) => d && typeof d === 'object')
  .map((d) => (d.state === 'progress' ? { ...d, state: 'interrupted' } : d));
// ids must keep counting from the saved log: dl:remove matches by id, and a
// reused id would delete both the new entry and the old one after a restart
dlId = dlLog.reduce((max, d) => Math.max(max, Number(d.id) || 0), 0);
const saveDlLog = () => writeJsonSoon('downloads.json', dlLog);

function wireDownloads(sess) {
  sess.on('will-download', async (event, item, wc) => {
    const url = item.getURL();
    if (!/^https?:/.test(url)) return;
    // set the save path SYNCHRONOUSLY first: yielding without one makes
    // Electron pop its native save dialog (which races the AB DM handoff)
    const downloads = app.getPath('downloads');
    let base = item.getFilename(), save = path.join(downloads, base);
    for (let i = 1; fs.existsSync(save); i++) {
      const ext = path.extname(base), stem = base.slice(0, base.length - ext.length);
      save = path.join(downloads, `${stem} (${i})${ext}`);
    }
    item.setSavePath(save);
    if (settings.downloadsUseAbd !== false) {
      item.pause(); // hold while we ask AB DM
      const page = wc && /^https?:/i.test(wc.getURL()) ? wc.getURL() : '';
      const sent = await abdHandoff(url, {}, page, item.getFilename());
      if (sent) {
        const partial = item.getSavePath();
        item.cancel();
        if (partial) { try { fs.unlinkSync(partial); } catch {} }
        return;
      }
    }
    // AB DM disabled / not running / refused — built-in download with progress bar
    item.resume();
    const id = ++dlId;
    dlItems.set(id, item);
    const entry = {
      id, name: item.getFilename(), url, path: item.getSavePath(),
      state: 'progress', received: 0, total: item.getTotalBytes(), ts: Date.now(),
      referrer: wc && /^https?:/i.test(wc.getURL()) ? wc.getURL() : ''
    };
    dlLog.unshift(entry);
    if (dlLog.length > DL_LOG_MAX) dlLog.length = DL_LOG_MAX;
    saveDlLog();
    const send = (state) => {
      entry.state = state;
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes();
      entry.path = item.getSavePath();
      saveDlLog();
      sendDlAll({
        kind: 'dl', id, name: item.getFilename(), state,
        received: item.getReceivedBytes(), total: item.getTotalBytes(), path: item.getSavePath()
      });
    };
    send('progress');
    item.on('updated', (_e, state) => send(state === 'interrupted' ? 'interrupted' : 'progress'));
    item.on('done', (_e, state) => {
      send(state === 'completed' ? 'done' : 'cancelled');
      if (state !== 'completed') dlItems.delete(id);
    });
  });
}

ipcMain.on('dl:open', (_e, p) => p && shell.showItemInFolder(p));
ipcMain.handle('dl:open-file', (_e, p) =>
  p ? shell.openPath(String(p)).then((err) => !err).catch(() => false) : false);
ipcMain.handle('dl:remove', (_e, id) => {
  dlLog = dlLog.filter((d) => d.id !== Number(id));
  saveDlLog();
  return true;
});
ipcMain.handle('dl:retry', async (_e, id) => {
  const d = dlLog.find((x) => x.id === Number(id));
  if (!d || !/^https?:/i.test(String(d.url || ''))) return false;
  if (d.state === 'progress' || d.state === 'done') return false;
  if (d.state === 'abd') {
    const ok = await abdAdd(d.url, {}, d.referrer || '');
    if (ok) { d.ts = Date.now(); saveDlLog(); }
    return ok;
  }
  try {
    const opts = d.referrer ? { headers: { referer: d.referrer } } : undefined;
    await session.fromPartition('persist:main').downloadURL(d.url, opts);
    dlLog = dlLog.filter((x) => x.id !== d.id);
    saveDlLog();
    return true;
  } catch { return false; }
});
ipcMain.on('dl:cancel', (_e, id) => {
  const item = dlItems.get(Number(id));
  if (item) { item.cancel(); dlItems.delete(Number(id)); }
});
// Downloads panel: live progress from the entries above, newest first
ipcMain.handle('dl:list', () => ({
  items: dlLog.map((d) => ({ ...d })),
  abd: settings.downloadsUseAbd !== false,
  port: abdPort()
}));
ipcMain.handle('dl:clear', () => {
  dlLog = dlLog.filter((d) => d.state === 'progress');   // keep what is still running
  saveDlLog();
  return dlLog;
});

// Settings -> Privacy. Bookmarks, notes, passkeys and preferences stay; only
// the chosen data goes. A running transfer stays in the list so its Cancel
// button does not disappear mid-download.
ipcMain.handle('privacy:clear', async (_e, cats) => {
  const wanted = new Set(Array.isArray(cats) ? cats : []);
  const out = {};
  const sess = session.fromPartition('persist:main');
  if (wanted.has('cookies')) {
    // 'indexdb' is deliberately absent: notes.html keeps the notes and their
    // images in IndexedDB on this same dbapp origin. Clearing it would erase
    // notes, and the page promises they stay.
    await sessionCookieOp(async () => {
      await sess.clearStorageData({ storages: [
        'cookies', 'localstorage', 'serviceworkers',
        'cachestorage', 'websql', 'filesystem', 'appcache'
      ] });
      try { await sess.clearAuthCache(); } catch {}
      removeFileCopies(COOKIE_FILE());
    });
    out.cookies = true;
  }
  if (wanted.has('cache')) {
    await sess.clearCache();
    out.cache = true;
  }
  if (wanted.has('history')) {
    purgeSavedJson('history.json');
    history = [];
    out.history = true;
  }
  if (wanted.has('downloads')) {
    const running = dlLog.filter((d) => d.state === 'progress');
    purgeSavedJson('downloads.json', running.length ? running : undefined);
    dlLog = running;
    out.downloads = true;
  }
  return out;
});

let chromeExtensions = null;

// ---------- tab views ----------
// Each tab is a WebContentsView, not a <webview> element: only a normal
// webContents gets extension content scripts in Electron 45. The shell leaves a
// hole (#views) and reports its rect; main keeps the active view in that hole.
const tabStores = new Map();

const storeForSender = (event) => {
  const w = BrowserWindow.fromWebContents(event.sender);
  return w && !w.isDestroyed() ? tabStores.get(w.id) || null : null;
};

// A sibling native view can sit above a tab without changing its layout.
const omniOverlays = new WeakMap();

function getOmniOverlay(win) {
  if (omniOverlays.has(win)) return omniOverlays.get(win);
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'lib', 'omni-overlay-preload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false
    }
  });
  const wc = view.webContents;
  const state = { view, wc, data: null, ready: false };
  omniOverlays.set(win, state);
  view.setBackgroundColor('#00000000');
  view.setVisible(false);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('will-redirect', (event) => event.preventDefault());
  wc.on('did-finish-load', () => {
    state.ready = true;
    if (state.data && !win.isDestroyed()) {
      wc.send('omni-overlay:render', state.data);
      view.setVisible(true);
    }
  });
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape' || win.isDestroyed()) return;
    event.preventDefault();
    win.webContents.focus();
    win.webContents.send('omni-overlay:dismiss');
  });
  win.on('blur', () => { if (state.data) win.webContents.send('omni-overlay:dismiss'); });
  wc.on('blur', () => setImmediate(() => {
    if (state.data && !win.isDestroyed() && !win.webContents.isFocused() && !wc.isFocused()) {
      win.webContents.send('omni-overlay:dismiss');
    }
  }));
  win.on('closed', () => { if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false }); });
  wc.loadFile(path.join(__dirname, 'lib', 'omni-overlay.html')).catch(() => {
    if (!win.isDestroyed()) win.webContents.send('omni-overlay:dismiss');
  });
  return state;
}

ipcMain.on('omni-overlay:update', (event, req) => {
  const win = storeForSender(event)?.win;
  if (!win || win.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) return;
  if (!req) {
    const state = omniOverlays.get(win);
    if (state) { state.data = null; state.view.setVisible(false); }
    return;
  }
  if (!Number.isSafeInteger(req.rev) || !Array.isArray(req.rows) || !req.rows.length) return;
  const state = getOmniOverlay(win);
  const [w, h] = win.getContentSize();
  state.data = {
    rev: req.rev,
    rows: req.rows.slice(0, 8).map((row) => ({
      title: String(row?.title || '').slice(0, 500),
      address: String(row?.address || '').slice(0, 2048),
      icon: row?.icon === '★' ? '★' : row?.icon === '◷' ? '◷' : '',
      notice: row?.notice === true,
      selected: row?.selected === true
    }))
  };
  state.view.setBounds(clampBounds({
    x: req.x, y: req.y, width: Math.min(Number(req.width) || 1, 720),
    height: Math.min(Number(req.height) || 1, 420)
  }, w, h));
  // Adding the same view again raises it above tabs created since last use.
  win.contentView.addChildView(state.view);
  if (state.ready) {
    state.wc.send('omni-overlay:render', state.data);
    state.view.setVisible(true);
  }
});

ipcMain.handle('omni-overlay:focused', (event) => {
  const win = storeForSender(event)?.win;
  const state = win && omniOverlays.get(win);
  return !!(state?.data && !state.wc.isDestroyed() && state.wc.isFocused());
});

ipcMain.on('omni-overlay:pick', (event, req) => {
  const win = BrowserWindow.getAllWindows().find((win) => omniOverlays.get(win)?.wc === event.sender);
  const state = win && omniOverlays.get(win);
  if (!state?.data || event.senderFrame !== event.sender.mainFrame || req?.rev !== state.data.rev ||
      !Number.isInteger(req.index) || !state.data.rows[req.index] || state.data.rows[req.index].notice) return;
  // Only the shell can choose a destination; the native panel sends a row index.
  win.webContents.send('omni-overlay:picked', { rev: req.rev, index: req.index });
});


// Plain page area: a native menu, because shell HTML cannot paint above a view.
function pageMenuTemplate(info, host) {
  const wc = wcFromId(info && info.wcId);
  const items = [
    { label: 'Add page to Notes', click: () => sendCtxAction({ action: 'page-notes' }, host) },
    { label: 'Ask AI about this page', click: () => sendCtxAction({ action: 'page-ai' }, host) },
    { label: 'Screenshot…', click: () => sendCtxAction({ action: 'screenshot' }, host) },
    { type: 'separator' },
    { role: 'copy' },
    { role: 'selectAll' }
  ];
  if (wc) {
    items.push({ type: 'separator' });
    items.push({ label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() });
    items.push({ label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() });
    items.push({ label: 'Reload', click: () => wc.reload() });
    const x = Math.round((info.params && info.params.x) || 0);
    const y = Math.round((info.params && info.params.y) || 0);
    items.push({ type: 'separator' });
    items.push({ label: 'Inspect element', click: () => { detachAuthenticator(wc); setTimeout(() => wc.inspectElement(x, y), 100); } });
  }
  return items;
}

ipcMain.handle('tabview:create', (event, req) => {
  const store = storeForSender(event);
  if (!store) return { ok: false, error: 'no shell window' };
  const view = store.create(req && req.tabId);
  if (!view) return { ok: false, error: 'could not create the page view' };
  const wcId = view.webContents.id;
  // an extension-initiated tab resolves its chrome.tabs.create call here
  const extReq = Number(req && req.extReqId) || 0;
  if (extReq) {
    const pending = pendingCreateTabs.get(extReq);
    if (pending) {
      pendingCreateTabs.delete(extReq);
      clearTimeout(pending.timer);
      pending.resolve([view.webContents, store.win]);
    }
  }
  return { ok: true, wcId };
});

ipcMain.on('tabview:show', (event, tabId) => { storeForSender(event)?.show(tabId); });
ipcMain.on('tabview:hide', (event, tabId) => { storeForSender(event)?.hide(tabId); });
ipcMain.on('tabview:close', (event, tabId) => { storeForSender(event)?.close(tabId); });
ipcMain.on('tabview:sleep', (event, tabId) => { storeForSender(event)?.close(tabId); });
ipcMain.on('tabview:bounds', (event, rect) => {
  if (TRACE_ON && rect) {
    trace('bounds ' + [rect.x, rect.y, rect.width, rect.height].map((n) => Math.round(Number(n) || 0)).join(','));
  }
  storeForSender(event)?.setBounds(rect);
});

ipcMain.handle('tabview:js', (event, req) => {
  const view = storeForSender(event)?.get(req && req.tabId);
  if (!view || view.webContents.isDestroyed()) return Promise.reject(new Error('no page'));
  return view.webContents.executeJavaScript(String((req && req.code) || ''), !!(req && req.userGesture));
});

ipcMain.on('tabview:navigate', (event, req) => {
  const view = storeForSender(event)?.get(req && req.tabId);
  const url = String((req && req.url) || '');
  if (!view || !url) return;
  try { Promise.resolve(view.webContents.loadURL(url)).catch((err) => console.log('[view] load:', err.message)); }
  catch (err) { console.log('[view] load:', err.message); }
});
ipcMain.on('tabview:reload', (event, tabId) => {
  const wc = storeForSender(event)?.get(tabId)?.webContents;
  try { if (wc && !wc.isDestroyed()) wc.reload(); } catch {}
});
ipcMain.on('tabview:stop', (event, tabId) => {
  const wc = storeForSender(event)?.get(tabId)?.webContents;
  try { if (wc && !wc.isDestroyed()) wc.stop(); } catch {}
});
ipcMain.on('tabview:find', (event, req) => {
  const wc = storeForSender(event)?.get(req && req.tabId)?.webContents;
  const text = String((req && req.text) || '');
  if (!wc || wc.isDestroyed() || !text) return;
  try { wc.findInPage(text, (req && req.opts) || {}); } catch {}
});
ipcMain.on('tabview:find-stop', (event, req) => {
  const wc = storeForSender(event)?.get(req && req.tabId)?.webContents;
  try { if (wc && !wc.isDestroyed()) wc.stopFindInPage((req && req.action) || 'clearSelection'); } catch {}
});
// Keep page zoom in main, where the live page, native wheel event and session are known.
const pageZoomToast = new WeakMap();
const privateSiteZooms = new WeakMap();
const zoomSteps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

function zoomSite(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : '';
  } catch { return ''; }
}

function lookupPageZoom(contents, host) {
  const factor = privateSession === contents.session
    ? privateSiteZooms.get(contents.session)?.get(host)
    : (settings.zooms || {})[host];
  return Number.isFinite(factor) ? Math.max(0.25, Math.min(5, factor)) : 1;
}

function changePageZoom(contents, action) {
  if (!contents || contents.isDestroyed() || !pageZoomToast.has(contents)) return;
  const cur = contents.getZoomFactor();
  const factor = action === 'zoom-reset' ? 1
    : action === 'zoom-in' ? zoomSteps.find((z) => z > cur + 0.001) ?? 5
    : action === 'zoom-out' ? zoomSteps.findLast((z) => z < cur - 0.001) ?? 0.25
    : null;
  if (factor == null) return;
  contents.setZoomFactor(factor);
  const host = zoomSite(contents.getURL());
  if (host) {
    if (privateSession === contents.session) {
      let zooms = privateSiteZooms.get(contents.session);
      if (!zooms) privateSiteZooms.set(contents.session, zooms = new Map());
      if (factor === 1) zooms.delete(host); else zooms.set(host, factor);
    } else {
      const zooms = { ...(settings.zooms || {}) };
      if (factor === 1) delete zooms[host]; else zooms[host] = factor;
      settings = { ...settings, zooms };
      saveSettings();
    }
    for (const store of tabStores.values()) {
      for (const view of store.views.values()) {
        const other = view.webContents;
        if (other !== contents && !other.isDestroyed() && other.session === contents.session
            && zoomSite(other.getURL()) === host) other.setZoomFactor(factor);
      }
    }
  }
  pageZoomToast.get(contents)(factor);
}

function wirePageZoom(contents, notify) {
  pageZoomToast.set(contents, notify);
  contents.setZoomMode('isolated'); // apply real page zoom; Darkblood syncs the same site
  contents.on('zoom-changed', (_e, direction) => {
    if (direction === 'in' || direction === 'out') changePageZoom(contents, 'zoom-' + direction);
  });
  const restoreZoom = () => {
    const host = zoomSite(contents.getURL());
    contents.setZoomFactor(host ? lookupPageZoom(contents, host) : 1);
  };
  contents.on('did-navigate', restoreZoom);
  // Chromium can replace the isolated zoom while committing the new page.
  contents.on('did-finish-load', restoreZoom);
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return;
    const action = input.key === '+' || input.key === '=' ? 'zoom-in'
      : input.key === '-' ? 'zoom-out'
      : input.key === '0' && !input.shift ? 'zoom-reset' : null;
    if (!action) return;
    event.preventDefault();
    changePageZoom(contents, action);
  });
}

ipcMain.on('tabview:zoom', (event, req) => {
  changePageZoom(storeForSender(event)?.get(req?.tabId)?.webContents, req?.action);
});
ipcMain.on('tabview:mute', (event, req) => {
  const wc = storeForSender(event)?.get(req && req.tabId)?.webContents;
  try { if (wc && !wc.isDestroyed()) wc.setAudioMuted(!!(req && req.muted)); } catch {}
});
ipcMain.on('tabview:focus', (event, tabId) => {
  const wc = storeForSender(event)?.get(tabId)?.webContents;
  try { if (wc && !wc.isDestroyed()) wc.focus(); } catch {}
});
ipcMain.handle('tabview:still', async (event, tabId) => {
  const wc = storeForSender(event)?.get(tabId)?.webContents;
  if (!wc || wc.isDestroyed()) return { ok: false };
  try {
    const img = await wc.capturePage();
    if (img.isEmpty()) return { ok: false };
    return { ok: true, dataUrl: img.toDataURL() };
  } catch { return { ok: false }; }
});
// chrome.tabs.create waits for the renderer to report the new guest. Each call
// gets an id the renderer echoes back, so a reply settles only its own call. A
// call that gets no reply (no window, tab closed before dom-ready) times out
// instead of leaving the queue out of step with later replies.
const pendingCreateTabs = new Map();
let createTabSeq = 0;
const CREATE_TAB_TIMEOUT_MS = 15000;

const wcFromId = (id) => {
  try { return webContents.fromId(Number(id)); } catch { return null; }
};

// ---------- toolbar Back / Forward ----------
// The <webview> element has no navigationHistory property (measured in 45.5.0:
// only the deprecated canGoBack()/goBack() wrappers exist), so the host page
// cannot read or drive the guest's real NavigationHistory. It asks main, which
// owns that object, and main pushes the truth back on every navigation.
const navGuest = (wcId) => {
  const wc = wcFromId(wcId);
  return wc && !wc.isDestroyed() && !!ownerOf(wc) ? wc : null;
};

function pushNavState(contents) {
  if (!contents || contents.isDestroyed()) return;
  const shell = shellFor(contents);
  const host = shell && !shell.isDestroyed() ? shell.webContents : null;   // the window embedding this page
  if (!host || host.isDestroyed()) return;
  try {
    host.send('nav-state', {
      wcId: contents.id,
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward()
    });
  } catch {}
}

ipcMain.handle('nav:state', (_e, wcId) => {
  const wc = navGuest(wcId);
  if (!wc) return { canGoBack: false, canGoForward: false };
  try {
    return {
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward()
    };
  } catch {
    return { canGoBack: false, canGoForward: false };
  }
});

ipcMain.on('nav:go', (_e, wcId, dir) => {
  const wc = navGuest(wcId);
  if (!wc) return;
  try {
    if (dir === 'back') wc.navigationHistory.goBack();
    else if (dir === 'forward') wc.navigationHistory.goForward();
  } catch (err) { console.log('[main] nav:', err.message); }
  // a call that lands on a history edge navigates nowhere and fires no event,
  // so settle the buttons from the real state either way
  setTimeout(() => pushNavState(wc), 150);
});

// ---------- context menus ----------
// Two sources share one popup path: 'tab' (right-click on the strip) and the
// page menu built from the webview's context-menu params. Menu items never
// touch the DOM from main — tab actions go back to the renderer's tab APIs.
function sendCtxAction(a, host) {
  (host && !host.isDestroyed() ? host : win)?.webContents.send('ctx-action', a);
}

// "Copy image": the guest already holds the decoded bitmap, so the primary path
// is Chromium's own copy-at-point — what Chrome's menu item does. That sidesteps
// the session fetch (shields cancel it in the browser process:
// net::ERR_BLOCKED_BY_CLIENT) and decodes every format the page can draw (webp,
// avif, gif, svg), always at the image's natural size. The fetch path remains a
// fallback for images the guest cannot locate (shadow DOM, cross-frame).

// Runs in the guest: find the <img> the menu's srcURL came from (currentSrc is
// the srcset candidate Chromium picked) and export it as PNG bytes. The page
// already decoded the bitmap, so webp/avif/gif/svg all work, at natural size.
// A no-cors <img> taints the canvas even when the CDN sends CORS headers, so
// on a throw re-fetch it from this page with CORS; images that send no CORS
// headers at all fall through to the copy-at-point fallback.
const guestImagePng = async function (src) {
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return String(u || ''); } };
  const want = abs(src);
  const imgs = [...document.images];
  let el = imgs.find((i) => abs(i.currentSrc) === want || abs(i.src) === want);
  if (!el) el = imgs.find((i) => abs(i.currentSrc).split('#')[0] === want.split('#')[0]);
  if (!el) return null;
  const nw = el.naturalWidth || 0, nh = el.naturalHeight || 0;
  // guard against RAM-eating canvas allocations; the fallbacks still apply
  if (!nw || !nh || nw * nh > 25e6) return null;
  const toPng = (img, w, h) => {
    const cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    const b64 = cv.toDataURL('image/png').split(',')[1];
    return b64 ? { b64, nw: w, nh: h } : null;
  };
  // fast path: the image is same-origin or was fetched CORS-clean by the page
  try { return toPng(el, nw, nh); } catch { /* canvas is tainted */ }
  // the <img> loaded no-cors, which taints the canvas even when the server
  // sends CORS headers. Re-fetch CORS-clean from the page, then draw that.
  try {
    const res = await fetch(el.currentSrc || el.src, { mode: 'cors' });
    if (!res.ok) return null;
    const bmp = await createImageBitmap(await res.blob());
    if (!bmp.width || !bmp.height || bmp.width * bmp.height > 25e6) return null;
    return toPng(bmp, bmp.width, bmp.height);
  } catch { return null; }
};

// copy-at-point needs a point still over the image (not a hover overlay)
const guestImageAt = function (src) {
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return String(u || ''); } };
  const want = abs(src);
  const imgs = [...document.images];
  let el = imgs.find((i) => abs(i.currentSrc) === want || abs(i.src) === want);
  if (!el) el = imgs.find((i) => abs(i.currentSrc).split('#')[0] === want.split('#')[0]);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const nw = el.naturalWidth || 0, nh = el.naturalHeight || 0;
  const pts = [];
  for (const fx of [0.5, 0.3, 0.7, 0.15, 0.85])
    for (const fy of [0.5, 0.3, 0.7, 0.15, 0.85])
      pts.push([Math.round(r.left + r.width * fx), Math.round(r.top + r.height * fy)]);
  for (const [x, y] of pts) {
    const hit = document.elementFromPoint(x, y);
    if (hit === el || (hit && el.contains(hit))) return { x, y, nw, nh };
  }
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), nw, nh, covered: true };
};

// what the clipboard really holds — a format the platform advertises but with
// no decodable bitmap counts as nothing (a write can otherwise no-op silently)
async function clipboardBitmap() {
  try {
    const items = await clipboard.read();
    const it = items.find((i) => i.types.includes('image/png'));
    if (!it) return null;
    const buf = Buffer.from(await (await it.getType('image/png')).arrayBuffer());
    if (!buf.length) return null;
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return null;
    return { bytes: buf.length, ...img.getSize() };
  } catch { return null; }
}

async function copyImage(src, pageURL, wc) {
  try {
    if (wc && !wc.isDestroyed()) {
      // 1) export the bitmap the guest already decoded
      const png = await wc.executeJavaScript(
        '(' + guestImagePng.toString() + ')(' + JSON.stringify(src) + ')', true
      ).catch(() => null);
      if (png && png.b64) {
        const bytes = Buffer.from(png.b64, 'base64');
        if (bytes.length > 8) {
          const Item = ClipboardItem;
          await clipboard.write([new Item({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
          const cur = await clipboardBitmap();
          if (cur && cur.width === png.nw && cur.height === png.nh) {
            hostNotify('Image copied');
            return;
          }
        }
      }

      // 2) Chromium's copy-at-point, for canvases the page tainted
      const pt = await wc.executeJavaScript(
        '(' + guestImageAt.toString() + ')(' + JSON.stringify(src) + ')', true
      ).catch(() => null);
      if (pt && Number.isFinite(pt.x)) {
        const before = await clipboardBitmap();
        try { wc.copyImageAt(Math.round(pt.x), Math.round(pt.y)); } catch {}
        // the write is posted asynchronously; poll until the new bitmap lands
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 120));
          const cur = await clipboardBitmap();
          if (!cur) continue;
          const exact = pt.nw > 0 && pt.nh > 0 && cur.width === pt.nw && cur.height === pt.nh;
          const changed = !before || cur.bytes !== before.bytes ||
            cur.width !== before.width || cur.height !== before.height;
          if (exact || (!pt.nw && changed)) { hostNotify('Image copied'); return; }
        }
      }
    }

    const res = await session.fromPartition('persist:main').fetch(src, {
      headers: pageURL ? { referer: pageURL } : {}
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) throw new Error('unsupported image format');
    // always write PNG: nativeImage only decodes PNG/JPEG, and the platform
    // clipboard only stores bitmap images as PNG anyway
    const Item = ClipboardItem;
    await clipboard.write([new Item({ 'image/png': new Blob([img.toPNG()], { type: 'image/png' }) })]);
    if (!(await clipboardBitmap())) throw new Error('clipboard rejected the image');
    hostNotify('Image copied');
  } catch (err) {
    console.log('[ctx] copy image:', err && err.message);
    hostNotify('Could not copy image');
  }
}

function tabMenuTemplate(info = {}, host) {
  const id = info.id;
  const send = (action, extra) => sendCtxAction({ action, id, ...extra }, host);
  const items = [
    { label: 'New tab', click: () => send('new-tab') },
    { label: 'Duplicate tab', click: () => send('duplicate') },
    { label: 'Reload', click: () => send('reload') },
    { type: 'separator' },
    { label: info.muted ? 'Unmute tab' : 'Mute tab', click: () => send('mute') },
    { label: 'Copy page address', enabled: !!info.url, click: () => copyText(info.url) },
    { label: 'Bookmark this tab', enabled: !!info.url, click: () => send('bookmark') },
    { type: 'separator' },
    { label: info.pinned ? 'Unpin tab' : 'Pin tab', click: () => send('pin') },
    { type: 'separator' },
    { label: 'Close tab', accelerator: 'CmdOrCtrl+W', click: () => send('close') }
  ];
  if (info.otherCount > 0) items.push({ label: 'Close other tabs', click: () => send('close-others') });
  if (info.rightCount > 0) items.push({ label: 'Close tabs to the right', click: () => send('close-right') });
  if (info.canReopen) {
    items.push({ type: 'separator' });
    items.push({ label: 'Reopen closed tab', accelerator: 'CmdOrCtrl+Shift+T', click: () => send('reopen') });
  }
  return items;
}

// params come from the webview 'context-menu' event; everything is optional so
// the same builder works for links, images, media, selections and editables
function contextMenuTemplate(info, host) {
  const p = info?.params || {};
  const wc = wcFromId(info?.wcId);
  const x = Math.round(p.x || 0), y = Math.round(p.y || 0);
  const link = p.linkURL || '';
  const src = p.srcURL || '';
  const sel = (p.selectionText || '').trim();
  const linkText = (info?.linkText || '').trim();
  const isLink = /^https?:/i.test(link);
  const httpSrc = /^https?:/i.test(src);
  const videoSrc = String(info?.videoSrc || '').trim();
  // the address mpv can really fetch: the menu's srcURL, else what the page reports
  const mpvSrc = usableVideoAddress(src, videoSrc);
  // a blob: address only lives inside the page, so it is never offered to copy
  const copySrc = copyableVideoAddress(src, videoSrc);
  const mediaType = p.mediaType === 'video' || p.mediaType === 'audio' ? p.mediaType : '';
  const isMedia = !!mediaType;
  const isImage = httpSrc && !isMedia;
  const open = (url, background) => sendCtxAction({ action: 'new-tab-url', url, background: !!background }, host);
  const items = [];
  const sep = () => {
    if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' });
  };

  if (isMedia) {
    // a blob: media address cannot leave the page, so the link rows stay away
    if (httpSrc) {
      items.push(
        { label: 'Copy media address', click: () => copyText(src) },
        { label: 'Open media in new tab', click: () => open(src) },
        { label: 'Save media with AB Download Manager', click: () => abdHandoff(src, {}, p.pageURL || '') }
      );
    }
    if (mediaType === 'video') {
      // A page player often holds a blob: address that only works inside the
      // page. Say so instead of handing mpv a dead link; when the page exposes
      // a real address, offer to copy it.
      if (mpvSrc) {
        items.push({ label: 'Open video in mpv', click: () => mpvOpenUrl(mpvSrc) });
      } else if (copySrc) {
        items.push({ label: 'Copy video address', click: () => copyText(copySrc) });
        items.push({ label: 'This video has no direct address for mpv', enabled: false });
      } else {
        items.push({ label: 'This video has no direct file address', enabled: false });
      }
    }
    sep();
  } else if (isImage) {
    items.push(
      { label: 'Open image in new tab', click: () => open(src) },
      { label: 'Copy image', click: () => copyImage(src, p.pageURL || '', wc) },
      { label: 'Save image as…', click: () => session.fromPartition('persist:main').downloadURL(src) },
      { label: 'Search this image on Google', click: () => open('https://www.google.com/searchbyimage?image_url=' + encodeURIComponent(src)) },
      { label: 'Download image with AB Download Manager', click: () => abdHandoff(src, {}, p.pageURL || '') }
    );
    sep();
  }

  if (isLink) {
    items.push(
      { label: 'Open link in new tab', click: () => open(link) },
      { label: 'Open link in background tab', click: () => open(link, true) },
      { label: 'Copy link address', click: () => copyText(link) }
    );
    if (linkText) items.push({ label: 'Copy link text', click: () => copyText(linkText) });
    if (isVideoFileUrl(link)) {
      items.push({ label: /(^|\.)m3u8$/i.test(link.split('?')[0]) ? 'Open live stream in mpv' : 'Open link in mpv', click: () => mpvOpenUrl(link) });
    }
    items.push({ label: 'Save link with AB Download Manager', click: () => abdHandoff(link, {}, p.pageURL || '') });
    sep();
  }

  if (sel) {
    const q = sel.length > 32 ? sel.slice(0, 32) + '…' : sel;
    items.push(
      { label: 'Search Google for “' + q + '”', click: () => open('https://www.google.com/search?q=' + encodeURIComponent(sel)) },
      { label: 'Copy', click: () => copyText(sel) }
    );
    sep();
  }
  if (p.isEditable && wc) {
    items.push(
      { label: 'Paste', click: () => wc.paste() },
      { label: 'Select all', click: () => wc.selectAll() }
    );
    sep();
  }

  // generic page items at the bottom of every menu
  if (wc) {
    items.push(
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: 'Reload', click: () => wc.reload() },
      // a right-click on a CSS background image (or any non-image target) has
      // no image src to copy, but still needs a meaningful copy action
      { label: 'Copy page address', enabled: !!(p.pageURL || wc.getURL()), click: () => copyText(p.pageURL || wc.getURL()) }
    );
    items.push({ label: 'Screenshot…', click: () => sendCtxAction({ action: 'screenshot' }, host) });
  }
  sep();
  items.push({
    label: 'Inspect element',
    // free the CDP session first — DevTools can't attach while the passkey
    // provider holds the webContents debugger (it re-attaches on close)
    click: () => { if (!wc) return; detachAuthenticator(wc); setTimeout(() => wc.inspectElement(x, y), 100); }
  });
  return items;
}

// ---------- mpv: open the page video in the user's player ----------
// The address a page exposes is often a blob: that dies with the page. Take it
// only when it is a real http(s) file, else say there is nothing to open.
const MPV_SOURCE_JS = `(() => {
  const vs = [...document.querySelectorAll('video')];
  const v = vs.find((x) => !x.paused && !x.ended && (x.currentSrc || x.src)) ||
            vs.find((x) => x.currentSrc || x.src);
  return v ? String(v.currentSrc || v.src || '') : '';
})()`;

async function mpvOpenUrl(url) {
  if (!isMpvUrl(url)) {
    hostNotify('This address cannot open in mpv');
    return { ok: false, error: 'this address cannot open in mpv' };
  }
  const r = await openInMpv({ command: settings.mpvPath, extraArgs: settings.mpvArgs, url, spawn });
  if (!r.ok) hostNotify(r.error);
  return r;
}

ipcMain.handle('mpv:open-url', (_e, url) => mpvOpenUrl(url));
ipcMain.handle('mpv:open', async (_e, wcId) => {
  if (!settings.mpvShortcut) {
    hostNotify('The mpv shortcut is off — turn it on in Settings');
    return { ok: false, error: 'shortcut off' };
  }
  const wc = wcFromId(wcId);
  if (!wc) return { ok: false, error: 'no page' };
  let src = '';
  try { src = await wc.executeJavaScript(MPV_SOURCE_JS, true); } catch {}
  if (!isMpvUrl(src)) {
    hostNotify('No direct video address on this page — right-click the video to copy its address');
    return { ok: false, error: 'no direct video address' };
  }
  return mpvOpenUrl(src);
});

// ---------- screenshots ----------
// The visible page comes straight from capturePage. A full page needs the CDP
// session that already exists for every guest (the passkey authenticator holds
// it), because capturePage only sees the viewport. If that path is unavailable
// (DevTools open, capture failed) the shot falls back to the visible part and
// says so, never to an error alone.
const shotDir = () => settings.screenshotDir || path.join(app.getPath('pictures'), 'darkblood');

// One CDP shot through the session the passkey authenticator already holds.
// It also works when the window is hidden: capturePage then returns an empty
// image, while Chromium still paints a frame on request.
async function cdpShot(wc, clip) {
  try {
    if (!wc.debugger.isAttached()) return null;
    try { await wc.debugger.sendCommand('Page.enable'); } catch {}
    const params = { format: 'png' };
    if (clip) { params.clip = { ...clip, scale: 1 }; params.captureBeyondViewport = true; }
    const { data } = await wc.debugger.sendCommand('Page.captureScreenshot', params);
    const img = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
    return img.isEmpty() ? null : img;
  } catch (e) {
    console.log('[shot] cdp:', e.message);
    return null;
  }
}

async function captureFullPage(wc) {
  const size = await wc.executeJavaScript(
    '(() => ({ w: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0),' +
    ' h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0) }))()', true
  ).catch(() => null);
  if (size && Number(size.h) > 0) {
    const img = await cdpShot(wc, {
      x: 0, y: 0,
      width: Math.min(Math.max(1, Math.round(size.w || 1)), 8000),
      height: Math.min(Math.round(size.h), 20000)
    });
    if (img) return { image: img };
  }
  const vis = await wc.capturePage();
  if (vis.isEmpty()) throw new Error('the page had nothing to capture');
  return { image: vis, partial: true };
}

async function captureShot(wc, mode, rect) {
  if (mode === 'full') return captureFullPage(wc);
  if (mode === 'region') {
    const r = rect && {
      x: Math.max(0, Math.round(Number(rect.x) || 0)),
      y: Math.max(0, Math.round(Number(rect.y) || 0)),
      width: Math.round(Number(rect.width) || 0),
      height: Math.round(Number(rect.height) || 0)
    };
    if (!r || r.width < 2 || r.height < 2) throw new Error('pick a larger region');
    const img = await wc.capturePage(r);
    if (!img.isEmpty()) return { image: img };
    const off = await wc.executeJavaScript('({ x: window.scrollX, y: window.scrollY })', true).catch(() => null);
    const cdp = await cdpShot(wc, {
      x: (Number(off && off.x) || 0) + r.x,
      y: (Number(off && off.y) || 0) + r.y,
      width: r.width, height: r.height
    });
    if (cdp) return { image: cdp };
    throw new Error('the region had nothing to capture');
  }
  const img = await wc.capturePage();
  if (!img.isEmpty()) return { image: img };
  const cdp = await cdpShot(wc, null);
  if (cdp) return { image: cdp };
  throw new Error('the page had nothing to capture');
}

ipcMain.handle('shot:capture', async (_e, req) => {
  const wc = wcFromId(Number(req && req.wcId));
  if (!wc) return { ok: false, error: 'no page to capture' };
  const mode = req && (req.mode === 'full' || req.mode === 'region') ? req.mode : 'visible';
  try {
    const { image, partial } = await captureShot(wc, mode, req && req.rect);
    const r = saveShot({ image, dir: shotDir(), date: new Date(), fs, clipboard, path });
    return { ok: true, file: r.file, name: r.name, bytes: r.bytes, partial: !!partial };
  } catch (e) {
    console.log('[shot]', e.message);
    return { ok: false, error: e.message };
  }
});
// only a shot inside the screenshot folder can be revealed from a page
ipcMain.handle('shot:show', (_e, file) => {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const rel = path.relative(shotDir(), file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  shell.showItemInFolder(file);
  return true;
});

ipcMain.on('ctx:show', (e, info) => {
  const host = BrowserWindow.fromWebContents(e.sender);
  // actions must come back to the window that opened the menu, not always the primary
  const items = info?.source === 'tab' ? tabMenuTemplate(info, host) : contextMenuTemplate(info, host);
  if (!items.length) return;
  Menu.buildFromTemplate(items).popup({ window: host });
});

// Chrome/Brave keep the display awake while the visible tab plays video.
// Electron only has a process-wide blocker, so each guest is tracked on its own
// and a blocker is held only for the tab on screen that plays video (see
// lib/media-sleep.js). Audio-only playback leaves the screen free to sleep.
const mediaSleep = createMediaSleepTracker(powerSaveBlocker, {
  log: (m) => console.log('[powersave] ' + m)
});
// the guest the user is looking at, reported by the shell renderer
ipcMain.on('media:active', (_e, wcId) => {
  const id = Number(wcId) || 0;
  if (id && !wcFromId(id)) return;
  mediaSleep.setActive(id);
});
// only while a shell window is on screen; a hidden or minimized window releases
const visibleShells = new Set();
function syncShellVisible() {
  mediaSleep.setWindowVisible(visibleShells.size > 0);
}

// every tab gets the built-in passkey provider; popups get this same wiring
// when they are adopted. The debugger (and with it the authenticator) dies with
// the webContents, so nothing needs unwinding here.
function wireGuest(contents, opts = {}) {
  const ownerWin = opts.owner || ownerOf(contents);
  if (ownerWin) setOwner(contents, ownerWin);
  const hostOf = () => (ownerWin && !ownerWin.isDestroyed() ? ownerWin.webContents : null);
  // Node warns when one emitter carries more than 10 listeners for the same
  // event. A guest legitimately gets a fixed, bounded set here (one
  // did-stop-loading, two did-navigate, ...) on top of the ones the <webview>
  // tag proxies for the renderer's DOM listeners and the extension bridge's
  // per-tab set — measured in this build: 3 did-stop-loading listeners, 4 at
  // most for any single event. Nothing removes them before the guest is
  // destroyed, so the default threshold can only produce a misleading leak
  // warning while several tabs restore. 30 leaves room for the set to grow a
  // little without ever hiding a real leak.
  contents.setMaxListeners(30);
  attachAuthenticator(contents);
  contents.once('destroyed', () => {
    authenticators.delete(contents.id);
  });
  // display sleep: per-tab playback tracking (media events, navigation, crash
  // and close all release the blocker)
  mediaSleep.attach(contents);
  // Proton Pass needs a few missing Chrome APIs in its own pages (popup,
  // settings); normal web pages are left alone
  installPolyfill(contents, PROTON_PASS_ID);
  // a click in a page moves focus out of the shell; the floating panel uses
  // this as "clicked outside" (page clicks never reach the shell's DOM)
  contents.on('focus', () => {
    const host = hostOf();
    if (host && !host.isDestroyed() && !ownerWin?._dbChromeFullscreen?.()) host.send('guest-focus', contents.id);
  });
  // Shell HTML cannot paint above a native view, so the page menu is native.
  contents.on('context-menu', (_event, params) => {
    const host = shellFor(contents);
    if (!host || host.isDestroyed()) return;
    const p = params || {};
    (async () => {
      let linkText = '';
      if (p.linkURL) {
        try {
          linkText = await Promise.race([
            contents.executeJavaScript(
              '(() => { const el = document.elementFromPoint(' + Math.round(p.x || 0) + ', ' + Math.round(p.y || 0) + ');' +
              ' const a = el && el.closest && el.closest("a");' +
              ' return (a && (a.innerText || a.textContent || "").trim()) || ""; })()', true),
            new Promise((r) => setTimeout(() => r(''), 600))
          ]) || '';
        } catch {}
      }
      let videoSrc = '';
      if (p.mediaType === 'video') {
        try {
          videoSrc = await Promise.race([
            contents.executeJavaScript(
              '(() => { const v = [...document.querySelectorAll("video")].find((x) => (x.currentSrc || x.src));' +
              ' return v ? String(v.currentSrc || v.src) : ""; })()', true),
            new Promise((r) => setTimeout(() => r(''), 600))
          ]) || '';
        } catch {}
      }
      const info = {
        wcId: contents.id, linkText, videoSrc,
        params: {
          x: p.x, y: p.y, linkURL: p.linkURL, srcURL: p.srcURL,
          selectionText: p.selectionText, isEditable: p.isEditable,
          pageURL: p.pageURL, mediaType: p.mediaType
        }
      };
      const items = (!p.linkURL && !p.srcURL && !p.isEditable)
        ? pageMenuTemplate(info, host)
        : contextMenuTemplate(info, host);
      if (items.length) Menu.buildFromTemplate(items).popup({ window: host });
    })();
  });
  contents.on('devtools-opened', () => detachAuthenticator(contents));
  contents.on('devtools-closed', () => attachAuthenticator(contents));
  // no allowpopups route existed before: every open request now reaches main,
  // which either allows a real popup or turns it into a tab
  contents.setWindowOpenHandler((details) => routeWindowOpen(contents, details));
  contents.on('did-create-window', (child) => adoptPopup(child, contents));
  // every commit and in-page move — including one our own goBack() caused —
  // refreshes the embedding window's Back/Forward buttons
  contents.on('did-navigate', () => pushNavState(contents));
  contents.on('did-navigate-in-page', () => pushNavState(contents));
  // popup contents are not webviews, so the renderer never injects into them
  if (opts.injectIdentity) contents.on('dom-ready', () => injectIdentity(contents));
  // the passkey hook announces every resolved get()/create() on the page
  contents.on('console-message', (e) => {
    const msg = e && e.message ? String(e.message) : '';
    // Page console output is attacker-controlled, so it is never shown as
    // browser chrome. The passkey hook's note is only a harvest hint: a forged
    // one can at most make us read this tab's own authenticator.
    // First get() on a page: decrypt the vault and give the hook its map.
    if (msg.indexOf('__db-pk-load') === 0) {
      loadPasskeysFor(contents);
      return;
    }
    if (msg.indexOf('__db-passkey-used') !== 0) return;
    const rest = msg.slice('__db-passkey-used'.length).trim();
    const kind = rest.split(' ')[0];
    // the new credential is in this tab's authenticator right now, and pages
    // that finish in place (Google's "You're all set") never navigate, so the
    // did-navigate harvest below would never reach it
    if (kind === 'create') {
      setTimeout(() => {
        const state = authenticators.get(contents.id);
        if (state) harvestPasskeys(state);
      }, 1500);
    }
  });
  // A page that finished a create() lands here: collect the new passkey. The
  // page hook reports most creates, but a page whose script runs before
  // dom-ready (an inline script, for example) creates the credential before
  // the hook is installed - harvesting on navigation catches those too, on
  // any site, not only on the login pages.
  contents.on('did-navigate', () => {
    setTimeout(() => {
      const state = authenticators.get(contents.id);
      if (state) harvestPasskeys(state);
    }, 1500);
  });
  contents.on('did-stop-loading', () => {
    setTimeout(() => {
      const state = authenticators.get(contents.id);
      if (state) harvestPasskeys(state);
    }, 800);
  });
  contents.on('before-input-event', (event, input) => {
    // Escape inside a page must still close the shell's floating panels. The
    // page keeps the key (no preventDefault): it may have its own dialog.
    if (input.type === 'keyDown' && input.key === 'Escape') {
      const host = hostOf();
      if (host && !host.isDestroyed() && !ownerWin?._dbChromeFullscreen?.()) host.send('shortcut', 'escape');
    }
    // F11 in a guest never reaches the shell's keydown handler, so toggle the
    // embedding window from the guest's own input stream
    if (input.type === 'keyDown' && input.key === 'F11') {
      event.preventDefault();
      const w = ownerWin && !ownerWin.isDestroyed() ? ownerWin : shellFor(contents);
      if (!input.isAutoRepeat && w && !w.isDestroyed()) {
        if (w._dbSetWindowFullscreen) w._dbSetWindowFullscreen();
        else w.setFullScreen(!w.isFullScreen());
      }
      return;
    }
    // Shell shortcuts pressed while a guest <webview> has focus never reach
    // the shell's keydown handler, so forward them to the embedding window.
    if (input.type === 'keyDown') {
      const host = hostOf();
      if (host && !host.isDestroyed()) {
        const k = input.key.toLowerCase();
        let act = '';
        if (input.control && !input.alt && !input.meta) {
          if (!input.shift && (k === 't' || k === 'w' || k === 'l' || k === 'r' || k === 'd' || k === 'f')) act = k;
          else if (input.shift && k === 'a') act = 'shift+a';
          else if (input.shift && k === 'b') act = 'shift+b';
          else if (input.shift && k === 'n') act = 'shift+n';
          else if (input.shift && k === 'm') act = 'shift+m';
          else if (input.shift && k === 's') act = 'shift+s';
        } else if (input.alt && !input.control && !input.shift && !input.meta) {
          if (input.key === 'ArrowLeft') act = 'back';
          else if (input.key === 'ArrowRight') act = 'forward';
        }
        if (act) {
          event.preventDefault();
          // Focusing the host lets Ctrl+L / Ctrl+F actually receive typing
          if (act === 'l' || act === 'f') host.focus();
          host.send('shortcut', act);
          return;
        }
      }
    }
  });
}

// Views are wired when the tab store creates them; popups when adopted.

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return;   // losing second launch: quit pending
  // present as Chrome — sites (notably YouTube) serve broken/experimental
  // layouts to unknown Electron user-agents — but keep the app product token.
  // A byte-identical stock Chrome UA is itself what Google's sign-in refuses:
  // it then expects Chrome's private signals (X-Client-Data, X-Browser-*
  // validation, DICE) and rejects the imitation. Measured in this app against
  // accounts.google.com: stock-shaped UA -> /v3/signin/rejected (rrk=46),
  // same UA plus this product token -> normal account lookup. The Chrome
  // version token stays, so Chrome-targeted layouts are unaffected.
  app.userAgentFallback = app.userAgentFallback
    .replace(/Electron\/[\d.]+\s*/, '');
  console.log('[ua]', app.userAgentFallback);

  trace('ready:begin');
  // the session must exist (and its webRequest listeners must be registered)
  // before any tab can navigate; creating it costs a few ms and is not optional
  const mainSession = session.fromPartition('persist:main');
  normalSession = mainSession;   // the only session Proton Pass may load into
  initPermissions(session.defaultSession);
  initPermissions(mainSession);
  initShields(mainSession);

  // The proxy bridge, its IPC handlers and our preload scripts must exist
  // before the first extension page or service worker starts. The preloads
  // run in this order: native chrome repair, early proxy API (before
  // electron-chrome-extensions freezes chrome), then loadAllExtensions().
  setupProxyBridge(mainSession);
  setupPermissionsBridge(mainSession);
  for (const [id, type] of [
    ['darkblood-chrome-fix', 'frame'],
    ['darkblood-chrome-fix-sw', 'service-worker']
  ]) {
    try {
      mainSession.registerPreloadScript({
        id, type, filePath: path.join(__dirname, 'lib', 'chrome-fix.preload.js')
      });
    } catch (err) { console.log('[ext] chrome fix preload:', err.message); }
  }
  for (const [id, type] of [
    ['darkblood-proxy-api', 'frame'],
    ['darkblood-proxy-api-sw', 'service-worker']
  ]) {
    try {
      mainSession.registerPreloadScript({
        id, type, filePath: path.join(__dirname, 'lib', 'proxy-api.preload.js')
      });
    } catch (err) { console.log('[proxy] preload:', err.message); }
  }

  loadAllExtensions();
  await applyProtonPass(settings.protonPass);
  trace('extensions:proton-pass');
  wireDownloads(session.defaultSession);
  wireDownloads(mainSession);

  // Google sign-in ("this browser or app may not be secure"): Chromium sends
  // its compiled-in Sec-CH-UA brands — never "Google Chrome" — so Google
  // refuses embedded browsers. Patch the client-hint headers ourselves.
  // (safe: the adblocker only owns onHeadersReceived, not onBeforeSendHeaders)
  const CHROME_MAJOR = (app.userAgentFallback.match(/Chrome\/(\d+)/) || [])[1] || '156';
  const CH_HEADERS = {
    'sec-ch-ua': `"Not:A-Brand";v="24", "Chromium";v="${CHROME_MAJOR}", "Google Chrome";v="${CHROME_MAJOR}"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Linux"'
  };
  const chromeBrandHeaders = (sess) => {
    // NOTE: scoped url patterns ('*://*.google.com/*') never fire in Electron 45
    // (verified empirically) — use <all_urls> and gate inside the callback
    sess.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, cb) => {
      if (isGoogleUrl(details.url)) {
        const h = details.requestHeaders;
        for (const k of Object.keys(h)) if (/^sec-ch-ua(-mobile|-platform)?$/i.test(k)) delete h[k];
        Object.assign(h, CH_HEADERS);
      }
      cb({ requestHeaders: details.requestHeaders });
    });
  };
  chromeBrandHeaders(session.defaultSession);
  chromeBrandHeaders(mainSession);
  trace('ready:headers');

  // ---------- extension-created sign-in surfaces ----------
  // A toolbar popup is a child window and normally closes as soon as focus
  // leaves it. Proton Pass starts sign-in with chrome.tabs.create and then
  // closes its own popup; other extensions ask for a window with
  // chrome.windows.create. That is a user-opened sign-in, not an outside click,
  // so hold the panel through the request and the focus move it causes.
  const actionPopupHold = new WeakMap();
  let activeActionPopup = null;

  function setActiveActionPopup(popup) {
    activeActionPopup = popup || null;
    const popupWin = popup && popup.browserWindow;
    if (!popupWin || popupWin.isDestroyed()) return;
    popupWin.once('closed', () => {
      if (activeActionPopup === popup) activeActionPopup = null;
      const timer = actionPopupHold.get(popup);
      if (timer) clearTimeout(timer);
      actionPopupHold.delete(popup);
    });
  }

  function holdActionPopup(popup) {
    if (!popup || popup.destroyed || !popup.browserWindow || popup.browserWindow.isDestroyed()) return;
    const old = actionPopupHold.get(popup);
    if (old) clearTimeout(old);
    actionPopupHold.set(popup, setTimeout(() => actionPopupHold.delete(popup), 20000));
  }

  function actionPopupIsHeld(popup) {
    return !!popup && !popup.destroyed && actionPopupHold.has(popup);
  }

  // A window the extension asks for is its own page, not another browser shell.
  // Chrome gives it the requested URL, size and position; the extension then
  // has a real page on which to finish signing in.
  function extensionWindow(details = {}) {
    holdActionPopup(activeActionPopup);
    const raw = Array.isArray(details.url) ? details.url[0] : details.url;
    const url = typeof raw === 'string' ? raw : '';
    if (!url) return createWindow({ detached: true });
    const type = String(details.type || 'normal');
    const asPopup = type === 'popup' || type === 'panel';
    const num = (value, fallback, min, max) => {
      const n = Math.round(Number(value));
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };
    const width = num(details.width, asPopup ? 480 : 1100, 240, 2400);
    const height = num(details.height, asPopup ? 640 : 760, 200, 2000);
    const opener = activeActionPopup && !activeActionPopup.destroyed
      ? activeActionPopup.browserWindow.getParentWindow() : null;
    const host = opener && !opener.isDestroyed() ? opener
      : (win && !win.isDestroyed() ? win : null);
    let x = details.left != null ? num(details.left, 0, -32000, 32000) : null;
    let y = details.top != null ? num(details.top, 0, -32000, 32000) : null;
    if (x == null || y == null) {
      const b = host ? host.getBounds() : { x: 80, y: 80, width: 1280, height: 820 };
      if (x == null) x = Math.round(b.x + (b.width - width) / 2);
      if (y == null) y = Math.round(b.y + (b.height - height) / 2);
    }
    const child = new BrowserWindow({
      x, y, width, height,
      show: false,
      frame: true,
      autoHideMenuBar: true,
      backgroundColor: '#171321',
      webPreferences: {
        session: mainSession,
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true
      }
    });
    if (details.resizable === false) child.setResizable(false);
    if (details.alwaysOnTop === true) child.setAlwaysOnTop(true);
    const extId = (url.match(/^chrome-extension:\/\/([a-p]{32})\//) || [])[1];
    if (extId) installPolyfill(child.webContents, extId);
    let shown = false;
    const show = () => {
      if (shown || child.isDestroyed()) return;
      shown = true;
      if (details.focused === false) child.showInactive();
      else child.show();
      if (details.state === 'maximized') child.maximize();
      else if (details.state === 'minimized') child.minimize();
      else if (details.state === 'fullscreen') child.setFullScreen(true);
    };
    child.once('ready-to-show', show);
    child.webContents.once('did-finish-load', show);
    child.webContents.once('did-fail-load', show);
    child.loadURL(url).catch((err) => console.log('[ext-window] load:', err.message));
    return child;
  }

  // full chrome.* API layer: tabs, cookies, runtime, popups, context menus.
  // Registered BEFORE createWindow so no tab registration races the handlers.
  chromeExtensions = new ElectronChromeExtensions({
    session: mainSession,
    createTab: (details) => new Promise((resolve) => {
      // no window: the extension API gets an error instead of waiting forever
      if (!win || win.isDestroyed()) return resolve(null);
      holdActionPopup(activeActionPopup);
      const reqId = ++createTabSeq;
      const timer = setTimeout(() => {
        pendingCreateTabs.delete(reqId);
        resolve(null);
      }, CREATE_TAB_TIMEOUT_MS);
      pendingCreateTabs.set(reqId, { resolve, timer });
      win.webContents.send('ext-create-tab', details?.url || '', false, reqId);
    }),
    selectTab: (tab) => win?.webContents.send('ext-select-tab', tab.id),
    removeTab: (tab) => win?.webContents.send('ext-remove-tab', tab.id),
    createWindow: async (details) => extensionWindow(details),
    removeWindow: async (b) => { if (b && !b.isDestroyed()) b.close(); }
  });
  trace('ready:ece-constructed');
  // The library's API preload is registered by its constructor above. This
  // one runs after it: chrome.privacy's ChromeSetting stubs become real and
  // any webRequest.onAuthRequired the library missed is restored.
  for (const [id, type] of [
    ['darkblood-proxy-api-late', 'frame'],
    ['darkblood-proxy-api-late-sw', 'service-worker']
  ]) {
    try {
      mainSession.registerPreloadScript({
        id, type, filePath: path.join(__dirname, 'lib', 'proxy-api-late.preload.js')
      });
    } catch (err) { console.log('[proxy] late preload:', err.message); }
  }
  // The library's API preload is registered by its constructor above; this
  // one runs after it and repairs chrome.tabs for extension pages that are
  // not tabs (the action popup) before their own bundles see it.
  try {
    mainSession.registerPreloadScript({
      id: 'db-extension-tabs',
      type: 'frame',
      filePath: path.join(__dirname, 'lib', 'extension-tabs-preload.js')
    });
  } catch (err) { console.log('[ext] tabs preload:', err.message); }

  // A page in an extension panel can ask the browser for a real tab. Only an
  // extension page may call this, and only a web or extension URL is opened.
  ipcMain.handle('ext:open-url', (e, raw) => {
    let sender = '';
    try { sender = e.sender.getURL() || ''; } catch { return false; }
    const extId = (sender.match(/^chrome-extension:\/\/([a-p]{32})\//) || [])[1];
    if (!extId) return false;
    try {
      if (!mainSession.extensions.getExtension(extId)) return false;
    } catch { return false; }
    const url = String(raw || '');
    if (!/^https:\/\//i.test(url) && !/^chrome-extension:\/\//i.test(url)) return false;
    const owner = activeActionPopup && !activeActionPopup.destroyed
      ? activeActionPopup.browserWindow.getParentWindow() : null;
    const target = owner && !owner.isDestroyed() ? owner
      : (win && !win.isDestroyed() ? win : null);
    if (!target) return false;
    holdActionPopup(activeActionPopup);
    target.webContents.send('ext-create-tab', url, true);
    return true;
  });
  // lets <browser-action-list> render extension icons in our UI
  ElectronChromeExtensions.handleCRXProtocol(session.defaultSession);
  // The extensions were loaded before this object existed, so their actions
  // never reached <browser-action-list>. Process the ones already in the
  // session; without this the toolbar would stay empty until a restart.
  try {
    for (const ext of mainSession.extensions?.getAllExtensions?.() || []) {
      chromeExtensions.api.browserAction.processExtension(ext);
    }
  } catch (err) { console.log('[ext] action:', err.message); }
  // A toolbar popup is a child BrowserWindow. The library can latch the tiny
  // preferred size reported before that window is shown, which leaves the
  // popup unusable; give it a real viewport once it has loaded.
  chromeExtensions.on('browser-action-popup-created', (popup) => {
    const popupWin = popup.browserWindow;
    setActiveActionPopup(popup);
    // The library destroys the popup on any blur. A sign-in tab or window
    // takes focus exactly that way; the hold keeps this click from closing
    // the panel, while an ordinary outside click still closes it.
    try { popupWin.removeAllListeners('blur'); } catch {}
    popupWin.on('blur', () => {
      setTimeout(() => {
        if (popup.destroyed || popupWin.isDestroyed()) return;
        if (actionPopupIsHeld(popup)) return;
        if (popupWin.webContents.isDevToolsOpened()) return;
        const focused = BrowserWindow.getFocusedWindow();
        if (!focused || focused === popupWin) return;
        popup.destroy();
      }, 0);
    });
    // Proton Pass calls window.close() after starting sign-in. The panel is
    // ours to close; keep it while the request it just made is in flight.
    popupWin.on('close', (event) => {
      if (actionPopupIsHeld(popup)) event.preventDefault();
    });
    // The library sizes the window from 'preferred-size-changed', which can
    // report the 25x25 placeholder before the page has laid out. Drop that
    // listener and set a normal popup viewport once the page has loaded.
    try { popupWin.webContents.removeAllListeners('preferred-size-changed'); } catch {}
    popup.whenReady().then(() => {
      if (popup.isDestroyed()) return;
      popup.browserWindow.setMinimumSize(240, 120);
      popup.setSize({ width: 400, height: 600 });
      popup.updatePosition();
      popup.show();
      // An extension page may dismiss its own panel with window.close() after
      // starting a flow (Proton Pass does). The panel belongs to the browser:
      // it closes when the user clicks outside or the toolbar icon, not when
      // the page behind the click decides to disappear.
      popup.browserWindow.webContents.executeJavaScript(
        "(() => { if (window.__dbActionPanelKept) return; window.__dbActionPanelKept = true; window.close = () => {}; })()"
      ).catch(() => {});
    }).catch(() => {});
  });
  const serveDbapp = (request) => {
    if (!isDbappUrl(request.url)) return new Response('Forbidden', { status: 403 });
    const u = new URL(request.url);
    let rel;
    try { rel = decodeURIComponent(u.pathname).replace(/^\/+/, '') || 'index.html'; }
    catch { return new Response('Bad request', { status: 400 }); }
    // only the shipped UI assets, never main.js, package.json or node_modules
    if (!isDbappAsset(rel)) return new Response('Forbidden', { status: 403 });
    const file = resolveDbappPath(__dirname, rel);
    if (!file) return new Response('Forbidden', { status: 403 });
    try {
      const data = fs.readFileSync(file);
      const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png' };
      // no-store: these are app files served from disk, and a cached copy means
      // an updated renderer/style can keep running the previous release's code
      return new Response(data, { headers: {
        'content-type': types[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store'
      } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  };
  dbappHandler = serveDbapp;
  protocol.handle('dbapp', serveDbapp);
  // webviews run in persist:main, which keeps its own protocol registry —
  // without this the internal pages (newtab, scripts) never load inside a tab
  mainSession.protocol.handle('dbapp', serveDbapp);
  ipcMain.on('ext-add-tab', (e, wcId) => {
    const wc = wcFromId(wcId);
    const owner = BrowserWindow.fromWebContents(e.sender) || win;
    if (wc && chromeExtensions) chromeExtensions.addTab(wc, owner);
  });
  ipcMain.on('ext-tab-created', (e, wcId, reqId) => {
    const wc = wcFromId(wcId);
    if (!wc) return;
    const owner = BrowserWindow.fromWebContents(e.sender) || win;
    const pending = pendingCreateTabs.get(Number(reqId));
    if (pending) {
      pendingCreateTabs.delete(Number(reqId));
      clearTimeout(pending.timer);
      if (owner === win) return pending.resolve([wc, win]);
      pending.resolve(null);
    }
    if (chromeExtensions) chromeExtensions.addTab(wc, owner);
  });
  ipcMain.on('ext-select-tab', (_e, wcId) => {
    const wc = wcFromId(wcId);
    if (wc && chromeExtensions) chromeExtensions.selectTab(wc);
  });
  ipcMain.on('ext-remove-tab', (e, wcId) => {
    const wc = wcFromId(wcId);
    const owner = BrowserWindow.fromWebContents(e.sender) || win;
    try { if (wc && chromeExtensions) chromeExtensions.removeTab(wc, owner); } catch (err) { console.log('[main] removeTab:', err.message); }
  });
  // A typed chrome-extension:// address is checked before it reaches a tab:
  // an unknown id must show a line, not a search or an error page. Extensions
  // live in the normal session only; the shell itself runs in the default one,
  // and a private window is stopped in the renderer before it asks.
  ipcMain.handle('ext:installed', (_e, id) => {
    try {
      const ses = normalSession || session.fromPartition('persist:main');
      return !!(ses.extensions && ses.extensions.getExtension(String(id || '')));
    } catch { return false; }
  });
  trace('ready:protocols');
  // put the session cookies back before any page loads, so a site you were
  // logged into still sees you as logged in on a cold start
  try { await restoreSessionCookies(); } catch (e) { console.log('[cookies] restore:', e.message); }
  createWindow();
  trace('ready:window-created');
  // The adblocker engine is only needed once a page navigates; load it while
  // the shell is already on screen and the first tab is still being built.
  // dom-ready is too late for the *window*, early enough for the first page.
  let shieldsStarted = false;
  const startShieldsOnce = () => {
    if (shieldsStarted) return;
    shieldsStarted = true;
    startShieldEngine();
  };
  if (win && !win.isDestroyed()) win.webContents.once('dom-ready', startShieldsOnce);
  setTimeout(startShieldsOnce, 700);   // shell failed to load: still get shields up
  // one-time plaintext -> keyring migration: reads and maybe rewrites the
  // passkey store, so it waits until the window is up
  win.once('ready-to-show', () => migratePasskeyStore());
  // cold start with a URL (OS handed one at launch): queued now, pulled by the
  // renderer once its startup tabs exist, so it lands as an extra tab
  if (!coldUrlsSent) {
    coldUrlsSent = true;
    deliverUrls(process.argv);
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// keep the session-cookie copy fresh: a logout clears the cookie from the jar,
// so the next snapshot drops it too
setInterval(saveSessionCookies, 30000).unref?.();
// the snapshot is asynchronous, so let it finish before the process goes away
let cookieSaveDone = false;
app.on('before-quit', (e) => {
  mediaSleep.dispose();
  if (cookieSaveDone) return;
  flushDebouncedJson();
  e.preventDefault();
  // the session is written on every change, so the copy on disk is current;
  // write it once more in case the last change happened moments ago
  if (lastSessionTabs) {
    try { writeFileAtomicKeepBackup(SESSION_FILE(), JSON.stringify(lastSessionTabs)); } catch {}
  }
  saveSessionCookies().finally(() => { cookieSaveDone = true; app.quit(); });
});

// The passkey provider's entry points are exported so it can be exercised
// headlessly (a harness requires this module with a throwaway profile and
// drives a real WebContents); nothing below runs at load time.
module.exports = {
  attachAuthenticator, restorePasskeys, addCredentialTo, readPasskeys, passkeyPlan, passkeyMap
};

