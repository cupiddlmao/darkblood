const $ = (id) => document.getElementById(id);
// no __dirname here (contextIsolation) — resolve newtab.html relative to this page
const NEW_TAB = new URL('newtab.html', window.location.href).href;

let nextId = 0;
let tabs = [];          // { id, webview, title, url }
let active = null;

/* ---------- extensions: tab plumbing for electron-chrome-extensions ---------- */

window.addEventListener('DOMContentLoaded', () => {
  window.darkblood?.onExtCreateTab?.((url) => {
    const t = createTab(url || undefined);
    t.pendingExtReply = true;
  });
});

/* ---------- tab lifecycle ---------- */

function createTab(url = NEW_TAB) {
  const id = ++nextId;
  const tab = { id, webview: null, title: 'New Tab', url: '', created: Date.now() };
  tabs.push(tab);
  tab.webview = attachWebview(tab, url);
  activate(tab.id);
  return tab;
}

// build + wire a webview for a tab (also used to wake a sleeping tab)
function attachWebview(tab, url) {
  const webview = document.createElement('webview');
  webview.partition = 'persist:main';   // must come before src
  webview.src = url;
  webview.classList.add('hidden');
  $('views').appendChild(webview);

  webview.addEventListener('dom-ready', () => {
    webview.classList.remove('hidden');
    // guest webContents id only resolves after dom-ready
    try {
      const id = webview.getWebContentsId();
      window.darkblood?.extAddTab?.(id);
      if (tab.id === active) window.darkblood?.extSelectTab?.(id);
      if (tab.pendingExtReply) {
        tab.pendingExtReply = false;
        window.darkblood?.extTabCreated?.(id);
      }
    } catch {}
  });
  webview.addEventListener('page-title-updated', (e) => { tab.title = e.title; renderTabs(); });
  webview.addEventListener('page-favicon-updated', (e) => { tab.favicon = e.favUrl; renderTabs(); });
  webview.addEventListener('did-navigate', (e) => {
    if (e.url.startsWith('file://') && e.url.endsWith('newtab.html')) return;
    tab.url = e.url;
    if (tab.id === active) { $('url').value = e.url; refreshShield(); refreshBookmark(); window.darkblood?.reportActive?.(e.url); }
    window.darkblood?.historyAdd?.(e.url, tab.title);
    loadSponsorBlock(tab);
    scheduleSave();
  });
  webview.addEventListener('did-navigate-in-page', (e) => {
    if (e.isMainFrame) {
      tab.url = e.url;
      if (tab.id === active) $('url').value = e.url;
      loadSponsorBlock(tab);
      scheduleSave();
    }
  });
  webview.addEventListener('update-target-url', (e) => { $('statusbar').textContent = e.url; });
  webview.addEventListener('dom-ready', () => {
    webview.executeJavaScript(SB_HOOK, true).catch(() => {});
  });
  // the hook can already be installed in an SPA page — refresh it so the
  // new hook code takes effect without a restart
  webview.addEventListener('did-navigate', () => {
    webview.executeJavaScript(SB_HOOK, true).catch(() => {});
  });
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

  return webview;
}

/* ---------- tab sleeping ---------- */

const SLEEP_AFTER_MS = 15 * 60 * 1000;   // park background tabs after 15 min

function sleepTab(tab) {
  if (tab.sleeping || !tab.webview) return;
  tab.sleeping = true;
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
  renderTabs();
}

function wakeTab(tab) {
  if (!tab.sleeping) return;
  tab.sleeping = false;
  tab.placeholder?.remove();
  tab.placeholder = null;
  tab.webview = attachWebview(tab, tab.url || NEW_TAB);
  activate(tab.id);
}

function isPlayingMedia(tab) {
  if (!tab.webview) return Promise.resolve(false);
  return tab.webview.executeJavaScript(
    "[...document.querySelectorAll('audio,video')].some(m => !m.paused && !m.muted)", true)
    .catch(() => false);
}

setInterval(async () => {
  for (const t of tabs) {
    if (t.id === active || t.sleeping || !t.webview) continue;
    if (Date.now() - Math.max(t.lastActive || 0, t.created) < SLEEP_AFTER_MS) continue;
    if (await isPlayingMedia(t)) continue;
    sleepTab(t);
  }
}, 60000);

function closeTab(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i === -1) return;
  try { window.darkblood?.extRemoveTab?.(tabs[i].webview.getWebContentsId()); } catch {}
  tabs[i].webview.remove();
  tabs.splice(i, 1);
  scheduleSave();
  if (tabs.length === 0) { window.darkblood.win('close'); return; }
  activate(tabs[Math.max(0, i - 1)].id);
}

function activate(id) {
  const t = tabs.find((x) => x.id === id);
  if (t?.sleeping) { wakeTab(t); return; }   // switching to a sleeping tab wakes it
  active = id;
  for (const x of tabs) {
    x.webview?.classList.toggle('hidden', x.id !== id);
    x.placeholder?.classList.toggle('hidden', x.id !== id);
  }
  $('url').value = t && t.url ? t.url : '';
  $('url').placeholder = t?.webview.src.startsWith('file://') ? 'Search or enter address' : '';
  if (t) t.lastActive = Date.now();
  window.darkblood?.reportActive?.(t?.url || '');
  updateNav();
  refreshShield();
  refreshBookmark();
  renderTabs();
}

/* ---------- shields ---------- */

function styleShield(on) {
  $('btn-shield').classList.toggle('off', !on);
  $('btn-shield').title = on ? 'Shields on for this site — click to disable'
                             : 'Shields OFF for this site — click to re-enable';
}
async function refreshShield() {
  const t = tabs.find((x) => x.id === active);
  const url = t && (t.url || t.webview.src);
  if (!url || url.startsWith('file://')) { styleShield(true); return; }
  try { styleShield(await window.darkblood.shieldsState(url)); }
  catch { styleShield(true); }
}

$('btn-shield').addEventListener('click', async () => {
  const t = tabs.find((x) => x.id === active);
  const url = t && (t.url || t.webview.src);
  if (!url || url.startsWith('file://')) return;
  const on = await window.darkblood.shieldsToggle(url);
  styleShield(on);
  t.webview.reload();     // blocking applies to new requests
});

/* ---------- rendering ---------- */

function renderTabs() {
  const el = $('tabs');
  el.replaceChildren(
    ...tabs.map((t) => {
      const d = document.createElement('div');
      d.className = 'tab' + (t.id === active ? ' active' : '');
      d.innerHTML = `
        ${t.favicon ? `<img class="favicon" src="${t.favicon}" />`
                    : `<svg class="favicon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/></svg>`}
        <span class="title"></span>
        <button class="close">✕</button>`;
      d.querySelector('.title').textContent = t.title;
      d.addEventListener('mousedown', (e) => { if (!e.target.closest('.close')) activate(t.id); });
      d.querySelector('.close').addEventListener('click', () => closeTab(t.id));
      return d;
    })
  );
}

function updateNav() {
  const t = tabs.find((x) => x.id === active);
  if (!t) return;
  if (!t.webview) { $('btn-back').disabled = true; $('btn-forward').disabled = true; return; }
  const nav = t.webview.navigationHistory;
  $('btn-back').disabled = !nav?.canGoBack();
  $('btn-forward').disabled = !nav?.canGoForward();
}

/* ---------- navigation ---------- */

const isUrl = (s) =>
  /^https?:\/\//.test(s) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s) || s.startsWith('localhost');

function navigate(input) {
  const t = tabs.find((x) => x.id === active);
  if (!t) return;
  const q = input.trim();
  if (!q) return;
  const url = isUrl(q) ? (/^https?:\/\//.test(q) ? q : 'https://' + q) : 'https://duckduckgo.com/?q=' + encodeURIComponent(q);
  t.webview.loadURL(url);
  t.webview.focus();
}

/* ---------- wiring ---------- */

$('btn-new-tab').addEventListener('click', () => createTab());
$('btn-back').addEventListener('click', () => tabs.find((x) => x.id === active)?.webview.navigationHistory?.goBack());
$('btn-forward').addEventListener('click', () => tabs.find((x) => x.id === active)?.webview.navigationHistory?.goForward());
$('btn-reload').addEventListener('click', () => tabs.find((x) => x.id === active)?.webview.reload());
$('win-min').addEventListener('click', () => window.darkblood.win('minimize'));
$('win-max').addEventListener('click', () => window.darkblood.win('maximize'));
$('win-close').addEventListener('click', () => window.darkblood.win('close'));

$('url').addEventListener('keydown', (e) => {
  if (omni.classList.contains('open') && omniItems.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); omniSel = (omniSel + 1) % omniItems.length; renderOmni(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); omniSel = (omniSel - 1 + omniItems.length) % omniItems.length; renderOmni(); return; }
    if (e.key === 'Enter' && omniSel >= 0) { e.preventDefault(); pick(omniItems[omniSel]); return; }
  }
  if (e.key === 'Enter') { hideOmni(); navigate($('url').value); }
  if (e.key === 'Escape') { hideOmni(); $('url').blur(); tabs.find((x) => x.id === active)?.webview.focus(); }
});
$('url').addEventListener('focus', () => $('url').select());

window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey;
  if (mod && e.key === 't') { e.preventDefault(); createTab(); }
  else if (mod && e.key === 'w') { e.preventDefault(); closeTab(active); }
  else if (mod && e.key === 'l') { e.preventDefault(); $('url').focus(); }
  else if (mod && e.key === 'r') { e.preventDefault(); tabs.find((x) => x.id === active)?.webview.reload(); }
  else if (mod && e.key === 'd') { e.preventDefault(); toggleBookmark(); }
  else if (mod && e.key === 'f') { e.preventDefault(); openFind(); }
  else if (mod && e.shiftKey && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    const v = localStorage.getItem('bmbar-hidden') === '1' ? '0' : '1';
    localStorage.setItem('bmbar-hidden', v);
    renderBookmarkBar();
  }
  else if (e.altKey && e.key === 'ArrowLeft') tabs.find((x) => x.id === active)?.webview.navigationHistory?.goBack();
  else if (e.altKey && e.key === 'ArrowRight') tabs.find((x) => x.id === active)?.webview.navigationHistory?.goForward();
});

if (window.darkblood?.onNewTab) window.darkblood.onNewTab((url) => createTab(url));
else console.error('preload API missing — window.darkblood is undefined');
window.darkblood?.shieldsState && refreshShield();

window.darkblood?.onNavigateActive?.((url) => {
  const t = tabs.find((x) => x.id === active);
  if (t && t.webview) t.webview.loadURL(url);
});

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
  try {
    await tab.webview.executeJavaScript(
      'window.__sbSegs = ' + JSON.stringify(segs) + ';', true);
  } catch {}
}

// one-time hook inside the guest page: watches the <video> element and seeks
// past any loaded segment; SPA navigation just swaps window.__sbSegs
const SB_HOOK = `(() => {
  if (window.__sbInstalled) return;
  window.__sbInstalled = true;
  const catLabel = { sponsor: 'sponsor', selfpromo: 'self-promo', interaction: 'subscribe nag',
    intro: 'intro', outro: 'outro', preview: 'recap' };
  let toastT = null;
  function showToast(seg) {
    const old = document.getElementById('__sb_toast'); old && old.remove();
    const toast = document.createElement('div');
    toast.id = '__sb_toast';
    toast.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:99999;' +
      'background:#171321;border:1px solid #eb6f92;color:#e8def5;padding:8px 14px;' +
      'border-radius:10px;font:12px Roboto,sans-serif;opacity:0;transition:opacity .25s;';
    toast.textContent = '\\u23ED Skipped ' + (catLabel[seg.category] || seg.category) +
      ' (' + Math.max(1, Math.round(seg.end - seg.start)) + 's)';
    document.body.appendChild(toast);
    requestAnimationFrame(() => { toast.style.opacity = '1'; });
    clearTimeout(toastT);
    toastT = setTimeout(() => { toast.style.opacity = '0'; }, 2200);
  }
  setInterval(() => {
    // youtube in-stream ads: network blocking can't always separate ad video
    // from content video, so force-finish the ad + hit the skip button
    const player = document.getElementById('movie_player');
    if (player && player.classList.contains('ad-showing')) {
      const av = document.querySelector('video');
      if (av) { try { av.currentTime = av.duration || 1e5; } catch {} }
      const skip = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button');
      skip && skip.click();
      return;
    }
    const segs = window.__sbSegs || [];
    const v = document.querySelector('video');
    if (!v || !segs.length) return;
    for (const s of segs) {
      if (v.currentTime >= s.start && v.currentTime < s.end - 0.05) {
        v.currentTime = s.end;
        showToast(s);
        break;
      }
    }
  }, 300);
})();`;

// shields badge
if (window.darkblood?.onShields) window.darkblood.onShields((count) => {
  const badge = $('shield-count');
  badge.textContent = count > 999 ? '1k+' : count;
  $('btn-shield').title = `Shields on — ${count} request${count === 1 ? '' : 's'} blocked this session`;
});

// ---------- bookmarks ----------

async function refreshBookmark() {
  const t = tabs.find((x) => x.id === active);
  const url = t && (t.url || t.webview.src);
  let marked = false;
  if (url && !url.startsWith('file://')) {
    try { marked = await window.darkblood.bookmarkState(url); } catch {}
  }
  $('btn-star').classList.toggle('marked', marked);
}

async function toggleBookmark() {
  const t = tabs.find((x) => x.id === active);
  const url = t && (t.url || t.webview.src);
  if (!url || url.startsWith('file://')) return;
  const marked = await window.darkblood.bookmarkToggle(url, t.title);
  $('btn-star').classList.toggle('marked', marked);
  renderBookmarkBar();
}

// ---------- bookmarks bar ----------

async function renderBookmarkBar() {
  const bar = $('bmbar');
  const list = await (window.darkblood?.bookmarksList?.() ?? []);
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
  findTab?.webview.stopFindInPage('clearSelection');
  $('findbar').classList.remove('open');
  $('find-count').textContent = '';
}

let findT = null;
$('find-input').addEventListener('input', () => {
  clearTimeout(findT);
  findT = setTimeout(() => {
    const q = $('find-input').value;
    if (!q) { findTab?.webview.stopFindInPage('clearSelection'); $('find-count').textContent = ''; return; }
    findTab?.webview.findInPage(q);
  }, 120);
});
$('find-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    findTab?.webview.findInPage($('find-input').value, { findNext: true, forward: !e.shiftKey });
  } else if (e.key === 'Escape') {
    closeFind();
    findTab?.webview.focus();
  }
});
$('find-close').addEventListener('click', () => { closeFind(); findTab?.webview.focus(); });

// ---------- session save/restore ----------

$('btn-star').addEventListener('click', toggleBookmark);

// ---------- omni-box suggestions ----------

const omni = $('omni');
const normHost = (u) => u.replace(/^https?:\/\/(www\.)?/, '').slice(0, 40);
let omniItems = [], omniSel = -1, omniT = null;

function hideOmni() {
  omni.classList.remove('open');
  omniSel = -1;
}

function pick(item) {
  hideOmni();
  $('url').value = item.url;
  navigate(item.url);
}

function renderOmni() {
  if (!omniItems.length) { hideOmni(); return; }
  omni.classList.add('open');
  const r = $('url-pill').getBoundingClientRect();
  omni.style.left = r.left + 'px';
  omni.style.right = (window.innerWidth - r.right) + 'px';
  omni.style.top = (r.bottom + 6) + 'px';
  omni.replaceChildren(...omniItems.map((it, i) => {
    const d = document.createElement('div');
    d.className = 'omni-item' + (i === omniSel ? ' sel' : '');
    const ico = { bookmark: '★', history: '◷' }[it.type] || '';
    d.innerHTML = `<span class="ico">${ico}</span><span class="t"></span><span class="u"></span>`;
    d.querySelector('.t').textContent = it.title;
    d.querySelector('.u').textContent = normHost(it.url);
    d.addEventListener('mousedown', (e) => { e.preventDefault(); pick(it); });
    return d;
  }));
}

$('url').addEventListener('input', () => {
  clearTimeout(omniT);
  omniT = setTimeout(async () => {
    const q = $('url').value;
    if (!q.trim()) { omniItems = []; renderOmni(); return; }
    omniItems = await window.darkblood.omniSuggest(q);
    omniSel = -1;
    renderOmni();
  }, 120);
});

// ---------- session save/restore ----------

let saveT = null;
function scheduleSave() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    window.darkblood?.sessionSave?.(tabs
      .filter((t) => t.url && !t.url.includes('newtab.html'))
      .map((t) => ({ url: t.url, title: t.title })));
  }, 300);
}
window.addEventListener('beforeunload', scheduleSave);

// ---------- startup: restore session or start fresh ----------

(async () => {
  let saved = [];
  try { saved = (await window.darkblood?.sessionGet?.()) || []; } catch {}
  saved = saved.filter((t) => t.url && !t.url.includes('newtab.html')).slice(0, 20);
  if (saved.length) {
    for (const t of saved) {
      const tab = createTab(t.url);
      if (t.title) tab.title = t.title;
    }
    renderTabs();
  } else {
    createTab();
  }
  renderBookmarkBar();
})();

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
