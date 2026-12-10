// Proton Pass loader: loads into one session only, never a private one, and
// adds the narrow Chrome polyfills. No Electron and no real extension files.
// Run with: npm test
const { EventEmitter } = require('events');
const vm = require('vm');
const {
  PROTON_PASS_ID, POLYFILL_JS, loadForSession, installPolyfill
} = require('../lib/extensions.js');

let fail = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond || !extra ? '' : ' — ' + extra));
  if (!cond) fail++;
};

function fakeSession(behaviour = 'ok') {
  const calls = [];
  const ses = {
    calls,
    extensions: {
      getExtension: () => null,
      loadExtension: async (dir, opts) => {
        calls.push({ dir, opts });
        if (behaviour === 'fail') throw new Error('manifest is broken');
        return { id: PROTON_PASS_ID, name: 'Proton Pass', manifest: { version: '1.45.0' } };
      }
    }
  };
  return ses;
}

const OK_DIR = '/repo/extensions/proton-pass';
const exists = () => true;

(async () => {
  // ---------- normal load ----------
  {
    const ses = fakeSession();
    const r = await loadForSession(ses, { dir: OK_DIR, enabled: true, exists });
    check('the extension loads into the session', r.ok === true && r.id === PROTON_PASS_ID);
    check('the version is reported', r.version === '1.45.0', String(r.version));
    check('the unpacked folder is used', ses.calls.length === 1 && ses.calls[0].dir === OK_DIR);
    check('file access stays off', ses.calls[0].opts.allowFileAccess === false);
  }

  // ---------- a private session never gets it ----------
  {
    const ses = fakeSession();
    const r = await loadForSession(ses, { dir: OK_DIR, enabled: true, isPrivate: true, exists });
    check('a private session is refused', r.skipped === true && r.ok === false);
    check('a private session is never asked to load it', ses.calls.length === 0);
  }

  // ---------- the setting ----------
  {
    const ses = fakeSession();
    const r = await loadForSession(ses, { dir: OK_DIR, enabled: false, exists });
    check('the setting can keep it off', r.skipped === true && /Settings/.test(r.reason));
    check('an off setting never loads it', ses.calls.length === 0);
  }

  // ---------- missing files ----------
  {
    const ses = fakeSession();
    const r = await loadForSession(ses, { dir: OK_DIR, enabled: true, exists: () => false });
    check('missing files are reported', r.skipped === true && /not installed/.test(r.reason));
    check('missing files never load it', ses.calls.length === 0);
  }

  // ---------- a broken extension ----------
  {
    const ses = fakeSession('fail');
    const r = await loadForSession(ses, { dir: OK_DIR, enabled: true, exists });
    check('a load error is returned, not thrown', r.ok === false && /manifest is broken/.test(r.error));
  }

  // ---------- the polyfills ----------
  {
    const chrome = {};
    vm.runInNewContext(POLYFILL_JS, { chrome, setTimeout, clearTimeout, Map, Promise, Date, Object, String, Array });
    check('alarms are added', !!chrome.alarms && typeof chrome.alarms.create === 'function');
    check('storage.session is added', !!(chrome.storage && chrome.storage.session && chrome.storage.session.get));
    check('permissions are added', !!chrome.permissions && typeof chrome.permissions.contains === 'function');
    check('offscreen is added', !!chrome.offscreen && typeof chrome.offscreen.createDocument === 'function');
    check('webNavigation is added', !!chrome.webNavigation && typeof chrome.webNavigation.onCommitted.addListener === 'function');
    check('an existing API is not replaced', (() => {
      const c = { alarms: { create() { return 'real'; } } };
      vm.runInNewContext(POLYFILL_JS, { chrome: c, setTimeout, clearTimeout, Map, Promise, Date, Object, String, Array });
      return c.alarms.create() === 'real';
    })());
    const got = await chrome.storage.session.get(['missing']);
    check('the storage shim answers', JSON.stringify(got) === '{}');
  }

  // ---------- the injection stays on the extension ----------
  {
    const calls = [];
    const contents = new EventEmitter();
    contents.getURL = () => 'chrome-extension://' + PROTON_PASS_ID + '/popup.html';
    contents.executeJavaScript = (code) => { calls.push(code); return Promise.resolve(); };
    installPolyfill(contents, PROTON_PASS_ID);
    contents.emit('dom-ready');
    check('the polyfill reaches the extension popup', calls.length === 1);
  }
  {
    const calls = [];
    const contents = new EventEmitter();
    contents.getURL = () => 'https://example.test/login';
    contents.executeJavaScript = (code) => { calls.push(code); return Promise.resolve(); };
    installPolyfill(contents, PROTON_PASS_ID);
    contents.emit('dom-ready');
    check('a web page never gets the polyfill', calls.length === 0);
  }

  console.log(fail ? `\n${fail} check(s) failed` : '\nall checks passed');
  process.exit(fail ? 1 : 0);
})();
