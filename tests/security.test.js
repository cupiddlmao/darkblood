// Security boundaries that must not regress:
//  - only real dbapp://browser pages get the privileged relays
//  - the dbapp file server stays inside the app dir and serves only UI assets
//  - a page only sees passkeys for its own host (or a parent rpId)
//  - Electron permissions are denied unless explicitly allowed
// Run with: npm test
const path = require('path');
const { appPage, relayBatch } = require('../hooks.js');
const { resolveDbappPath, isDbappAsset, isDbappUrl, isShellUrl } = require('../lib/dbapp-path.js');
const { passkeyHost, hostMatchesRpId } = require('../lib/passkey-host.js');
const { isPermissionAllowed, needsPrompt, mediaOrigin, mediaTypesOf } = require('../lib/permissions.js');
const { keyringState } = require('../lib/keyring.js');
const { isGoogleUrl } = require('../lib/google-host.js');

let fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) fail++; };

// ---- relay gate ----
check('accepts the real settings page', appPage('dbapp://browser/settings.html', 'settings.html'));
check('accepts a query on a real page', appPage('dbapp://browser/history.html?x=1', 'history.html'));
check('rejects an https page that ends in settings.html', !appPage('https://evil.example/settings.html', 'settings.html'));
check('rejects a dbapp page on another host', !appPage('dbapp://evil/settings.html', 'settings.html'));
check('rejects a different internal page', !appPage('dbapp://browser/scripts.html', 'settings.html'));
check('rejects a path that merely contains the name', !appPage('dbapp://browser/x/settings.html', 'settings.html'));
check('rejects a malformed URL', !appPage('not a url', 'settings.html'));

// One relay poll: the URL and the queue come from the same read.
check('a relay poll on the app page hands over its queue',
  JSON.stringify(relayBatch({ href: 'dbapp://browser/settings.html', reqs: [{ id: 1 }] }, 'settings.html')) ===
  JSON.stringify([{ id: 1 }]));
check('a relay poll on the app page with an empty queue is not a stop',
  Array.isArray(relayBatch({ href: 'dbapp://browser/settings.html', reqs: [] }, 'settings.html')));
check('a relay stops once the page has navigated to a web page',
  relayBatch({ href: 'https://evil.example/', reqs: [{ id: 1 }] }, 'settings.html') === null);
check('a relay stops on another app page',
  relayBatch({ href: 'dbapp://browser/history.html', reqs: [{ id: 1 }] }, 'settings.html') === null);
check('a relay stops on a malformed snapshot',
  relayBatch(null, 'settings.html') === null && relayBatch('x', 'settings.html') === null);

// ---- Google hosts for client-hint headers ----
check('google.com and its country domains are Google',
  isGoogleUrl('https://www.google.com/') && isGoogleUrl('https://accounts.google.de/x') &&
  isGoogleUrl('https://google.co.uk/') && isGoogleUrl('https://www.google.com.au/'));
check('Google content hosts are Google',
  isGoogleUrl('https://lh3.googleusercontent.com/a') && isGoogleUrl('https://fonts.gstatic.com/s'));
check('a lookalike under another domain is not Google',
  !isGoogleUrl('https://google.bad.com/') && !isGoogleUrl('https://google.evil.example/') &&
  !isGoogleUrl('https://notgoogle.com/') && !isGoogleUrl('https://evilgoogle.com/'));
check('a non-web URL is not Google', !isGoogleUrl('not a url'));

// ---- dbapp file server ----
const root = path.resolve(__dirname, '..');
check('resolves a UI file inside the app',
  resolveDbappPath(root, 'settings.html') === path.join(root, 'settings.html'));
check('rejects a sibling with the same prefix',
  resolveDbappPath(root, '../darkblood2/secret') === null);
check('rejects encoded traversal after decoding',
  resolveDbappPath(root, '../darkblood-backup/x') === null);
check('rejects an absolute path', resolveDbappPath(root, '/etc/passwd') === null);
check('allows a normal in-tree path',
  resolveDbappPath(root, 'lib/store.js') === path.join(root, 'lib/store.js'));
check('serves the shipped UI assets',
  isDbappAsset('index.html') && isDbappAsset('style.css') && isDbappAsset('renderer.js'));
check('does not serve source or dependencies',
  !isDbappAsset('main.js') && !isDbappAsset('package.json') && !isDbappAsset('lib/store.js'));
check('serves the UI only on dbapp://browser',
  isDbappUrl('dbapp://browser/index.html?url=x') && !isDbappUrl('dbapp://evil/index.html') &&
  !isDbappUrl('https://browser/index.html') && !isDbappUrl('dbapp://browser.evil/index.html'));
check('isDbappUrl is empty-safe',
  !isDbappUrl('') && !isDbappUrl(null) && !isDbappUrl('not a url'));
check('the shell loads only the browser UI',
  isShellUrl('dbapp://browser/index.html?url=x') && !isShellUrl('https://evil.example/') &&
  !isShellUrl('dbapp://evil/index.html') && !isShellUrl('dbapp://browser/settings.html'));

// ---- passkey scoping ----
check('passkeyHost lowercases the hostname',
  passkeyHost('https://WWW.Example.COM/login') === 'www.example.com');
check('passkeyHost is empty for a bad URL', passkeyHost('nope') === '');
check('host matches its own rpId', hostMatchesRpId('example.com', 'example.com'));
check('subdomain matches a parent rpId', hostMatchesRpId('login.example.com', 'example.com'));
check('lookalike domain does not match', !hostMatchesRpId('evil-example.com', 'example.com'));
check('unrelated host does not match', !hostMatchesRpId('example.org', 'example.com'));
check('empty host matches nothing', !hostMatchesRpId('', 'example.com'));

// ---- permission policy ----
check('allows fullscreen and pointer lock',
  isPermissionAllowed('fullscreen') && isPermissionAllowed('pointerLock'));
check('allows sanitized clipboard writes', isPermissionAllowed('clipboard-sanitized-write'));
check('media is never granted by the static allowlist',
  !isPermissionAllowed('media') && !isPermissionAllowed('audioCapture') && !isPermissionAllowed('videoCapture'));
check('mediaOrigin keeps a real web origin',
  mediaOrigin('https://Example.com:8443/login?x=1') === 'https://example.com:8443');
check('mediaOrigin rejects internal and non-web schemes',
  !mediaOrigin('dbapp://browser/settings.html') && !mediaOrigin('file:///tmp/x') &&
  !mediaOrigin('javascript:alert(1)') && !mediaOrigin('nope'));
check('mediaTypesOf keeps known types in a stable order',
  mediaTypesOf({ mediaTypes: ['video', 'audio', 'video'] }).join(',') === 'audio,video');
check('mediaTypesOf ignores unknown and missing types',
  mediaTypesOf({ mediaTypes: ['unknown'] }).length === 0 && mediaTypesOf(null).length === 0);
check('geolocation and clipboard reads stay out of the static allowlist',
  !isPermissionAllowed('geolocation') && !isPermissionAllowed('clipboard-read'));
check('media, clipboard reads and location are the prompted set',
  needsPrompt('media') && needsPrompt('clipboard-read') && needsPrompt('geolocation') &&
  !needsPrompt('fullscreen') && !needsPrompt('notifications'));
check('denies notifications, MIDI, serial and USB',
  ['notifications', 'midi', 'serial', 'usb'].every((p) => !isPermissionAllowed(p)));

// ---- keyring honesty ----
check('basic_text is reported as unprotected', keyringState(true, 'basic_text').weak);
check('a real keyring is not flagged', !keyringState(true, 'gnome_libsecret').weak &&
  !keyringState(true, 'kwallet6').weak);
check('plaintext is reported as unprotected', keyringState(false, 'os').weak);
check('an encrypted marker does not prove OS keyring protection',
  keyringState(true, 'unknown').weak && keyringState(true, 'unknown').encrypted === true);
check('an unreadable vault is shown as unverified rather than plaintext',
  keyringState(null, 'unknown').weak && keyringState(null, 'unknown').encrypted === null);

if (fail) {
  console.log('\n' + fail + ' check(s) failed');
  process.exit(1);
}
console.log('\nall checks passed');
