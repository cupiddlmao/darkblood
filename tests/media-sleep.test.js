// Display sleep: one powerSaveBlocker per tab that plays video, released the
// moment the video pauses, the tab closes, crashes or navigates away, the user
// switches tabs, or the window hides. Uses a fake powerSaveBlocker and fake
// guest webContents, so no display or Electron is touched.
// Run with: npm test
const { EventEmitter } = require('events');
const { createMediaSleepTracker, FALLBACK_MS } = require('../lib/media-sleep.js');

let fail = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond || !extra ? '' : ' — ' + extra));
  if (!cond) fail++;
};
const flush = () => new Promise((r) => setImmediate(r));

function makeBlocker() {
  let next = 0;
  const active = new Set();
  const calls = [];
  return {
    active, calls,
    start(type) {
      calls.push('start:' + type);
      const id = ++next;
      active.add(id);
      return id;
    },
    stop(id) {
      calls.push('stop:' + id);
      active.delete(id);
    }
  };
}

function makeGuest(id, probe = 'video') {
  const wc = new EventEmitter();
  wc.id = id;
  wc.probe = probe;
  wc.executeJavaScript = async () => wc.probe;
  wc.isDestroyed = () => false;
  return wc;
}

function setup() {
  const blocker = makeBlocker();
  const tracker = createMediaSleepTracker(blocker);
  return { blocker, tracker };
}

(async () => {
  // ---------- start and pause ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(11);
    tracker.attach(a);
    tracker.setActive(11);
    check('nothing is blocked before playback', blocker.active.size === 0);
    a.emit('media-started-playing');
    check('the start event blocks at once', blocker.active.size === 1);
    await flush();
    check('display sleep is blocked for a playing video', blocker.active.size === 1);
    check('the blocker type keeps the display on', blocker.calls.includes('start:prevent-display-sleep'));
    a.emit('media-paused');
    check('pause releases the blocker', blocker.active.size === 0);
    check('stop uses the id that was started', blocker.calls.filter((c) => c.startsWith('stop:')).length === 1);
    tracker.dispose();
  }

  // ---------- tab close ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(21);
    tracker.attach(a);
    tracker.setActive(21);
    a.emit('media-started-playing');
    await flush();
    check('video blocks before the tab closes', blocker.active.size === 1);
    a.emit('destroyed');
    check('closing the tab releases the blocker', blocker.active.size === 0);
    tracker.dispose();
  }

  // ---------- crash and navigation ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(31);
    tracker.attach(a);
    tracker.setActive(31);
    a.emit('media-started-playing');
    await flush();
    a.emit('render-process-gone');
    check('a crashed tab releases the blocker', blocker.active.size === 0);
    a.emit('media-started-playing');
    await flush();
    a.emit('did-navigate');
    check('a navigation releases the blocker', blocker.active.size === 0);
    tracker.dispose();
  }

  // ---------- audio only ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(41, 'audio');
    tracker.attach(a);
    tracker.setActive(41);
    a.emit('media-started-playing');
    await flush();
    check('audio-only playback does not block display sleep', blocker.active.size === 0);
    // the same tab starts a video later: that one counts
    a.probe = 'video';
    a.emit('media-started-playing');
    await flush();
    check('a video in the same tab blocks', blocker.active.size === 1);
    tracker.dispose();
  }

  // ---------- a background tab never holds the blocker ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(51, 'none');   // idle tab: the probe sees no video
    const b = makeGuest(52);
    tracker.attach(a);
    tracker.attach(b);
    tracker.setActive(51);
    b.emit('media-started-playing');
    await flush();
    check('a hidden tab that plays does not block', blocker.active.size === 0);
    tracker.dispose();
  }

  // ---------- switching between two playing videos ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(61);
    const b = makeGuest(62);
    tracker.attach(a);
    tracker.attach(b);
    tracker.setActive(61);
    a.emit('media-started-playing');
    b.emit('media-started-playing');
    await flush();
    check('only the visible tab blocks', blocker.active.size === 1);
    tracker.setActive(62);
    await flush();
    check('switching tabs keeps exactly one blocker', blocker.active.size === 1);
    check('the old tab was released', blocker.calls.filter((c) => c.startsWith('stop:')).length === 1);
    check('the new tab was started', blocker.calls.filter((c) => c.startsWith('start:')).length === 2);
    tracker.setActive(61);
    await flush();
    check('switching back starts the first video again', blocker.active.size === 1);
    tracker.setActive(0);
    check('no active tab releases the blocker', blocker.active.size === 0);
    tracker.dispose();
  }

  // ---------- window hidden or minimized ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(71);
    tracker.attach(a);
    tracker.setActive(71);
    a.emit('media-started-playing');
    await flush();
    check('a shown window blocks for the video', blocker.active.size === 1);
    tracker.setWindowVisible(false);
    check('hiding the window releases the blocker', blocker.active.size === 0);
    tracker.setWindowVisible(true);
    await flush();
    check('showing the window blocks again', blocker.active.size === 1);
    tracker.dispose();
  }

  // ---------- an ad that ends without an event: the 5 s fallback ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(81, 'video');
    tracker.attach(a);
    tracker.setActive(81);
    a.emit('media-started-playing');
    await flush();
    check('the video blocks first', blocker.active.size === 1);
    a.probe = 'none';          // the player ended without media-paused
    tracker.poll();
    await flush();
    check('the fallback check releases an ended video', blocker.active.size === 0);
    tracker.dispose();
  }

  // ---------- a player the probe cannot see (an iframe) ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(91, 'none');
    tracker.attach(a);
    tracker.setActive(91);
    a.emit('media-started-playing');
    await flush();
    check('an iframe player still blocks on the media event', blocker.active.size === 1);
    tracker.poll();
    await flush();
    check('a probe that sees no player does not release it', blocker.active.size === 1);
    a.emit('media-paused');
    check('the pause event still releases it', blocker.active.size === 0);
    tracker.dispose();
  }

  // ---------- the fallback never runs faster than 5 s ----------
  check('the fallback interval is at least 5 s', FALLBACK_MS >= 5000, String(FALLBACK_MS));

  // ---------- quit releases everything ----------
  {
    const { blocker, tracker } = setup();
    const a = makeGuest(101);
    tracker.attach(a);
    tracker.setActive(101);
    a.emit('media-started-playing');
    await flush();
    tracker.dispose();
    check('dispose releases every blocker', blocker.active.size === 0);
  }

  console.log(fail ? `\n${fail} check(s) failed` : '\nall checks passed');
  process.exit(fail ? 1 : 0);
})();
