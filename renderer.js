const $ = (id) => document.getElementById(id);
const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)');
// no __dirname here (contextIsolation) — resolve newtab.html relative to this page
const NEW_TAB = new URL('newtab.html', window.location.href).href;
// set when main opened this window for a tab dragged out of another strip
const DETACHED_URL = new URLSearchParams(window.location.search).get('url');
// a saved-maximized window opens at its restored size and maximizes a beat
// later; ?max=1&w=<restored width> lets startup wait for the final geometry
const START_MAX = new URLSearchParams(window.location.search).get('max') === '1';
const START_W = Number(new URLSearchParams(window.location.search).get('w')) || 0;
// a private window gets its own in-memory session from main; every webview in
// this shell must use that partition, not the persistent one
const PRIVATE = new URLSearchParams(window.location.search).get('private') === '1';
const PARTITION = PRIVATE
  ? (new URLSearchParams(window.location.search).get('partition') || 'persist:main')
  : 'persist:main';
if (PRIVATE) {
  document.body.classList.add('private');
  $('private-badge').hidden = false;
  document.title = 'darkblood — private';
}

/* ---------- the page hole ---------- */
// Every tab lives in a native view placed over #views. Report that hole to
// main; the view follows the find bar, the docked panel and the
// bottom bars. Shell HTML can never paint over the view, so those are either
// part of the layout or they hide the page while they are open.
function computePageRect() {
  const el = $('views');
  if (!el) return { x: 0, y: 0, width: 1, height: 1 };
  const r = el.getBoundingClientRect();
  let bottom = 0;
  const bars = [$('dlbar'), $('statusbar'), document.querySelector('.host-toast.show'), document.querySelector('.perm-prompt.show')];
  for (const node of bars) {
    if (!node) continue;
    const s = getComputedStyle(node);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) continue;
    const b = node.getBoundingClientRect();
    if (b.height > 0) bottom = Math.max(bottom, Math.round(innerHeight - b.top));
  }
  return {
    x: Math.round(r.left), y: Math.round(r.top),
    width: Math.max(1, Math.round(r.width)),
    height: Math.max(1, Math.round(r.height - bottom))
  };
}

let lastRectJson = '';
function reportBounds(force) {
  const rect = computePageRect();
  const json = JSON.stringify(rect);
  if (!force && json === lastRectJson) return;
  lastRectJson = json;
  window.darkblood?.tabBounds?.(rect);
}
setInterval(reportBounds, 400);
window.addEventListener('resize', () => reportBounds(true));
// A fullscreen exit can land while the window has no focus yet; measure again
// when it comes back, in case the last report happened mid-transition.
window.addEventListener('focus', () => reportBounds(true));
document.addEventListener('visibilitychange', () => { if (!document.hidden) reportBounds(true); });
try { new ResizeObserver(() => reportBounds(true)).observe($('views')); } catch {}
reportBounds(true);

// A modal that must cover the page hides the native view until it closes.
let hiddenFor = '';
function hidePage(reason) {
  if (hiddenFor) return;
  hiddenFor = reason;
  if (active) window.darkblood?.tabHide?.(active);
}
function showPage(reason) {
  if (hiddenFor !== reason) return;
  hiddenFor = '';
  if (active) window.darkblood?.tabShow?.(active);
}

let nextId = 0;
let tabs = [];          // { id, webview, title, url }
let active = null;

/* ---------- tab views: a proxy for the WebContentsView in main ---------- */
// A tab is a native view placed in the #views hole. This proxy keeps the old
// webview-shaped API so the rest of the shell does not care where the page
// lives, and forwards events main sends for one tab id.
const guestByTab = new Map();

window.darkblood?.onTabEvent?.((msg) => {
  if (!msg) return;
  const id = Number(msg.tabId);
  const guest = guestByTab.get(id);
  if (!guest) return;
  const type = msg.type;
  const p = msg.payload || {};
  if ((type === 'did-navigate' || type === 'did-navigate-in-page') && p.url) guest._url = p.url;
  if (type === 'media-started-playing') guest._audible = p.audible !== false;
  if (type === 'media-paused') guest._audible = !!p.audible;
  if (type === 'page-zoom') zoomToast(guest, p.factor);
  const listeners = guest._listeners.get(type);
  if (listeners) for (const cb of [...listeners]) { try { cb(p); } catch (e) { console.error(e); } }
});

function createGuest(tab, url) {
  const listeners = new Map();
  const guest = {
    _url: String(url || ''),
    _muted: false,
    _audible: false,
    _alive: true,
    _listeners: listeners,
    wcId: 0,
    get isConnected() { return guest._alive; },
    get src() { return guest._url; },
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    },
    removeEventListener(type, cb) { listeners.get(type)?.delete(cb); },
    getURL() { return guest._url; },
    getWebContentsId() { return guest.wcId; },
    loadURL(u) { guest._url = String(u); window.darkblood.tabNav(tab.id, guest._url); },
    reload() { window.darkblood.tabReload(tab.id); },
    stop() { window.darkblood.tabStop(tab.id); },
    focus() { window.darkblood.tabFocus(tab.id); },
    executeJavaScript(code, userGesture) { return window.darkblood.tabJs(tab.id, code, !!userGesture); },
    findInPage(text, opts) { window.darkblood.tabFind(tab.id, text, opts || null); },
    stopFindInPage(action) { window.darkblood.tabFindStop(tab.id, action || 'clearSelection'); },
    isAudioMuted() { return guest._muted; },
    setAudioMuted(m) { guest._muted = !!m; window.darkblood.tabMute(tab.id, guest._muted); },
    isCurrentlyAudible() { return guest._audible; },
    emitFail(message) {
      const cbs = listeners.get('did-fail-load');
      if (cbs) for (const cb of [...cbs]) { try { cb({ isMainFrame: true, errorDescription: message }); } catch {} }
    },
    remove() {
      if (!guest._alive) return;
      guest._alive = false;
      guestByTab.delete(tab.id);
      window.darkblood.tabSleep(tab.id);
    }
  };
  guestByTab.set(tab.id, guest);
  window.darkblood.tabCreate({ tabId: tab.id, extReqId: Number(tab.extReqId) || 0 })
    .then((r) => {
      if (!guest._alive) return;
      if (!r || !r.ok) {
        guest.emitFail((r && r.error) || 'could not create the page view');
        return;
      }
      guest.wcId = r.wcId;
      // the view exists and main can now load it; this also means the first
      // event (dom-ready) can find the webContents id already set
      if (guest._url) window.darkblood.tabNav(tab.id, guest._url);
      // activate() may have run before this async create finished; the view is
      // created hidden, so the active tab must claim the screen now
      if (tab.id === active) {
        window.darkblood.tabShow(tab.id);
        window.darkblood.mediaActive(guest.wcId);
      }
    })
    .catch((e) => guest.emitFail(String((e && e.message) || e)));
  return guest;
}

function dropGuest(id) {
  const g = guestByTab.get(Number(id));
  if (g) g._alive = false;
  guestByTab.delete(Number(id));
}
let bookmarkedUrls = new Set();   // for the will-navigate scroll save (sync check)
let recent = [];        // tab ids in the order they were shown; the last one is the newest
// Deliberately fixed (not a setting): a runaway session file must not open
// hundreds of tabs at once when the browser restores.
const RESTORE_TAB_LIMIT = 20;

/* ---------- extensions: tab plumbing for electron-chrome-extensions ---------- */

// OS / extension tab requests. Registered right away (not on DOMContentLoaded)
// so a URL handed over while the UI is still starting can't slip past.
window.darkblood?.onExtCreateTab?.((url, handoff, reqId) => {
  // only extension-initiated tabs owe the extension API a reply; it echoes the
  // request id back so the reply settles this call and no other. The id must
  // be on the tab before createGuest sends tabCreate, or the reply is lost.
  createTab(url || undefined, handoff ? {} : { extReqId: Number(reqId) || 0 });
});

/* ---------- tab lifecycle ---------- */

function createTab(url = NEW_TAB, opts = {}) {
  const id = ++nextId;
  // A tab's title is page state, not address-bar state. Keep it read-only so a
  // stray `tab.title = <typed text>` can never rename the tab; only the page's
  // title event (or a restored/closed tab) calls setTitle.
  let pageTitle = opts.title || 'New Tab';
  const tab = { id, webview: null, url: '', created: Date.now(), pinned: !!opts.pinned,
    extReqId: Number(opts.extReqId) || 0 };
  Object.defineProperty(tab, 'title', { enumerable: true, get: () => pageTitle });
  Object.defineProperty(tab, 'setTitle', {
    value: (title) => { if (typeof title === 'string') pageTitle = title; }
  });
  // pinned tabs always live at the front of the strip; everything else goes
  // where it was asked for (session restore, duplicate, reopen)
  const pinnedCount = tabs.filter((t) => t.pinned).length;
  const at = tab.pinned ? pinnedCount
    : Number.isInteger(opts.index) ? Math.max(pinnedCount, Math.min(opts.index, tabs.length))
    : tabs.length;
  tabs.splice(at, 0, tab);
  tab.webview = attachWebview(tab, url);
  if (opts.background) { renderTabs(); scheduleSave(); }
  else activate(tab.id);
  return tab;
}

// A tab's title comes from its page and from nowhere else. The address bar and
// its suggestion list never write this field, so typing can never rename a tab.
// A page title event (or a restored/closed tab) is the only writer.
function applyPageTitle(tab, title) {
  if (!tab || typeof title !== 'string' || title === tab.title) return false;
  tab.setTitle(title);
  renderTabs();
  return true;
}

// build + wire a webview for a tab (also used to wake a sleeping tab)
function attachWebview(tab, url, opts = {}) {
  // a .user.js opened in a new tab (target=_blank or a restored tab) must ask
  // first too; show the prompt and leave this tab on the new-tab page
  if (isUserScriptUrl(url)) { offerUserscript(url); url = NEW_TAB; }
  // a fresh guest has no window.__sbSegs; a wake keeps the segments it already
  // fetched, because the tab's url did not change while it was asleep
  if (!opts.keepSegs) {
    tab.sbVideo = null;
    tab.sbSegs = null;
  }
  tab.audio = false;           // a new guest starts silent; media events update this
  const webview = createGuest(tab, url);

  webview.addEventListener('dom-ready', () => {
    if (tab.id === active) {
      // display sleep follows the tab on screen
      window.darkblood?.mediaActive?.(webview.getWebContentsId());
      updateNav();
    }
  });
  webview.addEventListener('page-title-updated', (e) => {
    // the page owns the title; nothing typed in the address bar reaches it
    const changed = applyPageTitle(tab, e.title);
    // the navigation committed before this title was known, so the history
    // entry it added carries the previous page's title; name it now
    if (changed && tab.url && e.title) {
      if (!PRIVATE) window.darkblood?.historyTitle?.(tab.url, e.title);
      refreshSide('history');
    }
  });
  webview.addEventListener('page-favicon-updated', (e) => { tab.favicon = e.favUrl; renderTabs(); });
  // media events are the cheap playback signal for sleeping: a tab making sound
  // must never be parked, and a background tab that starts making sound gets a
  // click-to-focus notice instead of being parked silently (maybeAnnounceAudio)
  webview.addEventListener('media-started-playing', () => {
    noteAudio(tab, webview);
    // audibility can lag the event by a tick on some pages
    setTimeout(() => { if (tab.webview === webview) noteAudio(tab, webview); }, 400);
  });
  webview.addEventListener('media-paused', () => { tab.audio = false; });
  webview.addEventListener('did-navigate', (e) => {
    if (e.url.startsWith('dbapp://')) return;   // internal pages: newtab, scripts
    if (e.url.startsWith('file://') && e.url.endsWith('newtab.html')) return;
    tab.url = e.url;
    if (tab.id === active) { $('url').value = e.url; omniGen++; omniItems = []; hideOmni(); refreshShield(); refreshBookmark(); updateNav(); }
    if (!PRIVATE) window.darkblood?.historyAdd?.(e.url, tab.title);
    refreshSide('history');
    loadSponsorBlock(tab);
    scheduleSave();
    restoreScroll(tab, e.url);
  });
  webview.addEventListener('did-navigate-in-page', (e) => {
    if (e.isMainFrame) {
      tab.url = e.url;
      if (tab.id === active) { $('url').value = e.url; updateNav(); }
      loadSponsorBlock(tab);
      scheduleSave();
    }
  });
  webview.addEventListener('update-target-url', (e) => { $('statusbar').textContent = e.url; });
  // native menu for guest pages — only webviews get this event, never the host UI
  // Leaving a bookmarked page: navigation resets scroll before we can read it,
  // so use the position the refresh loop sampled moments ago.
  webview.addEventListener('will-navigate', (e) => {
    if (isUserScriptUrl(e.url)) { e.preventDefault(); offerUserscript(e.url); return; }
    let cur = '';
    try { cur = webview.getURL(); } catch {}
    if (!bookmarkedUrls.has(cur)) return;
    const t = tabs.find((x) => x.webview === webview);
    if (t && Number.isFinite(t.lastScrollY))
      window.darkblood?.bookmarkScroll?.(cur, t.lastScrollY)?.catch?.(() => {});
  });
  // a .user.js reached by a redirect was already stopped in main, which sends
  // this event instead of loading the file as a page
  webview.addEventListener('userscript', (e) => { if (e.url) offerUserscript(e.url); });
  // ad suppression: cosmetic kill-list, in-stream ad finisher, SponsorBlock
  // skipping — the hook guards itself, so re-running it is cheap and makes a
  // freshly edited hook take effect on SPA navigations too
  webview.addEventListener('dom-ready', () => {
    injectAdHook(webview);
    pushSegments(tab);   // segments fetched before commit would have been wiped
  });
  // the hook can already be installed in an SPA page — refresh it so the
  // new hook code takes effect without a restart
  webview.addEventListener('did-navigate', () => {
    webview.executeJavaScript(CHROMEISH_HOOK + UA_HOOK, true).catch(() => {});
    injectAdHook(webview);
  });
  // passkeys: usernameless sign-in (see PASSKEY_HOOK) — baked per page load so a
  // passkey created in this session is usable on the next page
  webview.addEventListener('dom-ready', () => injectPasskeyHook(webview));
  webview.addEventListener('did-navigate', () => injectPasskeyHook(webview));
  // userscripts ride alongside SponsorBlock — separate listeners, same events
  webview.addEventListener('dom-ready', () => {
    try {
      // at dom-ready getURL is normally set; fall back to what we asked for
      const u = webview.getURL() || webview.src || '';
      if (appPage(u, 'scripts.html')) attachScriptsRelay(webview, u);
      else if (appPage(u, 'newtab.html')) webview.executeJavaScript(newtabScript(), false).catch(() => {});
      else if (appPage(u, 'settings.html')) attachPageRelay(webview, 'settings', u);
      else if (appPage(u, 'history.html')) attachPageRelay(webview, 'history', u);
      if (u.startsWith('dbapp://')) {
        webview.executeJavaScript(accentScript(), false).catch(() => {});
      }
    } catch {}
    injectUserScripts(webview);
  });
  webview.addEventListener('did-navigate', () => injectUserScripts(webview));
  webview.addEventListener('did-navigate-in-page', (e) => {
    if (e.isMainFrame) injectUserScripts(webview);   // SPA route change
  });
  // every navigation or reload is a fresh viewport measurement, not just the
  // src set in attachWebview
  // the page has finished loading: if the window changed width while it was
  // loading, its first layout measured a viewport it no longer has

  webview.addEventListener('found-in-page', (e) => {
    if (tab.id === active) {
      const r = e.result;
      $('find-count').textContent = r.matches ? `${r.activeMatchOrdinal}/${r.matches}` : '0/0';
    }
  });
  webview.addEventListener('did-fail-load', (e) => {
    if (!e.isMainFrame || e.errorCode === -3) return;   // -3 = aborted, ignore
    console.error('load failed:', e.errorCode, e.errorDescription, e.validatedURL);
  });

  // the page measures this width when it starts loading; a later change means
  // it planned its layout against a viewport it no longer has (see resync)
  // createGuest already started the load once main returned the wc id; every
  // listener above was registered before that happened
  return webview;
}

// hold the first guest until a saved-maximized shell has actually reached its
// final width. Creating it earlier makes its page measure the 1280 restore size
// and keeps that plan for the whole session.
async function waitForStartWidth() {
  if (!START_MAX) return;
  const t0 = Date.now();
  // a slow renderer can start after the window is already maximized: then
  // there is nothing to wait for
  while (Date.now() - t0 < 1200 && START_W && window.innerWidth < START_W + 80) {
    await new Promise((r) => setTimeout(r, 25));
  }
  // let the maximize burst finish before the page is allowed to measure
  let w = window.innerWidth, since = Date.now();
  while (Date.now() - since < 120) {
    await new Promise((r) => setTimeout(r, 20));
    if (window.innerWidth !== w) { w = window.innerWidth; since = Date.now(); }
  }
}

/* ---------- tab sleeping ---------- */

// park background tabs after the configured number of minutes.
//   unset / invalid -> the 15-minute default
//   0               -> never sleep
//   -1 (any < 0)    -> sleep as soon as the tab is inactive
// Only the existing prefs.sleepMinutes key is consumed: the settings page and
// the IPC clamp belong to main/settings.html and are not touched here.
function sleepThresholdMs() {
  const raw = prefs.sleepMinutes;
  if (raw === undefined || raw === null || raw === '') return 15 * 60 * 1000;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 15 * 60 * 1000;
  if (n === 0) return Infinity;
  if (n < 0) return 0;
  return n * 60 * 1000;
}

function isAudible(webview) {
  try { return !!webview.isCurrentlyAudible(); } catch { return false; }
}

// the event is the cheap signal, isCurrentlyAudible() is the authority used
// again just before a guest is taken away (see sleepTab)
function noteAudio(tab, webview) {
  const audible = isAudible(webview);
  tab.audio = audible;
  if (audible) maybeAnnounceAudio(tab);
}

// browsers show a speaker mark; this is the host-side version: a toast with a
// click that brings the tab forward. Throttled: one notice per tab per 15s, so
// an autoplaying ad or a YouTube preview cannot spam the queue.
function maybeAnnounceAudio(tab) {
  if (tab.id === active) return;              // the user is already looking at it
  const now = Date.now();
  if (now - (tab.audioNotifiedAt || 0) < 15000) return;
  tab.audioNotifiedAt = now;
  const name = String(tab.title || 'a background tab').slice(0, 48);
  hostToast('Audio playing in ' + name, () => {
    if (tabs.includes(tab)) activate(tab.id);
  });
}

// host timers that belong to one guest die with its element; clearing them here
// makes a sleeping tab free immediately instead of on each timer's next tick
function stopHostTimers(webview) {
  for (const map of [pageTimers, relayTimers, gmTimers, gmXhrPumps]) {
    const t = map.get(webview);
    if (t) { clearInterval(t); map.delete(webview); }
  }
  if (webview._bootTimer) { clearTimeout(webview._bootTimer); webview._bootTimer = 0; }
}

function sleepTab(tab) {
  if (!tab || tab.sleeping || !tab.webview) return;
  // never park the tab in front of the user, a pinned tab, or one making sound
  if (tab.id === active || tab.pinned || tab.audio) return;
  // a page can start audio between the sweep's check and this call; the guest
  // itself is the only authority at the moment its element goes away
  if (isAudible(tab.webview)) return;
  // freeze the last known page state first: the session, the strip and a later
  // wake all read tab.url / tab.title / tab.favicon
  try { const u = tab.webview.getURL(); if (u && !u.startsWith('dbapp://')) tab.url = u; } catch {}
  tab.sleeping = true;
  clearTimeout(tab.scrollT);
  stopHostTimers(tab.webview);
  tab.webview.remove();
  tab.webview = null;
  const ph = document.createElement('div');
  ph.className = 'sleeping hidden';
  ph.innerHTML = '<div class="zzz">⏾</div><div class="s-title"></div>' +
    '<div class="s-hint">Switch to this tab to wake it</div>';
  ph.querySelector('.s-title').textContent = tab.title;
  ph.addEventListener('click', () => wakeTab(tab));
  $('views').appendChild(ph);
  tab.placeholder = ph;
  syncScrollSampler();
  scheduleSave();          // the saved session keeps this tab's url + title
  renderTabs();
}

function wakeTab(tab) {
  if (!tab.sleeping) return;
  tab.sleeping = false;
  tab.placeholder?.remove();
  tab.placeholder = null;
  // keep the SponsorBlock cache: same url, so the segments already fetched for
  // it are still the right ones (dom-ready re-applies them via pushSegments)
  tab.webview = attachWebview(tab, tab.url || NEW_TAB, { keepSegs: true });
  activate(tab.id);
}

function isPlayingMedia(tab) {
  if (!tab.webview) return Promise.resolve(false);
  return tab.webview.executeJavaScript(
    "[...document.querySelectorAll('audio,video')].some(m => !m.paused && !m.muted)", true)
    .catch(() => false);
}

// 0 means never: leave every tab awake and cheap (the sweep returns at once)
async function sweepSleepingTabs() {
  const now = Date.now();
  for (const t of tabs) {
    // re-read per tab: a live change to 0 (never) must also stop a sweep that
    // was already mid-flight when the user changed the setting
    const after = sleepThresholdMs();
    if (!Number.isFinite(after)) return;
    if (t.id === active || t.sleeping || !t.webview || t.pinned || t.audio) continue;
    if (now - Math.max(t.lastActive || 0, t.created || 0) < after) continue;
    // never park a tab that is playing media; the event flag can lag a guest
    // that just started, so ask the guest before taking its element away
    if (await isPlayingMedia(t)) continue;
    // the user may have switched to / pinned / woken it while we were asking
    if (t.id === active || t.sleeping || !t.webview || t.pinned) continue;
    sleepTab(t);
  }
}

setInterval(sweepSleepingTabs, 15000);

// -1 means "as soon as inactive": sweep when a switch settles instead of
// waiting for the next interval tick. One timer, replaced on every switch.
let quickSleepT = 0;
function armQuickSleep() {
  clearTimeout(quickSleepT);
  if (sleepThresholdMs() !== 0) return;
  quickSleepT = setTimeout(sweepSleepingTabs, 1000);
}

// a live sleepMinutes change (including 0 -> a real threshold) takes effect
// without waiting for the next sweep interval
function rearmSleeping() {
  armQuickSleep();
  if (sleepThresholdMs() !== Infinity) setTimeout(sweepSleepingTabs, 1500);
}

async function closeTab(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i === -1) return;
  const tab = tabs[i];
  if (tab.webview) await saveScroll(tab.webview);
  dropGuest(id);
  window.darkblood.tabClose(id);
  tabs.splice(i, 1);
  scheduleSave();
  if (tabs.length === 0) { window.darkblood.win('close'); return; }
  focusAfterClose(id, i);
}

// Closing the tab in front returns to the tab the user was on before it. Closing
// a background tab leaves the front tab alone.
function focusAfterClose(id, i) {
  const wasActive = active === id;
  recent = recent.filter((x) => x !== id && tabs.some((t) => t.id === x));
  if (!wasActive) { renderTabs(); return; }
  const back = recent.length ? tabs.find((t) => t.id === recent[recent.length - 1]) : null;
  activate((back || tabs[Math.max(0, i - 1)]).id);
}

// closeTab is the tab-close hang fix (the 300ms withTimeout in saveScroll) and
// stays byte-identical. A sleeping tab has no webview for its unguarded
// .remove(), so its close is mirrored here without touching closeTab.
function closeSleepingTab(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i === -1) return;
  const tab = tabs[i];
  tab.placeholder?.remove();
  tab.placeholder = null;
  tabs.splice(i, 1);
  scheduleSave();
  if (tabs.length === 0) { window.darkblood.win('close'); return; }
  focusAfterClose(id, i);
}

// cheap sampler: remembers where the visible page is scrolled, so a click on a
// link can still persist the reading position after Chromium resets scroll.
// One host timer, and it exists only while an awake tab is in front: a sleeping
// tab has no guest to ask and must not keep a sampler running for it.
let scrollSamplerT = 0;

function scrollSample() {
  const t = tabs.find((x) => x.id === active);
  if (!t?.webview || t.sleeping) { syncScrollSampler(); return; }
  scrollYOf(t.webview).then((y) => { t.lastScrollY = y; }).catch(() => {});
}

function syncScrollSampler() {
  const t = tabs.find((x) => x.id === active);
  const wanted = !!t?.webview && !t.sleeping;
  if (wanted && !scrollSamplerT) scrollSamplerT = setInterval(scrollSample, 400);
  else if (!wanted && scrollSamplerT) { clearInterval(scrollSamplerT); scrollSamplerT = 0; }
}

syncScrollSampler();

function activate(id) {
  const t = tabs.find((x) => x.id === id);
  if (t?.sleeping) {
    // the old guest is no longer on screen; the woken tab reports its own id
    window.darkblood?.mediaActive?.(0);
    wakeTab(t);
    return;
  }
  const switched = active !== id;
  active = id;
  const r = recent.indexOf(id);
  if (r !== -1) recent.splice(r, 1);
  recent.push(id);
  for (const x of tabs) x.placeholder?.classList.toggle('hidden', x.id !== id);
  // the native page view follows the active tab; background views stay alive
  if (t && !t.sleeping) window.darkblood?.tabShow?.(id);
  $('url').value = t && t.url ? t.url : '';
  $('url').placeholder = String(t?.url || '').startsWith('file://') ? 'Search or enter address' : '';
  if (t) t.lastActive = Date.now();
  updateNav();
  refreshShield();
  refreshBookmark();
  renderTabs();
  syncScrollSampler();
  armQuickSleep();
  // the guest id only exists after this webview attached; 0 releases any
  // blocker held for the tab we just left
  let wcId = 0;
  try { wcId = t?.webview?.getWebContentsId() || 0; } catch {}
  window.darkblood?.mediaActive?.(wcId);
}

/* ---------- shields ---------- */

function styleShield(on) {
  $('btn-shield').classList.toggle('off', !on);
  $('btn-shield').title = on ? 'Shields on for this site — click to disable'
                             : 'Shields OFF for this site — click to re-enable';
}
async function refreshShield() {
  const t = tabs.find((x) => x.id === active);
  const url = t && (t.url || t.webview?.src);
  if (!url || url.startsWith('file://')) { styleShield(true); return; }
  try { styleShield(await window.darkblood.shieldsState(url)); }
  catch { styleShield(true); }
}

$('btn-shield').addEventListener('click', async () => {
  const t = tabs.find((x) => x.id === active);
  const url = t && (t.url || t.webview?.src);
  if (!url || url.startsWith('file://')) return;
  const on = await window.darkblood.shieldsToggle(url);
  styleShield(on);
  t.webview?.reload();     // blocking applies to new requests
});

/* ---------- rendering ---------- */

const FAV_SVG = '<svg class="favicon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/></svg>';

// persistent per-tab node, created once and updated in place
function buildTabEl(t) {
  const d = document.createElement('div');
  d.className = 'tab enter';
  d.innerHTML = FAV_SVG + '<span class="title"></span><button class="close">\u2715</button>';
  d.addEventListener('mousedown', (e) => { if (!e.target.closest('.close')) activate(t.id); });
  d.querySelector('.close').addEventListener('click', () => requestClose(t.id));
  d.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    window.darkblood?.ctxShow?.(tabMenuInfo(t));
  });
  return d;
}

// ---------- drag to reorder tabs ----------
// Brave-like pointer drag. The grabbed tab lifts out of the strip (scale +
// shadow + z-index) and tracks the pointer 1:1 through a plain transform, while
// its neighbours glide to their new slots with a short FLIP instead of jumping.
// Each neighbour's midpoint has an 8px dead band, so a tab parked on a boundary
// cannot jitter. The data model is only rewritten on drop; Esc glides the tab
// back to the slot it started in. Pinned tabs sit at the front and never drag.
const DRAG_THRESHOLD = 4;    // px of travel before a press becomes a drag
const DRAG_HYST = 8;         // px either side of a midpoint that changes nothing
const SLIDE_MS = 140;        // neighbour slide + drop settle
const SLIDE_EASE = 'cubic-bezier(.2, 0, 0, 1)';   // Chromium-ish ease-out
const DETACH_PX = 80;        // pointer this far below the strip = tear the tab out
const LIFT = 1.04;           // how much the grabbed tab grows

let dragT = null;   // live drag, see pointerdown
let dragEdge = 0;   // -1 left, 1 right: pointer parked on the strip's edge
let dragRAF = 0;

const stripNode = () => $('tabs');
const isTab = (n) => n.nodeType === 1 && n.classList.contains('tab');
const isMovable = (n) => isTab(n) && !n.classList.contains('pinned') && !n.classList.contains('closing');

// index of a tab among the draggable slots (pinned tabs never move)
function slotOf(node) {
  let i = 0;
  for (const k of node.parentElement.children) {
    if (k === node) break;
    if (isMovable(k)) i++;
  }
  return i;
}

$('tabs').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('.close')) return;
  const node = e.target.closest('.tab');
  if (!node) return;
  const tab = tabs.find((x) => x.el === node);
  if (!tab || tab.pinned) return;
  const strip = stripNode(), sr = strip.getBoundingClientRect();
  dragT = {
    tab, node, pointerId: e.pointerId,
    startX: e.clientX, startY: e.clientY,
    // pointer offset inside the node, in strip-content coordinates: the tab's
    // visual left must sit at clientX - grabDX for the whole drag
    grabDX: e.clientX - sr.left + strip.scrollLeft - node.offsetLeft,
    // same offset vertically: the lift scales around the grabbed point, so the
    // pixel under the cursor stays the pixel under the cursor (true 1:1)
    grabDY: e.clientY - sr.top - node.offsetTop,
    x: e.clientX, y: e.clientY,
    active: false, detached: false, slot: 0,
    // freeze the scroll limit: FLIP transforms temporarily inflate scrollWidth,
    // and letting max follow them makes the browser clamp scrollLeft under us
    maxScroll: Math.max(0, strip.scrollWidth - strip.clientWidth),
    order0: tabs.map((t) => t.id)
  };
  // capture on press, not on threshold: a fast flick that leaves the strip in a
  // single frame must still deliver its pointermove/pointerup to us
  try { node.setPointerCapture(e.pointerId); } catch {}
});

// The page is a native view: it eats the pointer as soon as the drag leaves the
// strip. Freeze it to a still and hide it for the drag, so tear-off and edge
// scrolling keep their DOM pointer capture.
function freezePage() {
  const token = dragT;
  const t = tabs.find((x) => x.id === active);
  if (!t?.webview) return;
  // hide at once: the pointer must not reach the native view even one frame
  // before the still arrives
  hidePage('tabdrag');
  const v = $('views');
  v.classList.add('frozen');
  window.darkblood.tabStill(t.webview.getWebContentsId()).then((still) => {
    if (dragT !== token) return;
    if (still && still.ok) v.style.backgroundImage = 'url(' + still.dataUrl + ')';
  }).catch(() => {});
}

function thawPage() {
  const v = $('views');
  v.classList.remove('frozen');
  v.style.backgroundImage = '';
  showPage('tabdrag');
}

// the press crossed the threshold: lift the tab out of the flow
function beginDrag() {
  const d = dragT, strip = stripNode(), node = d.node;
  d.active = true;
  freezePage();
  // a press that re-rendered the strip can have moved the node (which releases
  // its capture); take it back before the pointer can leave the strip
  try { node.setPointerCapture(d.pointerId); } catch {}
  // a settle glide from the previous drop must not fight the pointer
  for (const a of node.getAnimations()) if (a.id === 'tab-settle') a.cancel();
  node._settling = null;
  node._dx = 0;
  node._dy = 0;
  // the strip clips its overflow and the page is a guest widget, so a lifted
  // tab left in the strip would be cut off the moment the pointer leaves the
  // bar. The drag is drawn by a fixed ghost on <body> instead; the real node
  // stays in the strip (hidden) as the slot holder, so every FLIP measurement
  // and the drop order keep using real layout boxes.
  node.style.transformOrigin = d.grabDX + 'px ' + d.grabDY + 'px';
  d.ghost = ghostOf(node, d);
  node.style.visibility = 'hidden';
  node.style.transform = 'translate3d(0, 0, 0) scale(' + LIFT + ')';
  d.slot = slotOf(node);
  strip.classList.add('dragging');
  document.body.classList.add('tab-dragging');
  node.classList.add('dragging');
}

// a fixed, non-interactive copy of the tab that can float over the page
function ghostOf(node, d) {
  const g = node.cloneNode(true);
  g.classList.remove('enter');        // its entrance animation would fight the lift
  g.classList.add('dragging');
  Object.assign(g.style, {
    position: 'fixed', left: '0px', top: '0px', margin: '0px',
    width: node.offsetWidth + 'px', height: node.offsetHeight + 'px',
    zIndex: '9999', pointerEvents: 'none',
    transformOrigin: d.grabDX + 'px ' + d.grabDY + 'px',
    transform: 'translate3d(' + (d.startX - d.grabDX) + 'px, ' +
      (d.startY - d.grabDY) + 'px, 0) scale(' + LIFT + ')'
  });
  document.body.appendChild(g);
  return g;
}

// glide the released tab from wherever the pointer left it to its layout slot
function settle(node) {
  const from = node.style.transform || 'translate3d(0, 0, 0) scale(' + LIFT + ')';
  const a = node.animate(
    [{ transform: from }, { transform: 'translate3d(0, 0, 0) scale(1)' }],
    { duration: SLIDE_MS, easing: SLIDE_EASE });
  a.id = 'tab-settle';
  // the live animation is the token: a newer drag clears it, so this glide's
  // late callback can never strip the transform off a drag that started since
  node._settling = a;
  const done = () => {
    if (node._settling !== a) return;
    node._settling = null;
    node.classList.remove('dragging');
    node.style.transform = '';
    node.style.transformOrigin = '';
  };
  a.finished.then(done, done);
  setTimeout(done, SLIDE_MS + 200);   // cancelled / never-resolves fallback
}

function endDrag(commit) {
  const d = dragT;
  if (!d) return;
  dragT = null;
  dragEdge = 0;
  thawPage();
  if (dragRAF) { cancelAnimationFrame(dragRAF); dragRAF = 0; }
  const strip = stripNode(), node = d.node;
  if (d.ghost) { d.ghost.remove(); d.ghost = null; }
  strip.classList.remove('dragging');
  document.body.classList.remove('tab-dragging', 'tab-detach');
  if (!d.active) {                    // never crossed the threshold: a plain click
    node.style.transform = '';
    node.classList.remove('dragging');
    return;
  }
  // only a real page can be torn out; an internal page (newtab, settings) has
  // no window to live in on its own, so it just settles back into the strip
  const url = d.tab.url || (d.tab.webview ? d.tab.webview.src : '');
  if (commit && d.detached && /^https?:/i.test(url)) {
    // stay hidden: the tab is leaving the strip, so it must not flash back into
    // its slot while closeTab saves the scroll position before removing it
    node.classList.remove('dragging');
    node.style.transform = '';
    window.darkblood?.detachTab?.(url);
    // a sleeping tab has no guest for closeTab's unguarded .remove()
    if (d.tab.sleeping) closeSleepingTab(d.tab.id);
    else closeTab(d.tab.id);
    return;
  }
  node.style.visibility = '';         // back in the strip for the settle glide
  if (commit) {
    // DOM order is the truth now; pinned nodes already sit at the front
    const dom = [...strip.querySelectorAll('.tab')]
      .map((n) => tabs.find((t) => t.el === n)).filter(Boolean);
    const next = [...tabs.filter((t) => t.pinned), ...dom.filter((t) => !t.pinned)];
    if (next.length === tabs.length) {
      tabs.length = 0;
      tabs.push(...next);
    }
    scheduleSave();
    renderTabs();
  } else {
    // Esc / pointercancel: restore the starting order. Re-inserting moves the
    // dragged node's layout box, so add the same delta to its translate first —
    // it then glides home from where the pointer left it instead of teleporting.
    const vis0 = node.getBoundingClientRect().left;
    const byId = new Map(tabs.map((t) => [t.id, t]));
    const restored = d.order0.map((id) => byId.get(id)).filter(Boolean);
    if (restored.length === tabs.length) {
      tabs.length = 0;
      tabs.push(...restored);
    }
    renderTabs();
    node._dx = (node._dx || 0) + (vis0 - node.getBoundingClientRect().left);
    node.style.transform = 'translate3d(' + node._dx + 'px, ' + (node._dy || 0) + 'px, 0) scale(' + LIFT + ')';
  }
  settle(node);
}

// which draggable slot the pointer wants. Each neighbour's midpoint has an 8px
// dead band, and the walk starts from the tab's current slot, so a pointer
// parked exactly on a boundary can never flip a tab back and forth.
function slotForPointer(clientX) {
  const strip = stripNode(), node = dragT.node;
  const px = clientX - strip.getBoundingClientRect().left + strip.scrollLeft;
  const others = [...strip.children].filter((k) => isMovable(k) && k !== node);
  let slot = dragT.slot;
  for (let j = 0; j < others.length; j++) {
    const mid = others[j].offsetLeft + others[j].offsetWidth / 2;
    if (j < slot) {
      if (px < mid - DRAG_HYST) { slot = j; break; }   // back across this one
    } else if (px > mid + DRAG_HYST) {
      slot = j + 1;                                     // forward past it
    }
  }
  return slot;
}

function reorderToSlot(slot) {
  const strip = stripNode(), node = dragT.node;
  const others = [...strip.children].filter((k) => isMovable(k) && k !== node);
  const ref = slot < others.length ? others[slot] : null;
  if (ref === node.nextElementSibling || (!ref && node === strip.lastElementChild)) return;
  slideNeighbours(() => strip.insertBefore(node, ref));
}

// FLIP for every tab but the dragged one: measure where each neighbour is
// *visually* now (in-flight slides included), re-insert, then animate from that
// point to its new slot. Interrupting a slide mid-air picks up where it was, so
// crossing back and forth never snaps.
function slideNeighbours(mutate) {
  const strip = stripNode(), node = dragT.node;
  const kids = [...strip.children].filter((k) => isTab(k) && k !== node);
  const before = new Map();
  for (const k of kids) before.set(k, k.getBoundingClientRect().left);
  for (const k of kids) for (const a of k.getAnimations()) if (a.id === 'tab-slide') a.cancel();
  mutate();
  for (const k of kids) {
    const dx = before.get(k) - k.getBoundingClientRect().left;
    if (Math.abs(dx) <= 0.5) continue;
    const a = k.animate(
      [{ transform: 'translateX(' + dx + 'px)' }, { transform: 'none' }],
      { duration: SLIDE_MS, easing: SLIDE_EASE });
    a.id = 'tab-slide';
  }
}

// keep the grabbed tab glued to the pointer: its visual left is clientX -
// grabDX in viewport space, with the strip's scroll folded in, so edge-scrolling
// never drags it sideways. The transform is written in the same task as any
// layout change, so no frame can show the two disagreeing.
function dragFollow(clientX, clientY) {
  const d = dragT;
  if (!d) return;
  const strip = stripNode(), node = d.node;
  const sr = strip.getBoundingClientRect();

  // tear-out cue: pointer well below the strip means "drop = new window"
  const detached = clientY > sr.bottom + DETACH_PX;
  if (detached !== d.detached) {
    d.detached = detached;
    document.body.classList.toggle('tab-detach', detached);
    if (detached) dragEdge = 0;
  }
  if (!detached) {
    const slot = slotForPointer(clientX);
    if (slot !== d.slot) { d.slot = slot; reorderToSlot(slot); }
  }
  // measure after a possible reorder, then write transform once — no transition
  const layoutLeft = sr.left + node.offsetLeft - strip.scrollLeft;
  node._dx = (clientX - d.grabDX) - layoutLeft;
  node._dy = clientY - d.startY;
  node.style.transform = 'translate3d(' + node._dx + 'px, ' + node._dy + 'px, 0) scale(' + LIFT + ')';
  // the ghost is positioned straight from the pointer, so it can never drift
  // with a reorder or an edge scroll: its grab point is always under the cursor
  if (d.ghost) {
    d.ghost.style.transform = 'translate3d(' + (clientX - d.grabDX) + 'px, ' +
      (clientY - d.grabDY) + 'px, 0) scale(' + LIFT + ')';
  }
}

// overflowed strip: scroll while the pointer is parked on an edge, even if the
// mouse is not moving. Re-applying the transform from the last pointer position
// keeps the dragged tab nailed to the cursor while tabs slide underneath it.
function dragScrollTick() {
  dragRAF = 0;
  const d = dragT;
  if (!d?.active || d.detached) return;
  const strip = stripNode();
  const max = d.maxScroll;
  if (max > 0 && dragEdge) {
    const before = strip.scrollLeft;
    strip.scrollLeft = Math.max(0, Math.min(max, before + dragEdge * 14));
    if (strip.scrollLeft !== before) dragFollow(d.x, d.y);
    dragRAF = requestAnimationFrame(dragScrollTick);
  }
}

window.addEventListener('pointermove', (e) => {
  if (!dragT) return;
  // the button came up without a pointerup reaching us (released outside the
  // app): drop the tab where it is instead of leaving a ghost glued on
  if (e.buttons === 0) { endDrag(true); return; }
  // a reorder re-inserts the node, which drops its capture; take it straight
  // back so a drag can still leave the strip and reach the page area
  if (!dragT.node.hasPointerCapture?.(dragT.pointerId)) {
    try { dragT.node.setPointerCapture(dragT.pointerId); } catch {}
  }
  if (!dragT.active) {
    if (e.pointerId !== dragT.pointerId) return;
    if (Math.hypot(e.clientX - dragT.startX, e.clientY - dragT.startY) < DRAG_THRESHOLD) return;
    if (tabs.length < 2) { dragT = null; return; }   // nothing to reorder
    beginDrag();
  }
  dragT.x = e.clientX;
  dragT.y = e.clientY;
  dragFollow(e.clientX, e.clientY);
  const sr = stripNode().getBoundingClientRect();
  const edge = 26;
  dragEdge = dragT.detached ? 0
    : e.clientX < sr.left + edge ? -1 : e.clientX > sr.right - edge ? 1 : 0;
  if (dragEdge && !dragRAF) dragRAF = requestAnimationFrame(dragScrollTick);
});

window.addEventListener('pointerup', (e) => {
  if (dragT && (e.pointerId === dragT.pointerId || !dragT.active)) endDrag(true);
});
window.addEventListener('pointercancel', () => { if (dragT) endDrag(false); });
// NOTE: lostpointercapture is deliberately not a cancel — moving a node inside
// the strip releases capture on every reorder, so it is repaired on the next
// pointermove instead. A drag whose button came up elsewhere is caught by the
// buttons === 0 check above.

// tab already left the data model: collapse + fade its node, then drop it
function retireTab(d) {
  if (d.classList.contains('closing')) return;
  let done = false;
  const fin = () => { if (!done) { done = true; d.remove(); } };
  if (REDUCED.matches) { fin(); return; }
  d.style.width = d.getBoundingClientRect().width + 'px';
  void d.offsetWidth;   // commit the explicit width so the collapse has a start value
  d.classList.add('closing');
  d.addEventListener('transitionend', (e) => { if (e.target === d && e.propertyName === 'width') fin(); });
  setTimeout(fin, 260);   // hard fallback
}

function renderTabs() {
  const el = $('tabs');
  // FLIP: first
  const first = new Map();
  for (const t of tabs) if (t.el?.isConnected) first.set(t, t.el.getBoundingClientRect().left);
  const live = new Set();
  for (const t of tabs) {
    let d = t.el;
    if (!d) d = t.el = buildTabEl(t);
    live.add(d);
    if (!d.isConnected) el.appendChild(d);
    d.classList.toggle('active', t.id === active);
    d.classList.toggle('pinned', !!t.pinned);
    const title = d.querySelector('.title');
    if (title.textContent !== t.title) title.textContent = t.title;
    if (d._fav !== (t.favicon || '')) {
      d._fav = t.favicon || '';
      let fav;
      if (d._fav) { fav = document.createElement('img'); fav.className = 'favicon'; fav.src = d._fav; }
      else { fav = new DOMParser().parseFromString(FAV_SVG, 'text/html').body.firstChild; }
      d.querySelector('.favicon').replaceWith(fav);
    }
    // persistent speaker mark for a tab that is making sound; the toast that
    // announced it is transient. Pinned tabs are too narrow to carry it.
    let aud = d.querySelector('.tab-audio');
    if (t.audio && !t.pinned) {
      if (!aud) {
        aud = document.createElement('span');
        aud.className = 'tab-audio';
        aud.textContent = '♪';
        aud.style.cssText = 'flex:0 0 auto;color:var(--red);font-size:11px;line-height:1;';
        d.querySelector('.close').before(aud);
      }
    } else if (aud) {
      aud.remove();
    }
  }
  // a live drag owns the DOM order until the drop commits it
  if (dragT?.active) return;
  // DOM order must follow the data model (nodes are persistent, so appendChild alone never reorders)
  let ref = el.firstElementChild;
  for (const t of tabs) {
    while (ref && !live.has(ref)) ref = ref.nextElementSibling;   // skip closing leftovers
    if (ref === t.el) ref = ref.nextElementSibling;
    else el.insertBefore(t.el, ref);
  }
  for (const c of [...el.children]) if (!live.has(c)) retireTab(c);
  // re-inserting a node releases its pointer capture; without this a drag that
  // starts on a press which re-ordered the strip dies at the page boundary
  if (dragT && !dragT.active) { try { dragT.node.setPointerCapture(dragT.pointerId); } catch {} }
  // FLIP: last, invert, play
  if (REDUCED.matches || dragT) return;   // the dragged node owns its own transform
  for (const [t, left] of first) {
    if (t === dragT?.tab || t.el.classList.contains('dragging') || t.el._settling) continue;
    const dx = left - t.el.getBoundingClientRect().left;
    if (Math.abs(dx) > 0.5) {
      t.el.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }],
        { duration: 160, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  }
}

// ---------- tab strip context menu ----------
const closedTabs = [];   // last 10 user-closed tabs, reopened at their old index

function tabMenuInfo(tab) {
  const i = tabs.indexOf(tab);
  let muted = !!tab.muted;
  try { if (tab.webview) muted = tab.webview.isAudioMuted(); } catch {}
  return {
    source: 'tab', id: tab.id, index: i,
    url: tab.url || (tab.webview ? tab.webview.src : ''),
    title: tab.title, muted, pinned: !!tab.pinned,
    otherCount: tabs.length - 1,
    // closing "to the right" must never take a pinned tab with it
    rightCount: tabs.slice(i + 1).filter((t) => !t.pinned).length,
    canReopen: closedTabs.length > 0
  };
}

function requestClose(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i === -1) return;
  const t = tabs[i];
  const url = t.url || (t.webview ? t.webview.src : '');
  if (url && !isInternalUrl(url)) {
    closedTabs.push({ url, title: t.title, index: i, pinned: !!t.pinned });
    if (closedTabs.length > 10) closedTabs.shift();
  }
  if (t.sleeping) { closeSleepingTab(id); return; }
  closeTab(id);
}

function reopenClosed() {
  const c = closedTabs.pop();
  if (!c) return;
  createTab(c.url, {
    index: Math.min(c.index, tabs.length), pinned: c.pinned, title: c.title
  });
}

function togglePin(tab) {
  if (!tab) return;
  tab.pinned = !tab.pinned;
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  tabs.splice(tab.pinned ? tabs.filter((t) => t.pinned).length : tabs.length, 0, tab);
  renderTabs();
  scheduleSave();
}

async function closeMany(list) {
  for (const t of [...list]) {
    requestClose(t.id);
    await new Promise((r) => setTimeout(r, 30));   // let activate/save settle
  }
}

window.darkblood?.onCtxAction?.((a) => {
  const tab = tabs.find((t) => t.id === a.id);
  switch (a.action) {
    case 'new-tab': createTab(); break;
    case 'new-tab-url':
      if (a.url) createTab(a.url, { background: !!a.background });
      break;
    case 'duplicate':
      if (tab) createTab(tab.url || (tab.webview ? tab.webview.src : NEW_TAB), {
        index: tabs.indexOf(tab) + 1, title: tab.title
      });
      break;
    case 'reload': tab?.webview?.reload(); break;
    case 'mute':
      if (tab) {
        let muted = !!tab.muted;
        try { if (tab.webview) muted = tab.webview.isAudioMuted(); } catch {}
        tab.muted = !muted;
        try { tab.webview?.setAudioMuted(tab.muted); } catch {}
      }
      break;
    case 'bookmark': if (tab) bookmarkTab(tab); break;
    case 'pin': togglePin(tab); break;
    case 'close': requestClose(a.id); break;
    case 'close-others': closeMany(tabs.filter((t) => t.id !== a.id)); break;
    case 'close-right': closeMany(tabs.slice(tabs.indexOf(tab) + 1).filter((t) => !t.pinned)); break;
    case 'reopen': reopenClosed(); break;
    case 'screenshot': openShotMenu(); break;
    case 'page-notes': sendPageToNotes(); break;
    case 'page-ai': askPageFromMenu(); break;
  }
});

// <webview> has no navigationHistory in Electron 45 — only the deprecated
// canGoBack()/goBack() wrappers — so the host cannot read the guest's history
// itself. Main answers with the real NavigationHistory and pushes every change,
// which is also what re-enables Forward after a Back.
const navWcId = (t) => {
  try { return t && t.webview ? t.webview.getWebContentsId() : 0; } catch { return 0; }
};

function setNavState(canBack, canFwd) {
  $('btn-back').disabled = !canBack;
  $('btn-forward').disabled = !canFwd;
}

function updateNav() {
  const t = tabs.find((x) => x.id === active);
  if (!t) return;
  const wcId = navWcId(t);
  if (!wcId) { setNavState(false, false); return; }
  window.darkblood?.navState?.(wcId).then((s) => {
    // async answer: drop it if the active tab or its guest changed meanwhile
    if (!s || tabs.find((x) => x.id === active) !== t || navWcId(t) !== wcId) return;
    setNavState(s.canGoBack, s.canGoForward);
  }).catch(() => {});
}

function navStep(dir) {
  const wcId = navWcId(tabs.find((x) => x.id === active));
  if (wcId) window.darkblood?.navGo?.(wcId, dir);
}

// main pushes after did-navigate / did-navigate-in-page, including the one our
// own goBack()/goForward() caused
window.darkblood?.onNavState?.((s) => {
  const t = tabs.find((x) => x.id === active);
  if (!t || !s || navWcId(t) !== s.wcId) return;
  setNavState(s.canGoBack, s.canGoForward);
});

/* ---------- navigation ---------- */

const isUrl = (s) =>
  /^https?:\/\//.test(s) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s) || s.startsWith('localhost');
// Only these schemes go to the page as typed. chrome:, file:, javascript:,
// data: and every other scheme are refused instead of becoming a search.
const SCHEME_INPUT = /^([a-z][a-z0-9+.-]*):/i;
const PAGE_SCHEMES = new Set(['chrome-extension', 'about', 'devtools']);
const isUserScriptUrl = (u) => {
  try {
    const x = new URL(u);
    return /^https?:$/.test(x.protocol) && /\.user\.js$/i.test(x.pathname);
  } catch { return false; }
};

async function navigate(input) {
  const t = tabs.find((x) => x.id === active);
  if (!t) return;
  const q = input.trim();
  if (!q) return;
  let url = '';
  if (isUrl(q)) {
    url = /^https?:\/\//i.test(q) ? q : 'https://' + q;
  } else {
    const m = SCHEME_INPUT.exec(q);
    if (!m) {
      url = searchUrlFor(q);
    } else {
      const scheme = m[1].toLowerCase();
      if (scheme === 'http' || scheme === 'https') {
        url = q;
      } else if (!PAGE_SCHEMES.has(scheme)) {
        omniNotice('That address is not allowed');
        return;
      } else if (scheme === 'chrome-extension') {
        if (PRIVATE) { omniNotice('Extensions are off in private windows'); return; }
        let id = '';
        try { id = new URL(q).hostname; } catch {}
        let installed = false;
        try { installed = !!id && !!(await window.darkblood?.extensionInstalled?.(id)); } catch {}
        if (!installed) { omniNotice('No extension with that id'); return; }
        url = q;
      } else {
        url = q;
      }
    }
  }
  if (isUserScriptUrl(url)) { await offerUserscript(url); return; }
  if (t.webview) await saveScroll(t.webview);   // remember reading position first
  t.webview.loadURL(url);
  t.webview.focus();
}

/* ---------- wiring ---------- */

$('btn-new-tab').addEventListener('click', () => createTab());
$('btn-scripts').addEventListener('click', () => createTab(SCRIPTS_URL));
$('btn-settings').addEventListener('click', () => createTab(PRIVATE ? SETTINGS_URL + '?private=1' : SETTINGS_URL));
$('btn-history')?.addEventListener('click', (e) => togglePop('history', e.currentTarget));
$('btn-side-ai').addEventListener('click', () => toggleSide('ai'));
$('btn-side-bookmarks').addEventListener('click', (e) => togglePop('bookmarks', e.currentTarget));
$('btn-notes').addEventListener('click', () => toggleSide('notes'));
$('btn-side-history').addEventListener('click', (e) => togglePop('history', e.currentTarget));
$('btn-side-downloads').addEventListener('click', (e) => togglePop('downloads', e.currentTarget));
$('side-close').addEventListener('click', closeSide);

// the floating panel's own controls
$('pop-close').addEventListener('click', closePop);
$('pop-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-pop]');
  if (b) showPop(b.dataset.pop, b);
});
// clicking the page (a guest) never reaches this window, so main reports guest
// focus; a guest that is not one of the panel's pages means "outside"
window.darkblood?.onGuestFocus?.((wcId) => {
  if (!popOpen || document.body.classList.contains('fullscreen')) return;
  for (const tool of POP_TOOLS) {
    const wv = sideViews.get(tool);
    try { if (wv && wv.getWebContentsId() === Number(wcId)) return; } catch {}
  }
  closePop();
});
document.addEventListener('pointerdown', (e) => {
  if ($('pop-panel').hidden) return;
  if ($('pop-panel').contains(e.target)) return;
  // these buttons toggle the panel themselves; closing first would reopen it
  if (e.target.closest && (e.target.closest('#side-rail button') || e.target.closest('#btn-history'))) return;
  closePop();
}, true);

// drag the bottom-right corner; the size is remembered for the next opening
$('pop-grip').addEventListener('pointerdown', (e) => {
  const grip = e.currentTarget, panel = $('pop-panel');
  const sx = e.clientX, sy = e.clientY, sw = panel.offsetWidth, sh = panel.offsetHeight;
  grip.setPointerCapture(e.pointerId);
  document.body.classList.add('pop-resizing');
  const move = (ev) => {
    panel.style.width = popClamp(sw + ev.clientX - sx, 360, Math.min(560, innerWidth - 16)) + 'px';
  };
  const end = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', end);
    grip.removeEventListener('pointercancel', end);
    document.body.classList.remove('pop-resizing');
    if (!panel.hidden) {
      localStorage.setItem('pop-size', JSON.stringify({ w: panel.offsetWidth, h: panel.offsetHeight }));
    }
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
});

// drag the panel's right edge to resize it; pointer capture keeps the drag
// alive even when the cursor crosses the page's webview
$('side-grip').addEventListener('pointerdown', e => {
  const grip = e.currentTarget, panel = $('side-panel');
  const startX = e.clientX, startW = panel.offsetWidth;
  grip.setPointerCapture(e.pointerId);
  document.body.classList.add('side-resizing');
  const move = ev => {
    const w = Math.min(notesMaxWidth(), Math.max(240, startW + ev.clientX - startX));
    panel.style.width = w + 'px';
  };
  const end = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', end);
    grip.removeEventListener('pointercancel', end);
    document.body.classList.remove('side-resizing');
    localStorage.setItem('side-width', $('side-panel').offsetWidth);
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
});
$('btn-back').addEventListener('click', () => navStep('back'));
$('btn-forward').addEventListener('click', () => navStep('forward'));
$('btn-reload').addEventListener('click', () => tabs.find((x) => x.id === active)?.webview.reload());
$('win-min').addEventListener('click', () => window.darkblood.win('minimize'));
$('win-max').addEventListener('click', () => window.darkblood.win('maximize'));
$('win-close').addEventListener('click', () => window.darkblood.win('close'));

$('url').addEventListener('keydown', (e) => {
  const real = omniItems.length && !omniItems[0].notice;
  // The dimmed rest of the best row is accepted here. It is only painted, so
  // Tab, Right and Escape are the only keys this path consumes.
  if (inlineFill && caretAtEnd()) {
    if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); acceptFill(); return; }
    if (e.key === 'ArrowRight' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault(); acceptFill(); return;
    }
    if (e.key === 'Escape') { e.preventDefault(); dropFill(true); return; }
  }
  if (omni.classList.contains('open') && real) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      omniSel = omniSel < 0 ? 0 : (omniSel + 1) % omniItems.length;
      renderOmni();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      omniSel = omniSel < 0 ? omniItems.length - 1 : (omniSel - 1 + omniItems.length) % omniItems.length;
      renderOmni();
      return;
    }
    if (e.key === 'Enter' && omniSel >= 0) { e.preventDefault(); pick(omniItems[omniSel]); return; }
  }
  if (e.key === 'Enter') {
    const typed = $('url').value;
    const destination = acceptedSiteFill?.text === typed ? acceptedSiteFill.url : typed;
    acceptedSiteFill = null;
    omniGen++; omniItems = []; hideOmni(); navigate(destination);
  }
  if (e.key === 'Escape') {
    // closing the list must not throw the keyboard back into the page: the
    // user is still editing the address he typed
    if (omni.classList.contains('open')) { e.preventDefault(); hideOmni(); $('url').focus(); return; }
    hideOmni();
    $('url').blur();
    tabs.find((x) => x.id === active)?.webview.focus();
  }
});
$('url').addEventListener('focus', () => {
  acceptedSiteFill = null;
  fillOff = false;
  $('url').select();
  // An empty address has nothing to filter against, so show what was visited
  // recently. A real URL stays quiet until the user types over the selection.
  if (!$('url').value.trim()) {
    const gen = ++omniGen;
    askOmni('', gen);
  }
});

function runShortcut(act) {
  if (act === 't') createTab();
  else if (act === 'w') requestClose(active);
  else if (act === 'l') $('url').focus();
  else if (act === 'r') tabs.find((x) => x.id === active)?.webview.reload();
  else if (act === 'd') toggleBookmark();
  else if (act === 'shift+n') window.darkblood.newPrivateWindow();
  else if (act === 'shift+m') {
    // main checks the Settings switch and says so in a toast when it is off
    const t = tabs.find((x) => x.id === active);
    window.darkblood?.mpvOpen?.(navWcId(t))?.catch?.(() => {});
  }
  else if (act === 'shift+s') openShotMenu();
  else if (act === 'escape') {
    // a page's own key stream (main forwards Escape from a guest)
    if (!$('shot-menu').hidden) closeShotMenu();
    closePop();
  }
  else if (act === 'shift+a') toggleTabSearch();
  else if (act === 'f') openFind();
  else if (act === 'zoom-in' || act === 'zoom-out' || act === 'zoom-reset') {
    window.darkblood.tabZoom(active, act);
  }
  else if (act === 'shift+b') {
    const v = localStorage.getItem('bmbar-hidden') === '1' ? '0' : '1';
    localStorage.setItem('bmbar-hidden', v);
    renderBookmarkBar();
  }
  else if (act === 'back') navStep('back');
  else if (act === 'forward') navStep('forward');
}

window.addEventListener('keydown', (e) => {
  // Escape closes the host overlays before it reaches the tab drag
  if (e.key === 'Escape' && !$('us-install').hidden) {
    e.preventDefault(); closeUserscript(); return;
  }
  if (e.key === 'Escape' && !$('page-menu').hidden) {
    e.preventDefault(); closePageMenu(); return;
  }
  if (e.key === 'Escape' && !$('shot-menu').hidden) {
    e.preventDefault(); closeShotMenu(); return;
  }
  if (e.key === 'Escape' && !$('pop-panel').hidden) {
    e.preventDefault(); closePop(); return;
  }
  if (e.key === 'Escape' && !$('tab-search').hidden) {
    e.preventDefault(); closeTabSearch(); return;
  }
  // Escape abandons a live tab drag and puts the original order back
  if (e.key === 'Escape' && dragT) {
    e.preventDefault();
    e.stopPropagation();
    endDrag(false);
    return;
  }
  const mod = e.ctrlKey && !e.altKey && !e.metaKey;
  const k = e.key.toLowerCase();
  let act = '';
  if (mod && (k === '+' || k === '=')) act = 'zoom-in';
  else if (mod && k === '-') act = 'zoom-out';
  else if (mod && !e.shiftKey && k === '0') act = 'zoom-reset';
  else if (mod && !e.shiftKey && k.length === 1 && 'twlrdf'.includes(k)) act = k;
  else if (mod && e.shiftKey && k === 'a') act = 'shift+a';
  else if (mod && e.shiftKey && k === 'b') act = 'shift+b';
  else if (mod && e.shiftKey && k === 'n') act = 'shift+n';
  else if (mod && e.shiftKey && k === 'm') act = 'shift+m';
  else if (mod && e.shiftKey && k === 's') act = 'shift+s';
  else if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.key === 'ArrowLeft') act = 'back';
  else if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.key === 'ArrowRight') act = 'forward';
  if (act) { e.preventDefault(); runShortcut(act); }
  else if (e.key === 'F11') {
    e.preventDefault();
    if (!e.repeat) window.darkblood.win('fullscreen');
  }
});

/* ---------- tab search (Ctrl+Shift+A) ---------- */

let tsItems = [], tsSel = 0;
const tabTitle = (t) => t.title || (t.url && t.url !== NEW_TAB ? t.url : 'New tab');
const tabPlace = (t) => {
  try {
    const u = new URL(t.url);
    return u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '');
  } catch { return t.url || ''; }
};

function renderTabSearch() {
  const q = $('ts-input').value.trim().toLowerCase();
  tsItems = tabs.filter((t) =>
    !q || (tabTitle(t) + ' ' + (t.url || '')).toLowerCase().includes(q));
  if (tsSel >= tsItems.length) tsSel = Math.max(0, tsItems.length - 1);
  const list = $('ts-list');
  list.textContent = '';
  if (!tsItems.length) {
    const d = document.createElement('div');
    d.className = 'ts-empty';
    d.textContent = 'No open tabs match';
    list.append(d);
    return;
  }
  tsItems.forEach((t, i) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ts-row' + (i === tsSel ? ' sel' : '') + (t.id === active ? ' active' : '');
    const title = document.createElement('span');
    title.className = 'ts-title';
    title.textContent = tabTitle(t);
    const url = document.createElement('span');
    url.className = 'ts-url';
    url.textContent = tabPlace(t);
    row.append(title, url);
    row.addEventListener('click', () => pickTabSearch(i));
    row.addEventListener('pointermove', () => {
      if (tsSel === i) return;
      tsSel = i;
      [...list.children].forEach((el, j) => el.classList.toggle('sel', j === i));
    });
    list.append(row);
  });
  list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

function pickTabSearch(i) {
  const t = tsItems[i];
  if (!t) return;
  $('tab-search').hidden = true;
  showPage('tabsearch');
  activate(t.id);
  tabs.find((x) => x.id === active)?.webview?.focus();
}

function openTabSearch() {
  closePageMenu();
  hidePage('tabsearch');
  tsSel = 0;
  $('ts-input').value = '';
  $('tab-search').hidden = false;
  renderTabSearch();
  $('ts-input').focus();
  $('ts-input').select();
}

function closeTabSearch(focus = true) {
  if ($('tab-search').hidden) return;
  $('tab-search').hidden = true;
  showPage('tabsearch');
  if (focus) tabs.find((t) => t.id === active)?.webview?.focus();
}

function toggleTabSearch() {
  if ($('tab-search').hidden) openTabSearch(); else closeTabSearch();
}

$('btn-tab-search').addEventListener('click', toggleTabSearch);
$('ts-input').addEventListener('input', () => { tsSel = 0; renderTabSearch(); });
$('ts-input').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!tsItems.length) return;
    tsSel = (tsSel + (e.key === 'ArrowDown' ? 1 : -1) + tsItems.length) % tsItems.length;
    renderTabSearch();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    pickTabSearch(tsSel);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeTabSearch();
  }
});
$('tab-search').addEventListener('pointerdown', (e) => {
  if (e.target === $('tab-search')) closeTabSearch();
});

/* ---------- one-click userscript install ---------- */

let usPending = null, usLooking = false;
function closeUserscript() {
  if (!usPending) return;
  usPending = null;
  $('us-install').hidden = true;
  showPage('userscript');
}

async function offerUserscript(url) {
  if (usPending || usLooking) return;
  usLooking = true;
  hostToast('Reading userscript…');
  let r;
  try { r = await window.darkblood.usFetch(url); }
  catch { usLooking = false; hostToast('Could not read the userscript'); return; }
  usLooking = false;
  if (!r || r.error) { hostToast(r?.error || 'Could not read the userscript'); return; }
  usPending = r;
  $('us-name').textContent = r.name;
  $('us-desc').textContent = r.description || '';
  $('us-desc').hidden = !r.description;
  $('us-source').textContent = r.url;
  const box = $('us-matches');
  box.textContent = '';
  for (const m of r.matches) {
    const li = document.createElement('li');
    li.textContent = m;
    box.append(li);
  }
  $('us-ok').disabled = false;
  $('us-install').hidden = false;
  hidePage('userscript');
  $('us-ok').focus();
}

$('us-cancel').addEventListener('click', closeUserscript);
$('us-install').addEventListener('pointerdown', (e) => {
  if (e.target === $('us-install')) closeUserscript();
});
$('us-ok').addEventListener('click', async () => {
  const p = usPending;
  if (!p) return;
  $('us-ok').disabled = true;
  try {
    const list = await window.darkblood.usGet();
    const have = Array.isArray(list) ? list : [];
    if (have.some((s) => s && s.id === p.id)) {
      closeUserscript();
      hostToast('That script is already installed');
      return;
    }
    const ok = await window.darkblood.usSave([...have, {
      id: p.id, name: p.name, code: p.code, matches: p.matches, enabled: true
    }]);
    if (!ok) throw new Error('the script could not be saved');
    closeUserscript();
    hostToast('Installed ' + p.name + '. Reload matching pages to run it.');
  } catch (e) {
    $('us-ok').disabled = false;
    hostToast('Install failed: ' + (e?.message || 'unknown error'));
  }
});

/* ---------- host page menu (Notes / AI) ---------- */

function closePageMenu() { $('page-menu').hidden = true; }

function pageMenuButton(menu, label, fn, disabled = false) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.disabled = !!disabled;
  if (!b.disabled) b.addEventListener('click', () => { closePageMenu(); fn(); });
  menu.append(b);
}

function pageMenuSeparator(menu) {
  const d = document.createElement('div');
  d.className = 'pm-sep';
  menu.append(d);
}

function showPageMenu(webview, info) {
  const p = info.params || {};
  const menu = $('page-menu');
  menu.textContent = '';
  const sel = String(p.selectionText || '').trim();
  const shortSel = sel.length > 28 ? sel.slice(0, 28) + '…' : sel;
  let pageUrl = p.pageURL || '';
  try { pageUrl = pageUrl || webview.getURL(); } catch {}
  if (sel) {
    pageMenuButton(menu, 'Copy', () => copyText(sel));
    pageMenuButton(menu, 'Search Google for \u201c' + shortSel + '\u201d', () =>
      createTab('https://www.google.com/search?q=' + encodeURIComponent(sel)));
  } else {
    pageMenuButton(menu, 'Copy page address', () => copyText(pageUrl));
  }
  pageMenuSeparator(menu);
  pageMenuButton(menu, sel ? 'Send selection to Notes' : 'Send page to Notes', () => sendPageToNotes(sel));
  pageMenuButton(menu, sel ? 'Ask AI about selection' : 'Ask AI about page', () => askPageFromMenu(sel));
  pageMenuSeparator(menu);
  let back = false, fwd = false;
  try { back = webview.canGoBack(); fwd = webview.canGoForward(); } catch {}
  pageMenuButton(menu, 'Back', () => { try { webview.goBack(); } catch {} }, !back);
  pageMenuButton(menu, 'Forward', () => { try { webview.goForward(); } catch {} }, !fwd);
  pageMenuButton(menu, 'Reload', () => { try { webview.reload(); } catch {} });
  if (sel) pageMenuButton(menu, 'Copy page address', () => copyText(pageUrl));
  pageMenuSeparator(menu);
  pageMenuButton(menu, 'Screenshot…', () => { closePageMenu(); openShotMenu(); });
  pageMenuSeparator(menu);
  pageMenuButton(menu, 'More actions…', () => window.darkblood?.ctxShow?.(info));
  menu.hidden = false;
  const pad = 8;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  let x = Number(p.x) || 0, y = Number(p.y) || 0;
  if (x + w > innerWidth - pad) x = innerWidth - w - pad;
  if (y + h > innerHeight - pad) y = innerHeight - h - pad;
  menu.style.left = Math.max(pad, x) + 'px';
  menu.style.top = Math.max(pad, y) + 'px';
  menu.focus({ preventScroll: true });
}

$('page-menu').addEventListener('blur', () => setTimeout(() => {
  const m = $('page-menu');
  if (!m.hidden && !m.contains(document.activeElement)) closePageMenu();
}, 0));
window.addEventListener('blur', closePageMenu);

/* ---------- screenshots ---------- */

function openShotMenu() {
  const t = tabs.find((x) => x.id === active);
  if (!t?.webview) { hostToast('Open a web page first'); return; }
  hidePage('shotmenu');
  const m = $('shot-menu');
  m.hidden = false;
  const w = m.offsetWidth || 210;
  m.style.left = Math.max(8, Math.round((innerWidth - w) / 2)) + 'px';
  m.style.top = '96px';
  m.querySelector('button')?.focus();
}

function closeShotMenu() { $('shot-menu').hidden = true; showPage('shotmenu'); }

async function shotSave(mode, rect) {
  const t = tabs.find((x) => x.id === active);
  if (!t?.webview) { hostToast('Open a web page first'); return; }
  let r = null;
  try {
    r = await window.darkblood.shotCapture({ mode, wcId: navWcId(t), rect });
  } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || !r.ok) { hostToast('Screenshot failed: ' + ((r && r.error) || 'unknown error')); return; }
  // the toast is also the way to the folder: paste now, or click to open it
  hostToast((r.partial ? 'Saved the visible part — ' : 'Screenshot saved — ') + r.name,
    () => window.darkblood.shotShow(r.file));
}

// Drag a box over the page. The overlay is in the shell; the rect is converted
// to the guest's own coordinates before it reaches capturePage.
async function shotRegion() {
  const t = tabs.find((x) => x.id === active);
  const wv = t?.webview;
  if (!wv) { hostToast('Open a web page first'); return; }
  // the page view covers the shell, so take a still, hide the view and drag on
  // the still; the rect is then relative to the #views hole
  const hole = $('views').getBoundingClientRect();
  const still = await window.darkblood.tabStill(navWcId(t)).catch(() => null);
  hidePage('shotregion');
  const ov = $('shot-region');
  const sel = $('shot-sel');
  ov.hidden = false;
  sel.hidden = true;
  ov.style.backgroundImage = still && still.ok ? 'url(' + still.dataUrl + ')' : 'none';
  ov.style.backgroundRepeat = 'no-repeat';
  ov.style.backgroundPosition = Math.round(hole.left) + 'px ' + Math.round(hole.top) + 'px';
  ov.style.backgroundSize = Math.round(hole.width) + 'px ' + Math.round(hole.height) + 'px';
  let sx = 0, sy = 0, dragging = false;
  const draw = (e) => {
    const x = Math.min(sx, e.clientX), y = Math.min(sy, e.clientY);
    sel.style.left = x + 'px';
    sel.style.top = y + 'px';
    sel.style.width = Math.abs(e.clientX - sx) + 'px';
    sel.style.height = Math.abs(e.clientY - sy) + 'px';
  };
  const cleanup = () => {
    ov.hidden = true;
    sel.hidden = true;
    ov.style.backgroundImage = '';
    showPage('shotregion');
    ov.removeEventListener('pointerdown', down);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('keydown', esc, true);
  };
  const down = (e) => {
    if (e.button !== 0) { cleanup(); return; }
    dragging = true;
    sx = e.clientX; sy = e.clientY;
    sel.hidden = false;
    draw(e);
    e.preventDefault();
  };
  const move = (e) => { if (dragging) draw(e); };
  const up = (e) => {
    if (!dragging) { cleanup(); return; }
    dragging = false;
    const b = $('views').getBoundingClientRect();
    const left = Math.max(b.left, Math.min(sx, e.clientX));
    const top = Math.max(b.top, Math.min(sy, e.clientY));
    const right = Math.min(b.right, Math.max(sx, e.clientX));
    const bottom = Math.min(b.bottom, Math.max(sy, e.clientY));
    cleanup();
    const rect = { x: left - b.left, y: top - b.top, width: right - left, height: bottom - top };
    if (rect.width < 4 || rect.height < 4) { hostToast('Screenshot cancelled'); return; }
    shotSave('region', rect);
  };
  const esc = (e) => { if (e.key === 'Escape') cleanup(); };
  ov.addEventListener('pointerdown', down);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('keydown', esc, true);
}

$('shot-menu').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-shot]');
  if (!b) return;
  const mode = b.dataset.shot;
  closeShotMenu();
  if (mode === 'region') shotRegion();
  else shotSave(mode);
});
document.addEventListener('pointerdown', (e) => {
  const m = $('shot-menu');
  if (!m.hidden && !m.contains(e.target)) closeShotMenu();
});

async function sendPageToNotes(selection) {
  const page = await readPage();
  if (!page) { hostToast('Open a web page first'); return; }
  const picked = String(selection || page.selection || '').trim();
  const text = picked || String(page.text || '').slice(0, 20000);
  const title = String(page.title || 'Page').slice(0, 200);
  const body = String(page.url || '') + '\n\n' + (picked ? 'Selected text:\n\n' : '') + text;
  const fresh = !sideViews.has('notes');
  const wv = showSide('notes');
  const script = `(async () => {
    for (let i = 0; i < 120 && !cur; i++) await new Promise((r) => setTimeout(r, 50));
    newNote();
    cur.title = ${JSON.stringify(title)};
    cur.body = ${JSON.stringify(body)};
    titleEl.value = cur.title;
    rebuildEditor();
    save();
  })()`;
  const send = () => wv.executeJavaScript(script, false)
    .then(() => hostToast(picked ? 'Selection added to Notes' : 'Page added to Notes'))
    .catch(() => hostToast('Could not add the page to Notes'));
  if (fresh) wv.addEventListener('dom-ready', send, { once: true });
  else send();
}

async function askPageFromMenu(selection) {
  const page = await readPage();
  if (!page) { hostToast('Open a web page first'); return; }
  if (selection) page.selection = selection;
  $('ai-q').value = page.selection ? 'Explain this selection.' : 'Summarize this page.';
  askAboutPage(page).catch(() => hostToast('Could not open the AI panel'));
}

if (window.darkblood?.onNewTab) window.darkblood.onNewTab((url) => createTab(url));
else console.error('preload API missing — window.darkblood is undefined');
window.darkblood?.shieldsState && refreshShield();

// Shell shortcuts pressed while a web page had focus (main forwards them from the guest)
window.darkblood?.onShortcut?.(runShortcut);

window.darkblood?.onFullscreen?.((on) => {
  const changed = document.body.classList.contains('fullscreen') !== !!on;
  document.body.classList.toggle('fullscreen', !!on);
  if (on && changed) {
    hideOmni();
    $('url').blur();
    // The chrome is gone, so it must not keep the keyboard: the page takes
    // Space, the arrows and Escape, which a focused hidden control would eat.
    const t = tabs.find((x) => x.id === active);
    if (t?.webview) { try { t.webview.focus(); } catch {} }
  }
  // The hole changes size with the class even when the window itself did not
  // resize. Resize the native view now so it cannot cover the restored bars
  // while the compositor settles. Later window notifications remeasure it.
  reportBounds(true);
});

window.darkblood?.onPermissionRequest?.((req) => permissionRequest(req));
window.darkblood?.onPermissionCancel?.((id) => permissionCancel(id));

// ---------- SponsorBlock: skip sponsored segments in videos ----------

const getVideoId = (url) => (url.match(/(?:\?|&)v=([-\w]{11})/)
  || url.match(/youtu\.be\/([-\w]{11})/)
  || url.match(/shorts\/([-\w]{11})/))?.[1];

async function loadSponsorBlock(tab) {
  if (!window.darkblood?.sbSegments) return;
  const id = getVideoId(tab.url || '');
  if (!id || tab.sbVideo === id) return;
  tab.sbVideo = id;
  const segs = await window.darkblood.sbSegments(id);
  // the fetch outlived the navigation it was for: that page is gone and its
  // document would take the segments with it
  if (getVideoId(tab.url || '') !== id) return;
  tab.sbSegs = segs;
  pushSegments(tab);
}

// re-apply the segments for this tab to whatever document is current
async function pushSegments(tab) {
  if (!tab.webview || !Array.isArray(tab.sbSegs)) return;
  try {
    await tab.webview.executeJavaScript(
      'window.__sbSegs = ' + JSON.stringify(tab.sbSegs) + ';', true);
  } catch {}
}

// page hooks live in hooks.js so native popup windows (main.js) get the same
// identity surface as these guest webviews
const { UA_HOOK, CHROMEISH_HOOK, PASSKEY_HOOK, appPage, relayBatch } = window.DB_HOOKS;

async function injectPasskeyHook(webview) {
  let host = '';
  try { host = new URL(webview.getURL()).hostname; } catch { return; }
  let map = {};
  try { map = (await window.darkblood?.passkeyMap?.(host)) || {}; } catch { return; }
  try { await webview.executeJavaScript(PASSKEY_HOOK(JSON.stringify(map)), false); } catch {}
}

// one-time hook inside the guest page: watches the <video> element and seeks
// past any loaded segment; SPA navigation just swaps window.__sbSegs
const SB_HOOK = (cosmetics) => `(() => {
  if (window.__sbInstalled) return;
  window.__sbInstalled = true;
  // ads served through the same pipe as the content (the network engine can't
  // separate them): hide the container outright. Every selector below is a
  // container that only ever holds an ad-labelled slot — checked against the
  // live page — so hiding it cannot take real content with it.
  const KILL = [
    { host: /(^|\\.)youtube\\.com$/, css: '#masthead-ad,#player-ads,ytd-display-ad-renderer,ytd-ad-slot-renderer,ytd-in-feed-ad-layout-renderer,ytd-search-pyv-renderer,ytd-banner-promo-renderer,ytd-statement-banner-renderer,ytd-promoted-sparkles-text-search-renderer,ytd-promoted-sparkles-web-renderer,ytd-video-masthead-ad-v3-renderer,ytd-mealbar-promo-renderer,ytd-rich-item-renderer:has(> #content > ytd-ad-slot-renderer),ytd-rich-item-renderer:has(> ytd-ad-slot-renderer) { display: none !important; }' },
    // sponsored results ship inside the results list itself, marked [data-text-ad]
    { host: /(^|\\.)google\\.[a-z.]{2,}$/, css: '#tads,#tadsb,#bottomads,[data-text-ad] { display: none !important; }' },
    // promoted posts are labelled 'Advertisement:' by reddit itself
    { host: /(^|\\.)reddit\\.com$/, css: 'shreddit-ad-post,shreddit-sidebar-ad { display: none !important; }' },
    // an ad slot the engine already emptied still reserves its own height:
    // collapse only the empty ones, so a slot that does get filled stays put
    { host: /(^|\\.)theguardian\\.com$/, css: '.ad-slot:empty { display: none !important; }' }
  ];
  const kill = ${cosmetics ? 'true' : 'false'} && KILL.find((k) => k.host.test(location.hostname));
  if (kill && !document.getElementById('db-ad-style')) {
    const st = document.createElement('style');
    st.id = 'db-ad-style';
    st.textContent = kill.css;
    document.documentElement.appendChild(st);
  }
  setInterval(() => {
    // youtube in-stream ads: network blocking can't always separate ad video
    // from content video, so force-finish the ad + hit the skip button
    const player = document.getElementById('movie_player');
    const adShowing = player && player.classList.contains('ad-showing');
    if (adShowing) {
      const av = document.querySelector('video');
      if (av) {
        if (!window.__dbAdRate) {
          window.__dbAdRate = av.playbackRate;
          window.__dbAdMuted = av.muted;   // restore the user's mute state too
          try { av.muted = true; } catch {}
          try { av.playbackRate = 16; } catch {}
        }
        try { if (av.duration && isFinite(av.duration)) av.currentTime = Math.max(0, av.duration - 0.4); } catch {}
        try { av.currentTime = av.currentTime + 30; } catch {}
      }
      const skip = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button, .ytp-ad-skip-button-container button')
        || [...document.querySelectorAll('button')].find((b) => b.offsetParent && /^skip/i.test((b.textContent || '').trim()));
      skip && skip.click();
      document.querySelectorAll('.ytp-ad-overlay-close-button').forEach((b) => b.click());
      return;
    }
    // ad over: undo our rate/mute hacks on the content video
    if (window.__dbAdRate) {
      const av = document.querySelector('video');
      if (av) {
        try { av.playbackRate = window.__dbAdRate; av.muted = !!window.__dbAdMuted; } catch {}
      }
      window.__dbAdRate = null;
      window.__dbAdMuted = null;
    }
    const segs = window.__sbSegs || [];
    const v = document.querySelector('video');
    if (!v || !segs.length) return;
    for (const s of segs) {
      if (v.currentTime >= s.start && v.currentTime < s.end - 0.05) {
        // at most one seek per second per segment: a page that refuses the
        // seek (live streams) used to re-fire this every 300ms forever
        window.__sbLast = window.__sbLast || {};
        const key = s.start + ':' + s.end;
        if (window.__sbLast[key] && Date.now() - window.__sbLast[key] < 1000) break;
        window.__sbLast[key] = Date.now();
        v.currentTime = s.end;
        break;
      }
    }
  }, 300);
})();`;

// one injection point for the ad hook. Cosmetics follow the per-site shield
// toggle, so turning shields off now actually shows the site's own ads again
// (the SponsorBlock skipper is not a shield feature and keeps running).
async function injectAdHook(webview) {
  let on = true;
  try {
    const u = webview.getURL();
    if (u && !u.startsWith('file://')) on = await window.darkblood.shieldsState(u);
  } catch {}
  try { await webview.executeJavaScript(SB_HOOK(!!on), true); } catch {}
}

/* ---------- settings ---------- */

const SETTINGS_URL = new URL('settings.html', window.location.href).href;
const HISTORY_URL = new URL('history.html', window.location.href).href;
const NOTES_URL = new URL('notes.html', window.location.href).href;
const DOWNLOADS_URL = new URL('downloads.html', window.location.href).href;
const BOOKMARKS_URL = new URL('bookmarks.html', window.location.href).href;

// the left rail: each button shows one internal page in the panel. A page is
// created on first use and then kept, so switching away and back keeps its
// scroll position (and, for Notes, the text that was not saved yet).
const SIDE_TOOLS = {
  notes:     { title: 'Notes',     url: NOTES_URL },
  bookmarks: { title: 'Bookmarks', url: BOOKMARKS_URL },
  history:   { title: 'History',   url: HISTORY_URL },
  downloads: { title: 'Downloads', url: DOWNLOADS_URL },
  // the AI tool loads a public chat site, not a dbapp page (see aiHome)
  ai:        { title: 'AI chat',   url: '' }
};
// Downloads, History and Bookmarks open in a small floating panel over the
// page; Notes and AI keep the wider docked panel.
const POP_TOOLS = ['downloads', 'history', 'bookmarks'];
const POP_DEFAULT = { w: 400, h: 520 };
const sideViews = new Map();
let sideOpen = '';
let popOpen = '';

function sideWebview(name, url) {
  const kept = sideViews.get(name);
  if (kept) {
    if (url) sideGo(kept, url);
    return kept;
  }
  const wv = document.createElement('webview');
  wv.partition = PARTITION;   // same store as the tabs
  wv.classList.add('hidden');
  if (name === 'ai') {
    // sign-in popups (Google, X) must be allowed here as they are in a tab
    wv.setAttribute('allowpopups', '');
    wv.src = url || aiHome();
  } else {
    wv.src = url || SIDE_TOOLS[name].url;
  }
  (POP_TOOLS.includes(name) ? $('pop-body') : $('side-body')).appendChild(wv);
  sideViews.set(name, wv);
  // these pages have no preload, so their privileged calls go through the same
  // relay the tab versions use (see attachPageRelay)
  if (name === 'notes') startNotesPump(wv);
  else if (name !== 'ai') wv.addEventListener('dom-ready', () => attachPageRelay(wv, name, SIDE_TOOLS[name].url));
  return wv;
}

// navigate a webview whose guest may not be attached yet (loadURL throws then)
function sideGo(wv, url) {
  try { wv.loadURL(url); } catch { wv.src = url; }
}

// ask a kept tool page to reread its data; History and Downloads opt in with
// __dbRefresh. Never run page-defined code on the public AI site.
function refreshSide(name) {
  if (name === 'ai' || (sideOpen !== name && popOpen !== name)) return;
  const wv = sideViews.get(name);
  if (!wv) return;
  try { wv.executeJavaScript('window.__dbRefresh && window.__dbRefresh()', false).catch(() => {}); } catch {}
}

function showSide(name, url) {
  if (!SIDE_TOOLS[name]) return null;
  closePop();   // only one panel at a time
  // unhide first: a webview that is created inside a display:none panel does
  // not attach its guest until the panel is shown
  $('side-panel').hidden = false;
  for (const [tool, wv] of sideViews) wv.classList.toggle('hidden', tool !== name);
  const wv = sideWebview(name, url);
  wv.classList.remove('hidden');
  sideOpen = name;
  // a kept tool may have loaded while it was hidden; reread its data now
  refreshSide(name);
  $('side-title').textContent = SIDE_TOOLS[name].title;
  $('ai-ask').hidden = name !== 'ai';
  for (const btn of document.querySelectorAll('#side-rail button')) {
    btn.classList.toggle('on', btn.dataset.tool === name);
  }
  localStorage.setItem('side-tool', name);
  return wv;
}

function closeSide() {
  $('side-panel').hidden = true;
  $('ai-ask').hidden = true;
  sideOpen = '';
  for (const btn of document.querySelectorAll('#side-rail button')) btn.classList.remove('on');
  localStorage.setItem('side-tool', '');
}

function toggleSide(name) {
  if (sideOpen === name) closeSide();
  else showSide(name);
}

/* ---------- floating panel: Downloads / History / Bookmarks ---------- */

const popClamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(n) || 0)));

function savedPopSize() {
  try {
    const s = JSON.parse(localStorage.getItem('pop-size') || '');
    if (s && Number.isFinite(s.w) && Number.isFinite(s.h)) {
      return { w: popClamp(s.w, 360, 560), h: popClamp(s.h, 420, 680) };
    }
  } catch {}
  return { ...POP_DEFAULT };
}

function applyPopSize() {
  const s = savedPopSize();
  // docked: width is remembered, height follows the page column
  $('pop-panel').style.width = s.w + 'px';
}

// keep the rectangle on screen, preferably next to the button that opened it
function placePop(anchor) {
  const p = $('pop-panel');
  const w = p.offsetWidth || POP_DEFAULT.w;
  const h = p.offsetHeight || POP_DEFAULT.h;
  let x = 56, y = 92;
  let r = null;
  try { r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null; } catch {}
  if (r && r.width) { x = Math.round(r.right + 10); y = Math.round(r.top); }
  x = Math.max(8, Math.min(x, innerWidth - w - 8));
  y = Math.max(8, Math.min(y, innerHeight - h - 8));
  p.style.left = x + 'px';
  p.style.top = y + 'px';
}

function showPop(name, anchor) {
  if (!SIDE_TOOLS[name] || !POP_TOOLS.includes(name)) return null;
  // Notes and AI must not stay open behind the floating panel
  $('side-panel').hidden = true;
  $('ai-ask').hidden = true;
  sideOpen = '';
  // the last panel used is the floating one, not the docked page behind it
  localStorage.setItem('side-tool', '');
  const panel = $('pop-panel');
  panel.hidden = false;   // unhide before a new webview is created, so its guest attaches
  applyPopSize();
  for (const [tool, wv] of sideViews) {
    if (POP_TOOLS.includes(tool)) wv.classList.toggle('hidden', tool !== name);
  }
  const wv = sideWebview(name);
  wv.classList.remove('hidden');
  popOpen = name;
  refreshSide(name);
  $('pop-title').textContent = SIDE_TOOLS[name].title;
  for (const b of document.querySelectorAll('#pop-tabs button')) b.classList.toggle('on', b.dataset.pop === name);
  for (const btn of document.querySelectorAll('#side-rail button')) btn.classList.toggle('on', btn.dataset.tool === name);
  localStorage.setItem('pop-tool', name);
  return wv;
}

function closePop() {
  const panel = $('pop-panel');
  if (panel.hidden && !popOpen) return;
  panel.hidden = true;
  popOpen = '';
  for (const b of document.querySelectorAll('#pop-tabs button')) b.classList.remove('on');
  for (const btn of document.querySelectorAll('#side-rail button')) {
    if (POP_TOOLS.includes(btn.dataset.tool)) btn.classList.remove('on');
  }
}

function togglePop(name, anchor) {
  if (popOpen === name) closePop();
  else showPop(name, anchor);
}

/* ---------- AI chat panel ---------- */

// A chat site in the side panel, plus Ask about this page: the page's text (or
// just the selection) goes into the prompt and is handed to the site. Claude,
// Perplexity and Grok take a prompt in their address. ChatGPT drops ?q= on a
// signed-out visit (the box stays empty), and DeepSeek has no such hook, so
// both get the prompt typed into their message box instead.
const AI_SITES = {
  chatgpt:    { name: 'ChatGPT',    home: 'https://chatgpt.com/',       url: null },
  claude:     { name: 'Claude',     home: 'https://claude.ai/new',      url: (q) => 'https://claude.ai/new?q=' + q },
  perplexity: { name: 'Perplexity', home: 'https://www.perplexity.ai/', url: (q) => 'https://www.perplexity.ai/search?q=' + q },
  grok:       { name: 'Grok',       home: 'https://grok.com/',          url: (q) => 'https://grok.com/?q=' + q },
  deepseek:   { name: 'DeepSeek',   home: 'https://chat.deepseek.com/', url: null }
};
const aiSite = () => (AI_SITES[prefs.aiSite] ? prefs.aiSite : 'chatgpt');
const aiHome = () => AI_SITES[aiSite()].home;

// a site picked in Settings applies to a panel that is already open
function syncAiPanel() {
  if (sideOpen !== 'ai') return;
  const wv = sideViews.get('ai');
  if (!wv) return;
  let host = '';
  try { host = new URL(wv.getURL()).host; } catch {}
  if (host !== new URL(aiHome()).host) sideGo(wv, aiHome());
}

// what the site will see: the selection when there is one, else the page text
const readPage = () => {
  const t = tabs.find((x) => x.id === active);
  if (!t || !t.webview) return Promise.resolve(null);
  let url = '';
  try { url = t.webview.getURL() || ''; } catch { return Promise.resolve(null); }
  if (!/^https?:/i.test(url)) return Promise.resolve(null);
  return t.webview.executeJavaScript(`(() => {
    const body = document.body ? document.body.innerText : '';
    return {
      url: location.href,
      title: document.title || '',
      selection: window.getSelection ? String(window.getSelection()).trim() : '',
      text: (body || '').replace(/\\n{3,}/g, '\\n\\n').trim()
    };
  })()`, false).then((page) =>
    // a load that failed or was blocked leaves an error page; there is no text
    // to send from it, and the caller must say "open a web page first"
    page && /^https?:/i.test(page.url || '') ? page : null
  ).catch(() => null);
};

const ASK_TEXT_CAP = 4200;

// urlBudget keeps the encoded address inside what a site accepts for a GET;
// Infinity means the prompt is not going into an address (ChatGPT, DeepSeek)
function askPrompt(page, question, urlBudget) {
  const head = 'The user is reading this page in their browser.\n\n' +
    'Title: ' + (page.title || '(no title)') + '\nURL: ' + page.url + '\n\n' +
    (page.selection ? 'The user selected this text on the page' : 'The page text follows') + ':\n';
  const tail = '\n\nQuestion: ' + question;
  let body = (page.selection || page.text || '').trim();
  let cap = Math.min(body.length, ASK_TEXT_CAP);
  if (Number.isFinite(urlBudget)) {
    const room = Math.max(300, urlBudget - encodeURIComponent(head + tail).length - 2);
    while (cap > 0 && encodeURIComponent(body.slice(0, cap)).length > room) cap = Math.floor(cap * 0.8);
  }
  if (cap < body.length) body = body.slice(0, cap).trimEnd() + '\n\n[page text shortened]';
  return head + body + tail;
}

// ChatGPT and DeepSeek get the prompt in their message box. A textarea gets the
// native value setter so the site's framework sees a real edit. Returns
// 'filled', 'wall' (a sign-in page with no box) or 'none'.
function fillComposer(wv, text) {
  const script = `(() => {
    const text = ${JSON.stringify(text)};
    const areas = [...document.querySelectorAll('textarea')]
      .filter((el) => !el.disabled && !el.readOnly && el.getClientRects().length)
      .sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight));
    const area = areas[0];
    if (area) {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(area, text);
      area.dispatchEvent(new Event('input', { bubbles: true }));
      area.focus();
      return true;
    }
    // same rule as the textarea: the box must be on screen, and the largest one
    // wins (a page can keep hidden editors around for its own use)
    const ed = [...document.querySelectorAll('[contenteditable="true"]')]
      .filter((el) => el.getClientRects().length)
      .sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0];
    if (!ed) {
      // no box and a sign-in form (or a sign-in path): stop now, do not retry
      // for ten seconds on a page that can never take the prompt
      if (document.querySelector('input[type="password"]') ||
          /^\\/(sign[_-]?in|log[_-]?in|auth)\\b/i.test(location.pathname)) return 'wall';
      return false;
    }
    ed.focus();
    if (!document.execCommand('insertText', false, text)) {
      // frameworks that ignore execCommand still see a real edit this way
      ed.textContent = text;
      ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
    return true;
  })()`;
  return (async () => {
    // the box renders a moment after the page
    for (let i = 0; i < 20; i++) {
      let r = false;
      try { r = await wv.executeJavaScript(script, false); } catch {}
      if (r === true) return 'filled';
      if (r === 'wall') return 'wall';
      await new Promise((res) => setTimeout(res, 500));
    }
    return 'none';
  })();
}

async function copyText(prompt) {
  // this runs after a page load or a ten-second fill wait, when the click's
  // permission to write the clipboard is gone; the main process needs none
  try {
    if (window.darkblood?.clipWrite) { await window.darkblood.clipWrite(prompt); return true; }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = prompt;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

async function askAboutPage(pageArg) {
  const question = $('ai-q').value.trim();
  if (!question) return;
  const page = pageArg || await readPage();
  if (!page) { hostToast('Open a web page first'); return; }
  const site = AI_SITES[aiSite()];
  const prompt = askPrompt(page, question, site.url ? 7000 : Infinity);
  $('ai-q').value = '';
  if (site.url) {
    showSide('ai', site.url(encodeURIComponent(prompt)));
    return;
  }
  // no address hook: load the site, then fill its box
  const wv = showSide('ai');
  let host = '';
  try { host = new URL(wv.getURL()).host; } catch {}
  // a just-created panel has no address yet and is already loading its home
  // page; fillComposer retries, so waiting here would only stall Ask
  if (host && host !== new URL(site.home).host) {
    await new Promise((resolve) => {
      let done = false, timer = 0;
      const fin = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        wv.removeEventListener('dom-ready', fin);
        resolve();
      };
      wv.addEventListener('dom-ready', fin);
      sideGo(wv, site.home);
      timer = setTimeout(fin, 12000);
    });
  }
  const res = await fillComposer(wv, prompt);
  if (res === 'filled') return;
  const copied = await copyText(prompt);
  if (res === 'wall') {
    hostToast(copied ? 'Sign in on the AI site — prompt copied' : 'Sign in on the AI site, then press Ask again');
  } else {
    hostToast(copied ? 'Prompt copied — paste it into the chat box' : 'Could not fill the chat box');
  }
}

$('ai-ask').addEventListener('submit', (e) => { e.preventDefault(); askAboutPage(); });

// A picture dropped on the Notes panel opens it and goes into the current
// note. Nothing else in the shell accepts a drop.
const isPictureUri = (u) => /^https?:\/\/(\S+\.(png|jpe?g|gif|webp|avif)(\?|$)|i\.pinimg\.com\/)/i.test(u);

function sendPictureToNotes(payload) {
  if (!payload || typeof payload !== 'object') return;
  const files = Array.isArray(payload.files)
    ? payload.files.filter((f) => f && typeof f.data === 'string' && f.data.startsWith('data:image/'))
    : [];
  const html = typeof payload.html === 'string' ? payload.html : '';
  const uri = typeof payload.uri === 'string' ? payload.uri : '';
  if (!files.length && !/<img[\s>]/i.test(html) && !isPictureUri(uri)) return;
  const fresh = !sideViews.has('notes');
  const wv = showSide('notes');
  const send = () => wv.executeJavaScript(
    'window.__dbNotesDrop && window.__dbNotesDrop(' + JSON.stringify({ files, html, uri }) + ')', false).catch(() => {});
  if (fresh) wv.addEventListener('dom-ready', send, { once: true });
  else send();
}

function dropPictureToNotes(dt) {
  const html = dt.getData('text/html');
  const uri = dt.getData('text/uri-list').split('\n').find((l) => l && !l.startsWith('#'))?.trim() || '';
  const files = [...dt.files].filter(f => f.type.startsWith('image/'));
  if (!files.length && !/<img[\s>]/i.test(html) && !isPictureUri(uri)) return;
  Promise.all(files.map(f => new Promise(res => {
    const r = new FileReader();
    r.onload = () => res({ name: f.name, type: f.type, data: r.result });
    r.readAsDataURL(f);
    }))).then(images => sendPictureToNotes({ files: images, html, uri }));
}

// The Notes panel is the only shell drop target. A drop on the page belongs to
// the page (no injected hook swallows it), and a drop on any other chrome does
// nothing: no panel opens and no drag is accepted.
const notesDropTarget = $('side-panel');
notesDropTarget.addEventListener('dragover', (e) => {
  if (sideOpen !== 'notes') return;
  if ([...e.dataTransfer.types].some((t) => t === 'Files' || t === 'text/html' || t === 'text/uri-list')) e.preventDefault();
});
notesDropTarget.addEventListener('drop', (e) => {
  if (sideOpen !== 'notes') return;
  e.preventDefault();
  dropPictureToNotes(e.dataTransfer);
});

// Pictures the notes page cannot fetch itself: it queues { id, url } in
// window.__dbNotes.q and this pump hands each one to main (notes:image), then
// posts the answer back through window.__dbNotesResult, as the GM pump does.
function startNotesPump(webview) {
  let t = null;
  t = setInterval(async () => {
    if (!webview.isConnected) { clearInterval(t); return; }
    let reqs = null;
    try {
      reqs = await webview.executeJavaScript(
        '(() => { const s = window.__dbNotes; if (!s || !s.q.length) return null;' +
        ' return s.q.splice(0, s.q.length); })()', false);
    } catch { return; }   // not ready yet (before dom-ready); try again next tick
    for (const req of reqs || []) {
      const res = await window.darkblood?.notesImage?.(req.url).catch((e) => ({ error: String(e && e.message || e) }))
        || { error: 'notes image bridge unavailable' };
      if (!webview.isConnected) return;
      webview.executeJavaScript(
        'window.__dbNotesResult && window.__dbNotesResult(' + JSON.stringify(req.id) + ', ' +
        JSON.stringify(res) + ')', false).catch(() => {});
    }
  }, 150);
}

// restore the panel's width and whether it was open last time
const notesMaxWidth = () => Math.max(240, window.innerWidth - 320);
// 'notes-width' / 'notes-open' are the keys from before History and Downloads
// joined the rail; both are still read so an old profile keeps its layout
const savedSideWidth = parseInt(localStorage.getItem('side-width'), 10) ||
  parseInt(localStorage.getItem('notes-width'), 10);
if (savedSideWidth) $('side-panel').style.width = Math.min(notesMaxWidth(), Math.max(240, savedSideWidth)) + 'px';
// cached view of main's settings (plus derived search template); refreshed when
// the settings page writes so the omni-box and newtab pick changes up live
let prefs = {
  searchUrl: 'https://duckduckgo.com/?q=%s', searchName: 'DuckDuckGo',
  accent: '#eb6f92', sleepMinutes: 15
};

function applyAccent() {
  document.documentElement.style.setProperty('--red', prefs.accent || '#eb6f92');
}

function applyPrefs(view) {
  if (!view) return;
  prefs = { ...prefs, ...view };
  applyAccent();
  syncNewtabPages();
  // a live sleepMinutes change takes effect without waiting a sweep tick
  if ('sleepMinutes' in view) rearmSleeping();
  // an AI site picked in Settings applies to a panel that is already open
  if ('aiSite' in view) syncAiPanel();
}

// restore the last tool; after prefs, because the AI tool reads aiSite from it
const savedSideTool = localStorage.getItem('side-tool');
const savedPopTool = localStorage.getItem('pop-tool');
if (savedSideTool && SIDE_TOOLS[savedSideTool] && !POP_TOOLS.includes(savedSideTool)) showSide(savedSideTool);
// the last floating panel he used comes back, at the remembered size
else if (savedPopTool && POP_TOOLS.includes(savedPopTool)) showPop(savedPopTool);
// before 'side-tool' existed only Notes could be open; honour that once, not
// every start (closeSide writes '' and ends the fallback)
else if (savedSideTool === null && localStorage.getItem('notes-open') === '1') showSide('notes');

async function loadPrefs() {
  try { applyPrefs(await window.darkblood?.settingsGet?.()); } catch {}
}

const searchUrlFor = (q) =>
  String(prefs.searchUrl || 'https://duckduckgo.com/?q=%s').replace('%s', encodeURIComponent(q));

// newtab.html can't reach IPC, so the host rewires its search form: engine
// template, placeholder and accent are pushed in whenever settings change
function accentScript() {
  return `document.documentElement.style.setProperty('--red', ${JSON.stringify(prefs.accent || '#eb6f92')})`;
}

function newtabScript() {
  return `(() => {
  document.documentElement.style.setProperty('--red', ${JSON.stringify(prefs.accent || '#eb6f92')});
  const form = document.querySelector('form');
  if (!form) return;
  form.__dbSearch = {
    url: ${JSON.stringify(prefs.searchUrl || 'https://duckduckgo.com/?q=%s')},
    name: ${JSON.stringify(prefs.searchName || 'DuckDuckGo')}
  };
  const input = form.querySelector('input');
  if (input) input.placeholder = 'Search ' + form.__dbSearch.name + ' or type a URL';
  if (form.__dbWired) return;
  form.__dbWired = true;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = input ? input.value.trim() : '';
    if (!q) return;
    location.href = form.__dbSearch.url.replace('%s', encodeURIComponent(q));
  });
})();`;
}

function syncNewtabPages() {
  for (const t of tabs) {
    if (!t.webview) continue;
    try {
      if (appPage(t.webview.getURL(), 'newtab.html'))
        t.webview.executeJavaScript(newtabScript(), false).catch(() => {});
    } catch {}
  }
}

/* ---------- per-site zoom ---------- */

function zoomToast(webview, factor) {
  const pct = Math.round(factor * 100) + '%';
  webview.executeJavaScript(`(() => {
  let el = document.getElementById('__db_zoom_toast');
  if (!el) {
    el = document.createElement('div');
    el.id = '__db_zoom_toast';
    el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;' +
      'background:#171321;border:1px solid ${prefs.accent || '#eb6f92'};color:#e8def5;' +
      'padding:6px 12px;border-radius:9px;font:12px system-ui,sans-serif;' +
      'opacity:0;transition:opacity .2s;pointer-events:none';
    document.body.appendChild(el);
  }
  el.textContent = ${JSON.stringify(pct)};
  el.style.opacity = '1';
  clearTimeout(window.__dbZoomT);
  window.__dbZoomT = setTimeout(() => { el.style.opacity = '0'; }, 900);
})();`, false).catch(() => {});
}

// settings.html / history.html run in a webview (no IPC): same relay pattern as
// scripts.html, but one generic queue answered by kind.
function relayCode(kind) {
  return `(() => {
  if (window.dbPage) return;
  const pending = new Map();
  let seq = 0;
  window.dbPage = {
    kind: ${JSON.stringify(kind)},
    queue: [],
    call: (op, payload) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      window.dbPage.queue.push({ id, op, payload });
    }),
    response: (id, ok, data) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (ok) p.resolve(data); else p.reject(new Error(String(data)));
    }
  };
})();`;
}

const pageTimers = new WeakMap();
function attachPageRelay(webview, kind, url) {
  if (!appPage(url, kind + '.html')) return;
  if (pageTimers.has(webview)) return;
  webview.executeJavaScript(relayCode(kind), false).catch(() => {});
  const t = setInterval(async () => {
    if (!webview.isConnected) { clearInterval(t); pageTimers.delete(webview); return; }
    // a tool that is off screen has nothing to answer: its requests wait in the
    // page queue and are drained when the panel shows it again
    if (webview.parentElement && webview.parentElement.id === 'side-body' &&
        ($('side-panel').hidden || webview.classList.contains('hidden'))) return;
    let snap = null;
    try {
      // URL and queue in one read: see relayBatch in hooks.js
      snap = await webview.executeJavaScript(
        '({ href: location.href, reqs: window.dbPage ? window.dbPage.queue.splice(0) : [] })', false);
    } catch { clearInterval(t); pageTimers.delete(webview); return; }
    const reqs = relayBatch(snap, kind + '.html');
    if (!reqs) { clearInterval(t); pageTimers.delete(webview); return; }
    for (const r of reqs) await answerPageRequest(webview, kind, r);
  }, 120);
  pageTimers.set(webview, t);
}

// the page can navigate while its requests wait; privileged work runs only for
// the app page that asked
const stillAppPage = (webview, name) => {
  try { return appPage(webview.getURL(), name); } catch { return false; }
};

async function answerPageRequest(webview, kind, req) {
  if (!stillAppPage(webview, kind + '.html')) return;
  const reply = (ok, data) => webview.executeJavaScript(
    `window.dbPage && window.dbPage.response(${JSON.stringify(req.id)}, ${ok}, ${JSON.stringify(data)})`, false)
    .catch(() => {});
  try {
    if (kind === 'settings') {
      if (req.op === 'get') return await reply(true, await window.darkblood.settingsGet());
      if (req.op === 'set') {
        const view = await window.darkblood.settingsSet(req.payload);
        applyPrefs(view);
        return await reply(true, view);
      }
      // site permissions: the reset control returns the fresh settings view
      if (req.op === 'permissions-reset') return await reply(true, await window.darkblood.sitePermissionsReset());
      // userscript management lives here too (list / toggle / delete / editor)
      if (req.op === 'us-list') return await reply(true, await window.darkblood.usGet());
      if (req.op === 'us-save') return await reply(true, await window.darkblood.usSave(req.payload));
      if (req.op === 'open-scripts') { createTab(SCRIPTS_URL); return await reply(true, true); }
      // cookies.txt import: the page has no fs, main parses + writes the cookies
      if (req.op === 'import-cookies') return await reply(true, await window.darkblood.settingsImportCookies(req.payload));
      if (req.op === 'update-check') return await reply(true, await window.darkblood.updateCheck());
      // Proton VPN comes from the Chrome Web Store, never from a vendored copy.
      if (req.op === 'vpn-install') {
        return await reply(true, await window.darkblood.extInstall('jplgfhpmjnbigmhklmmbgecoobifkmpa'));
      }
      // only release pages on GitHub are opened from the update button
      if (req.op === 'open-url') {
        if (!/^https:\/\/github\.com\//.test(String(req.payload))) return await reply(false, 'not a GitHub link');
        createTab(req.payload);
        return await reply(true, true);
      }
      // Privacy / Backup. Clearing history or downloads also refreshes an open
      // panel; a restore updates the bar and the open Bookmark panel.
      if (req.op === 'clear-data') {
        const r = await window.darkblood.privacyClear(req.payload);
        refreshSide('history');
        refreshSide('downloads');
        return await reply(true, r);
      }
      if (req.op === 'backup-export') return await reply(true, await window.darkblood.backupExport());
      if (req.op === 'backup-import') {
        const r = await window.darkblood.backupImport();
        if (r && r.view) {
          applyPrefs(r.view);
          renderBookmarkBar();
          refreshSide('bookmarks');
        }
        return await reply(true, r);
      }
      // passkey management: list / pull from the live authenticator / delete
      if (req.op === 'passkey-list') return await reply(true, await window.darkblood.passkeyList());
      if (req.op === 'passkey-refresh') return await reply(true, await window.darkblood.passkeyRefresh());
      if (req.op === 'passkey-delete') return await reply(true, await window.darkblood.passkeyDelete(req.payload));
      // Proton Pass export import: main parses the archive and writes the vault
      if (req.op === 'passkey-import') return await reply(true, await window.darkblood.passkeyImport(req.payload));
    }
    if (kind === 'history') {
      if (req.op === 'list') return await reply(true, await window.darkblood.historyList());
      if (req.op === 'remove') return await reply(true, await window.darkblood.historyDelete(req.payload));
      if (req.op === 'clear') return await reply(true, await window.darkblood.historyClear());
      if (req.op === 'open') { createTab(req.payload); return await reply(true, true); }
    }
    if (kind === 'bookmarks') {
      if (req.op === 'list') return await reply(true, await window.darkblood.bookmarksList());
      if (req.op === 'remove') {
        const list = await window.darkblood.bookmarkDelete(req.payload);
        renderBookmarkBar();
        refreshBookmark();
        return await reply(true, list);
      }
      if (req.op === 'open') { createTab(req.payload); return await reply(true, true); }
    }
    if (kind === 'downloads') {
      if (req.op === 'list') return await reply(true, await window.darkblood.dlList());
      if (req.op === 'clear') return await reply(true, await window.darkblood.dlClear());
      if (req.op === 'open') { window.darkblood.dlOpen(String(req.payload || '')); return await reply(true, true); }
      if (req.op === 'openfile') { await window.darkblood.dlOpenFile(String(req.payload || '')); return await reply(true, true); }
      if (req.op === 'remove') { await window.darkblood.dlRemove(Number(req.payload) || 0); return await reply(true, true); }
      if (req.op === 'retry') return await reply(true, await window.darkblood.dlRetry(Number(req.payload) || 0));
      if (req.op === 'cancel') { window.darkblood.dlCancel(Number(req.payload) || 0); return await reply(true, true); }
    }
    return await reply(false, 'unknown op');
  } catch (e) {
    return reply(false, e.message);
  }
}

/* ---------- userscripts ---------- */

const SCRIPTS_URL = new URL('scripts.html', window.location.href).href;

// GM values are preloaded as a JSON blob so GM_getValue can stay synchronous;
// writes queue in the page and the host flushes them to main (see startGmFlush).
//
// The script's code runs INSIDE this closure (see the end of gmShim), so its
// bare GM_* names resolve to these per-script bindings instead of page globals:
// a script that calls GM_setValue after an await still writes to its own bucket.
// window.GM_* stays defined only for crude scripts that spell out
// `window.GM_*`; those still see whichever script ran last.
function gmShim(script) {
  return `(() => {
  const sid = ${JSON.stringify(script.id)};
  const store = ${JSON.stringify(script.values || {})};
  window.__dbGmOutbox = window.__dbGmOutbox || [];
  window.unsafeWindow = window.unsafeWindow || window;
  const unsafeWindow = window;
  const GM_addStyle = (css) => {
    const s = document.createElement('style');
    s.textContent = css;
    (document.head || document.documentElement).appendChild(s);
    return s;
  };
  const GM_getValue = (k, d) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : d);
  const GM_setValue = (k, v) => { store[k] = v; window.__dbGmOutbox.push({ s: sid, k, v }); };
  const GM_deleteValue = (k) => { delete store[k]; window.__dbGmOutbox.push({ s: sid, k, v: null }); };
  const GM_listValues = () => Object.keys(store);

  // ---- GM_xmlhttpRequest ------------------------------------------------
  // The page's own XHR/fetch is bound by CORS, so a request is queued in
  // window.__dbGm and the host pump (startGmXhrPump) carries it over IPC to the
  // main process, which owns the network and the @connect policy. The answer
  // arrives through __dbGmResult(id, result). One shared state per page: every
  // script's shim reuses it, so ids stay unique across scripts.
  const gm = window.__dbGm = window.__dbGm || { seq: 0, q: [], aborts: [], cb: {} };
  const gmFire = (d, name, ev) => {
    if (d && d.context !== undefined) ev.context = d.context;
    if (d && typeof d[name] === 'function') {
      try { d[name](ev); } catch (e) { console.log('[userscript GM_xmlhttpRequest]', e && e.message); }
    }
  };
  const gmEvent = (d, r) => ({
    readyState: 4,
    status: (r && r.status) || 0,
    statusText: (r && r.statusText) || '',
    responseHeaders: (r && r.headersText) || '',
    responseHeadersObject: (r && r.headers) || {},
    finalUrl: (r && r.finalUrl) || String((d && d.url) || ''),
    responseText: '',
    response: null
  });
  const gmDone = (id, r) => {
    const h = gm.cb[id];
    if (!h || h.done) return;
    h.done = true;
    delete gm.cb[id];
    const d = h.d;
    r = r || { error: 'no response' };
    if (h.aborted || r.aborted) return gmFire(d, 'onabort', gmEvent(d, {}));
    if (r.timeout) return gmFire(d, 'ontimeout', gmEvent(d, {}));
    if (r.error) {
      const ev = gmEvent(d, {});
      ev.error = String(r.error);
      return gmFire(d, 'onerror', ev);
    }
    const res = gmEvent(d, r);
    const text = typeof r.body === 'string' ? r.body : '';
    const hh = res.responseHeadersObject;
    let u8 = null;
    if (typeof r.bodyB64 === 'string') {
      const bin = atob(r.bodyB64);
      u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    }
    const rt = String((d && d.responseType) || (d && d.binary ? 'arraybuffer' : 'text')).toLowerCase();
    if (rt === 'arraybuffer') {
      res.response = u8 ? u8.buffer : new ArrayBuffer(0);
    } else if (rt === 'blob') {
      res.response = new Blob(u8 ? [u8] : [], { type: String(hh['content-type'] || '') });
    } else if (rt === 'json') {
      res.responseText = text;
      try { res.response = JSON.parse(text); } catch (e) { res.response = null; }
    } else if (rt === 'document') {
      res.responseText = text;
      try {
        const ct = String((d && d.overrideMimeType) || hh['content-type'] || 'text/html').toLowerCase();
        res.response = new DOMParser().parseFromString(text, ct.indexOf('xml') >= 0 ? 'application/xml' : 'text/html');
      } catch (e) { res.response = null; }
    } else {
      res.responseText = text;
      res.response = text;
    }
    gmFire(d, 'onreadystatechange', res);
    const len = u8 ? u8.length : text.length;
    const pev = gmEvent(d, r);
    pev.response = res.response;
    pev.responseText = res.responseText;
    pev.loaded = len;
    pev.total = len;
    pev.lengthComputable = true;
    gmFire(d, 'onprogress', pev);
    gmFire(d, 'onload', res);
  };
  window.__dbGmResult = gmDone;
  const GM_xmlhttpRequest = (details) => {
    const d = details || {};
    const id = ++gm.seq;
    const h = { d, done: false, aborted: false };
    gm.cb[id] = h;
    const hdrs = {};
    if (d.headers && typeof d.headers === 'object') {
      for (const k of Object.keys(d.headers)) hdrs[k] = String(d.headers[k]);
    }
    const raw = d.data !== undefined && d.data !== null ? d.data : d.body;
    let body = null;
    if (raw !== undefined && raw !== null) {
      if (typeof raw === 'string') body = raw;
      else if (typeof URLSearchParams !== 'undefined' && raw instanceof URLSearchParams) body = raw.toString();
      else if (typeof FormData !== 'undefined' && raw instanceof FormData) {
        const p = new URLSearchParams();
        raw.forEach((v, k) => { p.append(k, typeof v === 'string' ? v : String(v)); });
        body = p.toString();
        if (!Object.keys(hdrs).some((k) => k.toLowerCase() === 'content-type')) {
          hdrs['Content-Type'] = 'application/x-www-form-urlencoded';
        }
      } else { try { body = JSON.stringify(raw); } catch (e) { body = String(raw); } }
    }
    gm.q.push({
      id, sid,
      method: String(d.method || 'GET').toUpperCase(),
      url: String(d.url || ''),
      headers: hdrs,
      data: body,
      responseType: String(d.responseType || ''),
      timeout: Math.max(0, Number(d.timeout) || 0),
      binary: !!d.binary,
      anonymous: !!d.anonymous,
      user: d.user == null ? '' : String(d.user),
      pass: d.password == null ? '' : String(d.password),
      overrideMimeType: d.overrideMimeType == null ? null : String(d.overrideMimeType)
    });
    gmFire(d, 'onreadystatechange', {
      readyState: 1, status: 0, statusText: '', responseHeaders: '',
      finalUrl: String(d.url || ''), responseText: '', response: null
    });
    return {
      abort: () => {
        if (h.done || h.aborted) return;
        h.aborted = true;
        gm.aborts.push(id);
      }
    };
  };

  // page globals for crude scripts only — the code below binds GM_* lexically
  window.GM_addStyle = GM_addStyle;
  window.GM_getValue = GM_getValue;
  window.GM_setValue = GM_setValue;
  window.GM_deleteValue = GM_deleteValue;
  window.GM_listValues = GM_listValues;
  window.GM_xmlhttpRequest = GM_xmlhttpRequest;

  // ---- the script itself: same closure, so GM_* cannot change under it ----
  ${String(script.code || '')}
})();`;
}

async function injectUserScripts(webview) {
  if (!window.darkblood?.usForUrl) return;
  let url = '';
  try { url = webview.getURL(); } catch { return; }
  if (!/^https?:\/\//i.test(url)) return;
  let scripts = [];
  try { scripts = (await window.darkblood.usForUrl(url)) || []; } catch { return; }
  if (!scripts.length) return;
  startGmFlush(webview);
  startGmXhrPump(webview);
  for (const s of scripts) {
    // one run per script per URL, even across SPA navigations to the same URL
    let fresh = false;
    try {
      fresh = await webview.executeJavaScript(
        '(() => { const k = ' + JSON.stringify(url + '#' + s.id) + ';' +
        ' window.__dbScriptsInjected = window.__dbScriptsInjected || {};' +
        ' if (window.__dbScriptsInjected[k]) return false;' +
        ' window.__dbScriptsInjected[k] = 1; return true; })()', false);
    } catch { continue; }
    if (!fresh) continue;
    // shim and code are one script: the code must run inside the shim closure
    try { await webview.executeJavaScript(gmShim(s), false); }
    catch (e) { console.log('[userscript]', s.name, e.message); }
  }
}

// GM_setValue can fire at any time from the page, so poll each guest's outbox
const gmTimers = new WeakMap();
function startGmFlush(webview) {
  if (gmTimers.has(webview)) return;
  const t = setInterval(() => {
    if (!webview.isConnected) { clearInterval(t); gmTimers.delete(webview); return; }
    webview.executeJavaScript('(() => { const o = window.__dbGmOutbox || []; window.__dbGmOutbox = []; return o; })()', false)
      .then((out) => {
        for (const w of out || []) window.darkblood?.usGmSet?.(w.k, w.v, w.s);
      })
      .catch(() => { clearInterval(t); gmTimers.delete(webview); });
  }, 3000);
  gmTimers.set(webview, t);
}

// GM_xmlhttpRequest pump: guests have no preload, so the page queues requests and
// this reads them (like the GM value outbox above) and hands each one to main
// over IPC. 100ms is enough to feel immediate for a script's first call while
// costing almost nothing when idle (the probe returns null without work).
//   page: GM_xmlhttpRequest() -> __dbGm.q -> [host pump] -> us:gmxhr -> main
//   main -> invoke result -> __dbGmResult(id, result) -> onload/onerror/onabort
const gmXhrPumps = new WeakMap();
let gmXhrSeq = 0;
function startGmXhrPump(webview) {
  if (gmXhrPumps.has(webview)) return;
  const ids = new Map();          // page request id -> host request id
  const t = setInterval(async () => {
    if (!webview.isConnected) { clearInterval(t); gmXhrPumps.delete(webview); return; }
    let q = null;
    try {
      q = await webview.executeJavaScript(
        '(() => { const s = window.__dbGm; if (!s) return null;' +
        ' const out = { reqs: s.q.splice(0, s.q.length), aborts: s.aborts.splice(0, s.aborts.length) };' +
        ' return (out.reqs.length || out.aborts.length) ? out : null; })()', false);
    } catch { clearInterval(t); gmXhrPumps.delete(webview); return; }
    if (!q) return;
    const aborted = new Set((q.aborts || []).map(Number));
    for (const pid of aborted) {
      const hid = ids.get(pid);
      if (!hid) continue;
      ids.delete(pid);
      window.darkblood?.usGmXhrAbort?.(hid);
    }
    let pageUrl = '';
    try { pageUrl = webview.getURL(); } catch {}
    const post = (pid, res) => {
      if (!webview.isConnected) return;
      webview.executeJavaScript(
        'window.__dbGmResult && window.__dbGmResult(' + Number(pid) + ', ' +
        JSON.stringify(res || { error: 'no response' }) + ')', false).catch(() => {});
    };
    for (const req of q.reqs || []) {
      const pid = Number(req.id);
      if (ids.has(pid)) continue;
      // queued and aborted between two ticks: the request must never go out
      if (aborted.has(pid)) { post(pid, { aborted: true, error: 'aborted' }); continue; }
      if (!window.darkblood?.usGmXhr) { post(pid, { error: 'GM_xmlhttpRequest is unavailable' }); continue; }
      const hid = 'h' + (++gmXhrSeq);
      ids.set(pid, hid);
      window.darkblood.usGmXhr({ ...req, hostId: hid, pageUrl }).then((res) => {
        ids.delete(pid);
        post(pid, res);
      }, (e) => {
        ids.delete(pid);
        post(pid, { error: String((e && e.message) || e) });
      });
    }
  }, 100);
  gmXhrPumps.set(webview, t);
}

// scripts.html lives in a <webview>: no preload, no IPC. The host injects this
// relay, which turns DOM events into requests; the host pumps the queue through
// the real IPC and resolves the page's promise with window.__dbResponse.
//   page: window.dbScripts.list() -> CustomEvent('db-us-get') -> __dbUsQueue
//   host: reads queue -> us:get/us:save -> __dbResponse(id, ok, data)
const RELAY = `(() => {
  if (window.dbScripts) return;
  const pending = new Map();
  let seq = 0;
  window.__dbUsQueue = [];
  window.__dbResponse = (id, ok, data) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(data); else p.reject(new Error(String(data)));
  };
  function call(op, payload) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      window.dispatchEvent(new CustomEvent('db-us-get', { detail: { id, op, payload } }));
    });
  }
  window.addEventListener('db-us-get', (e) => { window.__dbUsQueue.push(e.detail); });
  window.dbScripts = {
    list: () => call('get'),
    save: (scripts) => call('save', scripts)
  };
  window.dispatchEvent(new CustomEvent('db-us-ready'));
})();`;

const relayTimers = new WeakMap();
function attachScriptsRelay(webview, url) {
  if (!appPage(url, 'scripts.html')) return;
  if (relayTimers.has(webview)) return;
  webview.executeJavaScript(RELAY, false).catch(() => {});
  const t = setInterval(async () => {
    if (!webview.isConnected) { clearInterval(t); relayTimers.delete(webview); return; }
    let snap = null;
    try {
      // URL and queue in one read: see relayBatch in hooks.js
      snap = await webview.executeJavaScript(
        '({ href: location.href, reqs: window.__dbUsQueue ? window.__dbUsQueue.splice(0) : [] })', false);
    } catch { clearInterval(t); relayTimers.delete(webview); return; }
    const reqs = relayBatch(snap, 'scripts.html');
    if (!reqs) { clearInterval(t); relayTimers.delete(webview); return; }
    for (const r of reqs) await answerScriptsRequest(webview, r);
  }, 120);
  relayTimers.set(webview, t);
}

async function answerScriptsRequest(webview, req) {
  if (!stillAppPage(webview, 'scripts.html')) return;
  const reply = (ok, data) => webview.executeJavaScript(
    `window.__dbResponse(${JSON.stringify(req.id)}, ${ok}, ${JSON.stringify(data)})`, false)
    .catch(() => {});
  try {
    if (req.op === 'get') return await reply(true, await window.darkblood.usGet());
    if (req.op === 'save') return await reply(true, await window.darkblood.usSave(req.payload));
    return await reply(false, 'unknown op');
  } catch (e) {
    return reply(false, e.message);
  }
}

// shields badge
function paintShieldCount(count) {
  const n = Number(count) || 0;
  $('shield-count').textContent = n > 999 ? '1k+' : n || '';
  $('btn-shield').title = `Shields on — ${n} request${n === 1 ? '' : 's'} blocked this session`;
}
if (window.darkblood?.onShields) window.darkblood.onShields(paintShieldCount);
window.darkblood?.shieldsCount?.().then(paintShieldCount).catch(() => {});

// ---------- bookmarks ----------

const scrollYOf = async (webview) => {
  try {
    const y = await webview.executeJavaScript('window.scrollY', false);
    return Number.isFinite(y) ? Math.round(y) : 0;
  } catch { return 0; }
};

// remember the reading position when leaving a bookmarked page
// executeJavaScript on a webview whose navigation never commits (still
// loading, crashed guest) never resolves — cap it so callers can't hang
function withTimeout(p, ms) {
  return Promise.race([
    Promise.resolve(p).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), ms))
  ]);
}

async function saveScroll(webview) {
  let url = '';
  try { url = webview.getURL(); } catch { return; }
  if (!url || url.startsWith('file://') || url.startsWith('dbapp://')) return;
  const y = await withTimeout(scrollYOf(webview), 300);
  if (y === null) return;
  window.darkblood?.bookmarkScroll?.(url, y)?.catch?.(() => {});
}

function restoreScroll(tab, url) {
  clearTimeout(tab.scrollT);
  tab.scrollT = setTimeout(async () => {
    const wv = tab.webview;
    if (!wv || tab.url !== url) return;
    try {
      const b = await window.darkblood.bookmarkGet(url);
      if (!b || !b.scrollY) return;
      // only jump on pages that can actually scroll
      const tall = await wv.executeJavaScript(
        '(() => { const h = (document.body && document.body.scrollHeight) || ' +
        'document.documentElement.scrollHeight; return h > window.innerHeight; })()', false);
      if (!tall) return;
      await wv.executeJavaScript('window.scrollTo(0, ' + Number(b.scrollY) + ')', false);
    } catch {}
  }, 800);
}

async function refreshBookmark() {
  const t = tabs.find((x) => x.id === active);
  const url = t && (t.url || t.webview?.src);
  let marked = false;
  if (url && !url.startsWith('file://') && !url.startsWith('dbapp://')) {
    try { marked = await window.darkblood.bookmarkState(url); } catch {}
  }
  $('btn-star').classList.toggle('marked', marked);
}

async function bookmarkTab(t) {
  const url = t && (t.url || t.webview?.src);
  if (!url || url.startsWith('file://') || url.startsWith('dbapp://')) return;
  const y = t.webview ? await scrollYOf(t.webview) : 0;
  const marked = await window.darkblood.bookmarkToggle(url, t.title, y);
  if (t.id === active) $('btn-star').classList.toggle('marked', marked);
  renderBookmarkBar();
  refreshSide('bookmarks');
}

function toggleBookmark() {
  return bookmarkTab(tabs.find((x) => x.id === active));
}

// ---------- bookmarks bar ----------

async function renderBookmarkBar() {
  const bar = $('bmbar');
  const list = await (window.darkblood?.bookmarksList?.() ?? []);
  bookmarkedUrls = new Set(list.map((b) => b.url));
  bar.replaceChildren(...list.map((b) => {
    const d = document.createElement('div');
    d.className = 'bm';
    d.innerHTML = '<span class="t"></span>';
    d.querySelector('.t').textContent = b.title || b.url;
    d.title = b.title + '\n' + b.url;
    d.addEventListener('click', () => navigate(b.url));
    d.addEventListener('auxclick', (e) => { if (e.button === 1) createTab(b.url); });
    return d;
  }));
  bar.classList.toggle('hidden', !list.length || localStorage.getItem('bmbar-hidden') === '1');
}

// the bar hides its scrollbar, so a normal wheel over it moves the row; only
// when it actually overflows, so a wheel over a short bar still scrolls the page
$('bmbar').addEventListener('wheel', (e) => {
  if (e.deltaY === 0 || e.deltaX !== 0) return;
  const bar = e.currentTarget;
  if (bar.scrollWidth <= bar.clientWidth) return;
  e.preventDefault();
  bar.scrollLeft += e.deltaY;
}, { passive: false });

// ---------- find in page ----------

let findTab = null;

function openFind() {
  findTab = tabs.find((x) => x.id === active);
  if (findTab?.sleeping) return;
  $('findbar').classList.add('open');
  $('find-count').textContent = '';
  $('find-input').focus();
  $('find-input').select();
}

function closeFind() {
  try { findTab?.webview?.stopFindInPage('clearSelection'); } catch {}
  $('findbar').classList.remove('open');
  $('find-count').textContent = '';
}

let findT = null;
$('find-input').addEventListener('input', () => {
  clearTimeout(findT);
  findT = setTimeout(() => {
    const q = $('find-input').value;
    if (!findTab?.webview) { $('find-count').textContent = ''; return; }
    if (!q) { findTab.webview.stopFindInPage('clearSelection'); $('find-count').textContent = ''; return; }
    try { findTab.webview.findInPage(q); } catch {}
  }, 120);
});
$('find-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    try { findTab?.webview?.findInPage($('find-input').value, { findNext: true, forward: !e.shiftKey }); } catch {}
  } else if (e.key === 'Escape') {
    closeFind();
    findTab?.webview.focus();
  }
});
$('find-close').addEventListener('click', () => { closeFind(); findTab?.webview.focus(); });

// ---------- session save/restore ----------

$('btn-star').addEventListener('click', toggleBookmark);
$('btn-private').addEventListener('click', () => window.darkblood.newPrivateWindow());

// ---------- omni-box suggestions ----------

const omni = $('omni');
const fillBox = $('url-fill');
const fillText = $('url-fill-text');
let fillMeasure = null;
// the remainder currently painted, and a latch that keeps Escape/accept from
// bringing it straight back on the keyup that follows
let inlineFill = '';
let acceptedSiteFill = null;
let fillOff = false;
let omniItems = [], omniSel = -1;
// bumping this invalidates in-flight suggestions so they can't re-open the
// dropdown after Enter/blur/navigation already closed it
let omniGen = 0;
let omniAnswerGen = -1;
let omniOverlayRev = 0;

function hideOmni() {
  omni.classList.remove('open');
  omniSel = -1;
  dropFill();
  omniOverlayRev++;
  window.darkblood.omniOverlay(null);
}

window.darkblood.onOmniOverlayPick(({ rev, index }) => {
  if (rev === omniOverlayRev && omni.classList.contains('open')) pick(omniItems[index]);
});
window.darkblood.onOmniOverlayDismiss(() => { omniGen++; hideOmni(); });

// The inline completion is only a painted string: the input keeps the typed
// text, its colour and the caret at the end of that text.
function caretAtEnd() {
  const el = $('url');
  return document.activeElement === el &&
    el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
}

function dropFill(stayOff) {
  inlineFill = '';
  fillBox.hidden = true;
  if (stayOff) fillOff = true;
}

function syncFill() {
  const el = $('url');
  const next = fillOff || omniAnswerGen !== omniGen || omniSel >= 0 || !caretAtEnd()
    ? ''
    : window.darkblood.omniInlineFill(el.value, omniItems);
  if (!next) { dropFill(); return; }
  const field = $('url-field');
  if (!fillMeasure) {
    fillMeasure = document.createElement('span');
    fillMeasure.id = 'url-measure';
    fillMeasure.setAttribute('aria-hidden', 'true');
    field.append(fillMeasure);
  }
  fillMeasure.textContent = el.value;
  const left = fillMeasure.offsetWidth - el.scrollLeft;
  // a typed part that already fills the bar leaves no room to paint after it
  if (left < 0 || left + 12 > field.clientWidth) { dropFill(); return; }
  inlineFill = next;
  fillText.style.paddingLeft = left + 'px';
  fillText.textContent = next;
  fillBox.hidden = false;
}

function acceptFill() {
  const rest = inlineFill;
  if (!rest) return false;
  const el = $('url');
  const text = el.value + rest;
  const first = omniItems[0];
  acceptedSiteFill = first?.site ? { text, url: first.url } : null;
  el.value = text;
  el.setSelectionRange(text.length, text.length);
  fillOff = true;
  dropFill();
  refreshOmni(text);
  return true;
}

function pick(item) {
  if (!item || item.notice) return;
  hideOmni();
  $('url').value = item.url;
  navigate(item.url);
}

// One plain line under the address bar: no result, no search fallback.
function omniNotice(text) {
  omniItems = [{ notice: text }];
  omniSel = -1;
  renderOmni();
}

// True when a row still answers the text in the bar. Main ranks and filters
// too, but this runs in the same frame as the keystroke, so a row from the
// previous query can never stay on screen while the new answer is on its way.
function omniMatches(it, q) {
  if (it.notice) return false;
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return ((it.title || '') + ' ' + (it.url || '')).toLowerCase().includes(needle);
}

function renderOmni() {
  if (!omniItems.length) { hideOmni(); return; }
  omni.classList.add('open');
  // Width follows the bar's text area up to a readable cap. Height comes from
  // the rows alone: no empty band under the last one.
  const field = $('url').getBoundingClientRect();
  const cap = Math.max(200, Math.min(720, window.innerWidth - 16));
  const width = Math.min(cap, Math.max(300, field.width));
  const left = Math.max(8, Math.min(field.left, window.innerWidth - width - 8));
  omni.style.left = left + 'px';
  omni.style.width = width + 'px';
  omni.style.top = (field.bottom + 6) + 'px';
  omni.replaceChildren(...omniItems.map((it, i) => {
    const d = document.createElement('div');
    if (it.notice) {
      d.className = 'omni-item notice';
      d.textContent = it.notice;
      return d;
    }
    d.className = 'omni-item' + (i === omniSel ? ' sel' : '');
    const ico = document.createElement('span');
    ico.className = 'ico';
    ico.textContent = { bookmark: '★', history: '◷' }[it.type] || '';
    const txt = document.createElement('span');
    txt.className = 'txt';
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = it.title;
    const u = document.createElement('span');
    u.className = 'u';
    u.textContent = String(it.url || '').replace(/^[a-z][a-z0-9+.-]*:\/\/(www\.)?/i, '');
    txt.append(t, u);
    d.append(ico, txt);
    d.addEventListener('mousedown', (e) => { e.preventDefault(); pick(it); });
    return d;
  }));
  syncFill();
  // Keep the shell's rows for layout/keyboard state, but paint them only in
  // the native sibling so the live page doesn't move or resize under them.
  const rev = ++omniOverlayRev;
  window.darkblood.omniOverlay({
    rev, x: Math.round(left), y: Math.round(field.bottom + 6),
    width: omni.offsetWidth, height: omni.offsetHeight,
    rows: [...omni.children].map((row) => ({
      title: row.querySelector('.t')?.textContent || row.textContent,
      address: row.querySelector('.u')?.textContent || '',
      icon: row.querySelector('.ico')?.textContent || '',
      notice: row.classList.contains('notice'), selected: row.classList.contains('sel')
    }))
  });
}

// Ask main for the ranked list. No timer: every keystroke asks at once and only
// the newest answer is drawn (omniGen drops the rest).
async function askOmni(q, gen) {
  let items = [];
  try { items = (await window.darkblood.omniSuggest(q.trim())) || []; } catch { items = []; }
  if (gen !== omniGen) return;
  omniAnswerGen = gen;
  omniItems = items.filter((it) => omniMatches(it, q));
  omniSel = -1;
  renderOmni();
}

// Narrow what is already on screen before the new answer arrives.
function refreshOmni(q) {
  const gen = ++omniGen;
  omniItems = omniItems.filter((it) => omniMatches(it, q));
  omniSel = -1;
  if (omniItems.length) renderOmni(); else hideOmni();
  askOmni(q, gen);
}

$('url').addEventListener('input', () => {
  acceptedSiteFill = null;
  fillOff = false;
  refreshOmni($('url').value);
});
// caret moves and mouse clicks take the fill away; typing brings it back
$('url').addEventListener('keyup', syncFill);
$('url').addEventListener('click', syncFill);
document.addEventListener('selectionchange', () => {
  if (document.activeElement === $('url')) syncFill();
});
// clicking into the page (the native view steals focus) closes the dropdown
$('url').addEventListener('blur', () => {
  // Native popup clicks travel through another WebContents. Let that click
  // (or focus on its scrollbar) arrive before treating the blur as outside.
  setTimeout(async () => {
    if (document.activeElement === $('url')) return;
    const popupFocused = await window.darkblood.omniOverlayFocused().catch(() => false);
    if (!popupFocused && document.activeElement !== $('url')) { omniGen++; hideOmni(); }
  }, 60);
});
// a narrower or wider window moves the panel back under the bar
window.addEventListener('resize', () => {
  if (omni.classList.contains('open')) renderOmni();
});

// ---------- session save/restore ----------

let saveT = null;
// internal pages (newtab, manager UIs) are never restored or saved to history
const isInternalUrl = (u) =>
  ['newtab.html', 'scripts.html', 'settings.html', 'history.html', 'notes.html']
    .some((name) => appPage(u, name));
function sessionTabs() {
  return tabs
    .filter((t) => t.url && !isInternalUrl(t.url))
    .map((t) => ({ url: t.url, title: t.title, ...(t.pinned ? { pinned: true } : {}) }));
}
function scheduleSave() {
  if (PRIVATE) return;
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    window.darkblood?.sessionSave?.(sessionTabs());
  }, 300);
}
// On quit the debounce timer never gets to run, so the last tab list is sent
// straight away - a pending timer in an unloading renderer is never a timer.
window.addEventListener('beforeunload', () => {
  if (PRIVATE) return;
  try { window.darkblood?.sessionSave?.(sessionTabs()); } catch {}
});

// ---------- startup: restore session or start fresh ----------

(async () => {
  await loadPrefs();
  // torn-out window: it owns exactly the tab it was created for, never the
  // saved session (main hands non-primary windows an empty session anyway)
  if (DETACHED_URL) {
    createTab(DETACHED_URL);
    renderBookmarkBar();
    return;
  }
  // never let the first guest measure the pre-maximize window
  await waitForStartWidth();
  let saved = [];
  // a private window never restores the shared session; it starts on a new tab
  if (!PRIVATE) {
    // always read the session file, even when we are told to start fresh: the
    // read is what tells the browser we are past startup, and until then it
    // refuses to overwrite the saved session with our half-built tab list
    try { saved = (await window.darkblood?.sessionGet?.()) || []; } catch {}
    if (prefs.startup !== 'fresh') {
      saved = saved.filter((t) => t.url && !isInternalUrl(t.url)).slice(0, RESTORE_TAB_LIMIT);
    } else {
      saved = [];
    }
  }
  if (saved.length) {
    // pinned tabs first, order preserved inside each group
    saved = [...saved.filter((t) => t.pinned), ...saved.filter((t) => !t.pinned)];
    let last = null;
    for (const t of saved) {
      last = createTab(t.url, { pinned: !!t.pinned, title: t.title, background: true });
    }
    if (last) activate(last.id);
    renderTabs();
  } else {
    createTab();
  }
  renderBookmarkBar();
  // default-browser handoff: anything the OS sent while we were starting is
  // pulled now that the initial tabs exist, so it becomes an extra tab
  try {
    for (const u of (await window.darkblood?.extPendingUrls?.()) || []) createTab(u);
  } catch {}
})();

// ---------- downloads bar (built-in downloads; AB DM handoff shows a toast) ----------
// One element and one queue: messages can never stack on top of each other, and
// each one leaves on its own timer (a source that re-fires cannot pin it open).
const toastQueue = [];
let toastEl = null, toastBusy = false, toastShown = '', toastAction = null;

// text stays the public shape; the optional action makes a notice clickable
// (the background-audio notice focuses its tab). CSS keeps the toast
// pointer-events off, so a clickable notice opts itself back in below.
function hostToast(text, action) {
  const msg = String(text || '').trim();
  // the same notice re-firing (a page that keeps reporting the same skip) must
  // not queue behind itself and keep the toast on screen
  if (!msg || msg === toastShown || toastQueue.some((q) => q.text === msg)) return;
  toastQueue.push({ text: msg, action: typeof action === 'function' ? action : null });
  if (toastQueue.length > 4) toastQueue.splice(0, toastQueue.length - 4);
  pumpToast();
}

function pumpToast() {
  if (toastBusy || !toastQueue.length) return;
  toastBusy = true;
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.className = 'host-toast';
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    toastEl.addEventListener('click', () => {
      const run = toastAction;
      if (!run) return;
      toastAction = null;
      try { run(); } catch {}
    });
    document.body.append(toastEl);
  }
  const item = toastQueue.shift();
  toastShown = item.text;
  toastAction = item.action;
  toastEl.textContent = item.text;
  toastEl.classList.toggle('actionable', !!item.action);
  toastEl.style.pointerEvents = item.action ? 'auto' : '';
  toastEl.style.cursor = item.action ? 'pointer' : '';
  toastEl.classList.add('show');
  setTimeout(() => {
    toastEl.classList.remove('show');
    // an invisible toast must not keep swallowing clicks at the corner
    toastEl.style.pointerEvents = 'none';
    toastAction = null;
    // the fade is 200ms; with reduced motion transitions are off entirely
    setTimeout(() => { toastBusy = false; toastShown = ''; pumpToast(); }, REDUCED.matches ? 0 : 260);
  }, 4000);
}

/* ---------- permission prompt ---------- */
// The guest only asks; the shell card is the only place that can grant. Both
// the site name and the sentence are written with textContent, so a page cannot
// dress up its request as another site. main owns the wording and the per-site
// answer; the card only shows what it sent.
const permQueue = [];
let permEl = null, permCurrent = null, permSite = null, permWhat = null, permAllow = null;

function permissionSite(origin) {
  try { return new URL(origin).host || origin; } catch { return origin; }
}

function buildPermissionPrompt() {
  permEl = document.createElement('div');
  permEl.className = 'perm-prompt';
  permEl.setAttribute('role', 'alertdialog');
  permEl.setAttribute('aria-labelledby', 'perm-site');
  permEl.setAttribute('aria-describedby', 'perm-what');
  permSite = document.createElement('div');
  permSite.id = 'perm-site'; permSite.className = 'perm-site';
  permWhat = document.createElement('div');
  permWhat.id = 'perm-what'; permWhat.className = 'perm-what';
  const note = document.createElement('div');
  note.className = 'perm-note';
  note.textContent = 'Change this later in Settings.';
  const actions = document.createElement('div');
  actions.className = 'perm-actions';
  const block = document.createElement('button');
  block.type = 'button'; block.className = 'perm-block'; block.textContent = 'Block';
  permAllow = document.createElement('button');
  permAllow.type = 'button'; permAllow.className = 'perm-allow'; permAllow.textContent = 'Allow';
  block.addEventListener('click', () => answerPermission(false));
  permAllow.addEventListener('click', () => answerPermission(true));
  permEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); answerPermission(false); }
  });
  actions.append(block, permAllow);
  permEl.append(permSite, permWhat, note, actions);
  document.body.append(permEl);
}

function showNextPermission() {
  if (permCurrent || !permQueue.length) return;
  if (!permEl) buildPermissionPrompt();
  permCurrent = permQueue.shift();
  permSite.textContent = permissionSite(permCurrent.origin);
  permWhat.textContent = permCurrent.what;
  permEl.classList.add('show');
  // keyboard and screen-reader users land on the decision, not the page behind
  permAllow.focus({ preventScroll: true });
}

function answerPermission(allow) {
  const p = permCurrent;
  if (!p) return;
  permCurrent = null;
  permEl.classList.remove('show');
  // the card took keyboard focus from the page. A page that asked to read the
  // clipboard fails unless it is focused the moment the answer lands, so focus
  // it before the response rather than after.
  // navWcId, not getWebContentsId: a webview that is not attached yet throws,
  // and that would skip the response below and leave the shell prompt stuck
  const tab = p.wcId && tabs.find((t) => navWcId(t) === p.wcId);
  if (tab) { try { tab.webview.focus(); } catch {} }
  window.darkblood?.permissionResponse?.(p.id, allow);
  setTimeout(showNextPermission, REDUCED.matches ? 0 : 160);
}

function permissionRequest(req) {
  const id = Number(req && req.id);
  const origin = String((req && req.origin) || '');
  const what = String((req && req.what) || '');
  const kinds = Array.isArray(req && req.kinds) ? req.kinds : [];
  const wcId = Number(req && req.wcId) || 0;
  if (!id || !what || !kinds.length || (permCurrent && permCurrent.id === id) || permQueue.some((p) => p.id === id)) return;
  permQueue.push({ id, origin, what, wcId });
  showNextPermission();
}

function permissionCancel(id) {
  const n = Number(id);
  const i = permQueue.findIndex((p) => p.id === n);
  if (i >= 0) { permQueue.splice(i, 1); return; }
  if (permCurrent && permCurrent.id === n) {
    permCurrent = null;
    permEl?.classList.remove('show');
    setTimeout(showNextPermission, REDUCED.matches ? 0 : 160);
  }
}

const dlRows = new Map(); // id -> { row, fill, meta, btn }
let dlHideT = null;
const dlFmt = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

function dlSweep() {
  for (const [id, r] of dlRows) {
    const dead = r.state === 'done' || r.state === 'cancelled' || r.state === 'interrupted';
    if (dead && Date.now() - r.at > (r.state === 'done' ? 5000 : 3000)) {
      r.row.remove(); dlRows.delete(id);
    }
  }
  if (!dlRows.size) {
    clearTimeout(dlHideT);
    dlHideT = setTimeout(() => $('dlbar').classList.remove('show'), 350);
  }
}
setInterval(dlSweep, 700);

window.darkblood.onDownload((d) => {
  if (d.kind === 'toast') return hostToast(d.text);
  let r = dlRows.get(d.id);
  if (!r) {
    const row = document.createElement('div'); row.className = 'dl-row';
    const name = document.createElement('span'); name.className = 'dl-name'; name.textContent = d.name;
    const track = document.createElement('div'); track.className = 'dl-track';
    const fill = document.createElement('div'); fill.className = 'dl-fill'; track.append(fill);
    const meta = document.createElement('span'); meta.className = 'dl-meta';
    const btn = document.createElement('button'); btn.className = 'dl-btn';
    row.append(name, track, meta, btn);
    $('dlbar').append(row); $('dlbar').classList.add('show');
    r = { row, fill, meta, btn }; dlRows.set(d.id, r);
    btn.addEventListener('click', () => {
      if (r.state === 'done' && r.path) window.darkblood.dlOpen(r.path);
      else if (r.state === 'progress') window.darkblood.dlCancel(d.id);
    });
  }
  const state = d.state;
  r.state = state; r.at = Date.now(); r.path = d.path || '';
  if (state === 'progress') {
    const pct = d.total ? Math.round((d.received / d.total) * 100) : 0;
    r.fill.style.width = (d.total ? pct : 8) + '%';
    r.fill.classList.toggle('indet', !d.total);
    r.meta.textContent = d.total ? `${dlFmt(d.received)} / ${dlFmt(d.total)} · ${pct}%` : dlFmt(d.received) + '…';
    r.btn.textContent = '\u2715'; r.btn.title = 'Cancel';
    r.row.classList.remove('done');
  } else if (state === 'done') {
    r.fill.style.width = '100%'; r.fill.classList.remove('indet');
    r.meta.textContent = 'Done';
    r.btn.textContent = 'Show'; r.btn.title = 'Show in folder';
    r.row.classList.add('done');
  } else {
    r.fill.classList.remove('indet');
    r.meta.textContent = state === 'interrupted' ? 'Interrupted' : 'Cancelled';
    r.btn.textContent = '\u2715'; r.btn.title = 'Dismiss';
  }
});

// "+" turns into a tiny inline id field (prompt() is unsupported in Electron)
$('ext-add').addEventListener('click', () => {
  if ($('ext-id')) return;
  const inp = document.createElement('input');
  inp.id = 'ext-id'; inp.placeholder = 'Web Store id / URL'; inp.spellcheck = false;
  $('ext-add').before(inp); inp.focus();
  const done = () => inp.remove();
  inp.addEventListener('blur', done);
  inp.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') return done();
    if (e.key !== 'Enter' || !inp.value.trim()) return;
    const v = inp.value; inp.disabled = true;
    const res = await window.darkblood.extInstall(v);
    $('ext-add').title = res.ok ? `Installed ${res.name} — restart to apply` : `Install failed: ${res.error}`;
    done();
  });
});
