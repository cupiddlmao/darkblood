// Keeps the display awake while the tab on screen plays a video.
//
// Chrome and Brave block display sleep for a visible tab that plays video.
// Electron only has a process-wide powerSaveBlocker, so this tracker keeps one
// blocker per guest webContents and moves it when the user switches tabs.
//
// Rules:
//   - only the active (on-screen) tab counts, and only while its window is shown
//   - audio-only playback never blocks: a music tab must still let the screen off
//   - pause, end, navigation, crash and close release at once
//   - a page whose player cannot be seen from the top document (an iframe, a
//     canvas player) still counts on the media events alone
//   - one 5 s fallback probe covers players that do not fire those events
//
// The probe only reads state; it never polls faster than FALLBACK_MS and the
// timer runs only while a tab is on screen.

const FALLBACK_MS = 5000;

// Returns 'video', 'audio' or 'none'. A video must be playing, unpaused, have
// data and occupy a real box: a hidden or 0x0 element is not something the user
// is watching.
const PROBE_JS = `(() => {
  try {
    for (const v of document.querySelectorAll('video')) {
      if (v.paused || v.ended || v.readyState < 2) continue;
      const r = v.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      return 'video';
    }
    for (const a of document.querySelectorAll('audio')) {
      if (!a.paused && !a.ended) return 'audio';
    }
    return 'none';
  } catch (e) { return 'none'; }
})()`;

// blocker: { start(type) -> id, stop(id) } — powerSaveBlocker in the app.
function createMediaSleepTracker(blocker, opts = {}) {
  const log = opts.log || (() => {});
  const tabs = new Map();   // guest webContents id -> { wc, playing, kind, blockId }
  const wired = new WeakSet();
  let activeId = 0;
  let windowVisible = true;
  let pollT = null;

  const release = (st) => {
    if (st.blockId === null) return;
    try { blocker.stop(st.blockId); } catch {}
    st.blockId = null;
    log('released ' + st.id);
  };

  // A tab wants the display on when it is the one on screen, its window is
  // shown, and it plays something that is not just sound.
  const wanted = (id) => {
    const st = tabs.get(id);
    if (!st || !st.playing) return false;
    if (st.kind === 'audio') return false;
    return id === activeId && windowVisible;
  };

  function sync(id) {
    const st = tabs.get(id);
    if (!st) return;
    if (wanted(id)) {
      if (st.blockId === null) {
        st.blockId = blocker.start('prevent-display-sleep');
        log('blocked ' + id);
      }
    } else {
      release(st);
    }
  }

  function syncAll() {
    for (const id of tabs.keys()) sync(id);
  }

  // Ask the page what it is playing. The answer also catches a video that
  // ended or paused without an event (an ad that finishes in place).
  function ask(id) {
    const st = tabs.get(id);
    if (!st || !st.wc) return;
    let p;
    try { p = st.wc.executeJavaScript(PROBE_JS, true); } catch { return; }
    Promise.resolve(p).then((kind) => {
      const cur = tabs.get(id);
      if (!cur || cur !== st) return;
      const k = kind === 'video' || kind === 'audio' ? kind : 'none';
      if (k === 'none') {
        // Nothing visible plays. If the probe never saw the player, it may live
        // in an iframe, so keep what the media events said.
        if (cur.kind !== 'unknown') cur.playing = false;
      } else {
        cur.playing = true;
        cur.kind = k;
      }
      sync(id);
    }).catch(() => {});
  }

  function reset(id) {
    const st = tabs.get(id);
    if (!st) return;
    st.playing = false;
    st.kind = 'unknown';
    release(st);
  }

  function drop(id) {
    const st = tabs.get(id);
    if (!st) return;
    tabs.delete(id);
    release(st);
  }

  function syncPoll() {
    const need = !!activeId && windowVisible;
    if (need && !pollT) {
      pollT = setInterval(() => { if (activeId && windowVisible) ask(activeId); }, FALLBACK_MS);
      pollT.unref?.();
    } else if (!need && pollT) {
      clearInterval(pollT);
      pollT = null;
    }
  }

  return {
    // Track one guest. Safe to call twice for the same webContents.
    attach(contents) {
      if (!contents || wired.has(contents)) return;
      wired.add(contents);
      const id = contents.id;
      const st = { id, wc: contents, playing: false, kind: 'unknown', blockId: null };
      tabs.set(id, st);
      contents.on('media-started-playing', () => {
        const cur = tabs.get(id);
        if (!cur) return;
        cur.playing = true;
        cur.kind = 'unknown';   // until the probe says video or audio
        sync(id);
        ask(id);
      });
      contents.on('media-paused', () => {
        const cur = tabs.get(id);
        if (!cur) return;
        cur.playing = false;
        cur.kind = 'unknown';
        sync(id);
      });
      // a top-level navigation ends whatever the old page was playing
      contents.on('did-navigate', () => reset(id));
      contents.on('render-process-gone', () => reset(id));
      contents.once('destroyed', () => drop(id));
    },

    // The guest the user is looking at. 0 = no tab.
    setActive(id) {
      const n = Number(id) || 0;
      if (n === activeId) return;
      const prev = activeId;
      activeId = n;
      if (prev) sync(prev);
      if (n) { sync(n); ask(n); }
      syncPoll();
    },

    // A shown window keeps video on screen; a hidden or minimized one does not.
    setWindowVisible(on) {
      const v = !!on;
      if (v === windowVisible) return;
      windowVisible = v;
      syncAll();
      if (v && activeId) ask(activeId);
      syncPoll();
    },

    // one fallback round, also used by the test to avoid waiting 5 s
    poll() {
      if (activeId && windowVisible) ask(activeId);
    },

    dispose() {
      if (pollT) { clearInterval(pollT); pollT = null; }
      for (const st of tabs.values()) release(st);
      tabs.clear();
      activeId = 0;
    }
  };
}

module.exports = { createMediaSleepTracker, PROBE_JS, FALLBACK_MS };
