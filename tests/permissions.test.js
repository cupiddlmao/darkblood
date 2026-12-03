// Per-site permission decisions, the open prompt book and the shell navigation
// guard. The card itself is Electron UI; these are the parts it is built from:
// what gets stored, when a site is asked again, and which URLs may replace the
// shell window (it carries the privileged preload).
// Run with: npm test
const {
  KINDS, MAX_SITES, kindsOfMedia, kindOfMediaType, sentenceFor,
  normalizeSitePermissions, decisionFor, remember, forget
} = require('../lib/site-permissions.js');
const { PromptBook } = require('../lib/permission-prompt.js');
const { isShellUrl } = require('../lib/dbapp-path.js');

let fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) fail++; };

// ---- prompt wording ----
check('camera and microphone read as one request',
  sentenceFor(['camera', 'microphone']) === 'wants to use your camera and microphone.');
check('a lone microphone is not called a camera',
  sentenceFor(['microphone']) === 'wants to use your microphone.');
check('clipboard reads say read', sentenceFor(['clipboard']) === 'wants to read your clipboard.');
check('location says location', sentenceFor(['location']) === 'wants to know your location.');
check('unknown kinds produce no sentence',
  sentenceFor(['nope']) === '' && sentenceFor([]) === '' && sentenceFor(null) === '');
check('mixed kinds fall back to access', sentenceFor(['camera', 'clipboard']) ===
  'wants access to your camera and clipboard.');

// ---- media names -> store kinds ----
check('video asks for the camera, audio for the microphone',
  kindsOfMedia(['audio']).join() === 'microphone' && kindsOfMedia(['video']).join() === 'camera');
check('both media types keep a stable order',
  kindsOfMedia(['video', 'audio']).join() === 'camera,microphone');
check('unknown media types ask for nothing',
  kindsOfMedia(['midi']).length === 0 && kindsOfMedia(null).length === 0);
check('a media check maps one type at a time',
  kindOfMediaType('video').join() === 'camera' && kindOfMediaType('audio').join() === 'microphone' &&
  kindOfMediaType(undefined).join() === 'camera,microphone');

// ---- stored answers ----
check('the store knows the four prompted kinds',
  KINDS.join() === 'camera,microphone,clipboard,location');
check('an unknown site is asked', decisionFor({}, 'https://a.test', ['camera']) === 'ask');
const yes = remember({}, 'https://a.test', ['camera', 'microphone'], true);
check('allow is remembered for every requested kind',
  decisionFor(yes, 'https://a.test', ['camera']) === 'allow' &&
  decisionFor(yes, 'https://a.test', ['camera', 'microphone']) === 'allow');
check('allow for one kind does not grant the other',
  decisionFor(yes, 'https://a.test', ['microphone']) === 'allow' &&
  decisionFor(yes, 'https://a.test', ['location']) === 'ask');
check('remember returns a new map', yes !== {} && Object.keys(yes).length === 1);
const no = remember(yes, 'https://a.test', ['camera'], false);
check('a block wins over an earlier allow',
  decisionFor(no, 'https://a.test', ['camera', 'microphone']) === 'block' &&
  decisionFor(no, 'https://a.test', ['microphone']) === 'allow');
check('decisions do not leak to other origins',
  decisionFor(no, 'https://b.test', ['camera']) === 'ask' && !no['https://b.test']);
const empty = {};
check('a non-web origin is never stored',
  remember(empty, 'javascript:alert(1)', ['camera'], true) === empty &&
  remember(empty, 'dbapp://browser/settings.html', ['location'], true) === empty &&
  remember(empty, 'file:///tmp/x', ['camera'], true) === empty);
check('an empty kind set writes nothing',
  remember(empty, 'https://a.test', [], true) === empty &&
  remember(empty, 'https://a.test', ['nope'], true) === empty);
const two = remember(yes, 'https://b.test', ['location'], true);
check('forget removes one site and leaves the rest',
  Object.keys(forget(two, 'https://a.test')).join() === 'https://b.test');
check('forget of an unknown site changes nothing',
  Object.keys(forget(two, 'https://c.test')).length === 2);

// ---- file hygiene ----
const dirty = normalizeSitePermissions({
  'https://ok.test': { camera: 'allow', microphone: 'maybe', nope: 'allow' },
  'javascript:alert(1)': { camera: 'allow' },
  'HTTPS://Case.test': { location: 'allow' },
  'https://empty.test': {},
  'https://array.test': []
});
check('normalize keeps valid answers and drops the rest',
  Object.keys(dirty).join() === 'https://ok.test' &&
  dirty['https://ok.test'].camera === 'allow' &&
  !('microphone' in dirty['https://ok.test']) && !('nope' in dirty['https://ok.test']));
check('normalize rejects non-canonical and non-web origins',
  !dirty['javascript:alert(1)'] && !dirty['HTTPS://Case.test']);
check('normalize drops empty entries',
  !dirty['https://empty.test'] && !dirty['https://array.test']);
const many = {};
for (let i = 0; i < MAX_SITES + 25; i++) many['https://s' + i + '.test'] = { camera: 'allow' };
check('normalize caps how many sites are kept',
  Object.keys(normalizeSitePermissions(many)).length === MAX_SITES);
check('normalize tolerates junk input',
  Object.keys(normalizeSitePermissions(null)).length === 0 &&
  Object.keys(normalizeSitePermissions('nope')).length === 0 &&
  Object.keys(normalizeSitePermissions([])).length === 0);

// ---- open cards ----
const book = new PromptBook();
const host = {};
const first = book.open(host, 'https://a.test', ['camera'], () => {});
check('a new request opens a card', !first.joined && book.size === 1 && first.prompt.id === 1);
const again = book.open(host, 'https://a.test', ['camera'], () => {});
check('the same request joins the open card',
  again.joined && again.prompt === first.prompt && first.prompt.callbacks.length === 2);
check('a different origin gets its own card',
  !book.open(host, 'https://b.test', ['camera'], () => {}).joined && book.size === 2);
check('a different window gets its own card',
  !book.open({}, 'https://a.test', ['camera'], () => {}).joined && book.size === 3);
check('a different kind set gets its own card',
  !book.open(host, 'https://a.test', ['camera', 'microphone'], () => {}).joined && book.size === 4);
check('kind order does not open a second card',
  book.open(host, 'https://b.test', ['camera'], () => {}).joined);
const settled = book.settle(first.prompt.id);
check('settling returns the card and removes it',
  settled === first.prompt && book.get(first.prompt.id) === null && book.size === 3);
check('settling twice is a no-op', book.settle(first.prompt.id) === null);
check('an unknown id resolves to nothing',
  book.get(99999) === null && book.get('nope') === null);

// ---- withdrawn requests ----
// A tab that navigates away or closes drops only its own request. The card
// stays up for the other requests that joined it, and closes when none remain.
const lifecycle = new PromptBook();
const pHost = {};
const cbA = () => {};
const cbB = () => {};
const joinedCard = lifecycle.open(pHost, 'https://a.test', ['camera'], cbA).prompt;
lifecycle.open(pHost, 'https://a.test', ['camera'], cbB);
check('a withdrawn request is removed from the card',
  lifecycle.drop(joinedCard, cbA) === true && joinedCard.callbacks.length === 1 &&
  joinedCard.callbacks[0] === cbB);
check('the card stays open for the request that is still waiting',
  lifecycle.get(joinedCard.id) === joinedCard);
check('withdrawing the same request twice is a no-op',
  lifecycle.drop(joinedCard, cbA) === false && joinedCard.callbacks.length === 1);
check('a request on a settled card cannot be withdrawn',
  (lifecycle.settle(joinedCard.id), lifecycle.drop(joinedCard, cbB) === false));
check('the card is gone once it is settled', lifecycle.size === 0);

// ---- shell navigation guard ----
check('the shell may load its own UI',
  isShellUrl('dbapp://browser/index.html') && isShellUrl('dbapp://browser/index.html?url=x') &&
  isShellUrl('dbapp://browser/index.html#x'));
check('the shell refuses web pages and other schemes',
  !isShellUrl('https://example.com/') && !isShellUrl('file:///tmp/index.html') &&
  !isShellUrl('javascript:alert(1)') && !isShellUrl('not a url') && !isShellUrl(''));
check('the shell refuses other dbapp hosts and pages',
  !isShellUrl('dbapp://evil/index.html') && !isShellUrl('dbapp://browser/settings.html') &&
  !isShellUrl('dbapp://browser/x/index.html'));

if (fail) {
  console.log('\n' + fail + ' check(s) failed');
  process.exit(1);
}
console.log('\nall checks passed');
