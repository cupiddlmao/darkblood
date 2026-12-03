// Per-site answers to the shell's permission card: camera, microphone,
// clipboard reads and location. They live in settings.json so a site is not
// asked on every launch, and Settings can clear them. Only 'allow' and 'block'
// are meaningful; anything else found in the file is dropped on load.
const { mediaOrigin } = require('./permissions.js');

const KINDS = ['camera', 'microphone', 'clipboard', 'location'];
const LABELS = {
  camera: 'camera',
  microphone: 'microphone',
  clipboard: 'clipboard',
  location: 'location'
};
const VALUES = new Set(['allow', 'block']);
const MAX_SITES = 200;

const valuesOf = (map, origin) => (map && typeof map === 'object' && map[origin]) || {};

// Keep only kinds the shell knows, in KINDS order so two requests for the same
// pair compare equal.
const kindsOf = (asked) => KINDS.filter((k) => Array.isArray(asked) && asked.includes(k));

// getUserMedia reports media types; the prompt and the store use kinds.
const kindsOfMedia = (types) => {
  const asked = Array.isArray(types) ? types : [];
  const kinds = [];
  if (asked.includes('video')) kinds.push('camera');
  if (asked.includes('audio')) kinds.push('microphone');
  return kindsOf(kinds);
};

// The permission check handler asks about one media type at a time.
const kindOfMediaType = (type) =>
  (type === 'video' ? ['camera'] : type === 'audio' ? ['microphone'] : ['camera', 'microphone']);

const joinAnd = (parts) => {
  if (parts.length <= 1) return parts[0] || '';
  return parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
};

// The sentence shown under the site name. main builds it so the trusted shell
// never has to trust a page for wording, and so it is testable without a DOM.
const sentenceFor = (asked) => {
  const kinds = kindsOf(asked);
  if (!kinds.length) return '';
  const words = joinAnd(kinds.map((k) => LABELS[k] || k));
  if (kinds.every((k) => k === 'camera' || k === 'microphone')) {
    return 'wants to use your ' + words + '.';
  }
  if (kinds.length === 1 && kinds[0] === 'clipboard') return 'wants to read your clipboard.';
  if (kinds.length === 1 && kinds[0] === 'location') return 'wants to know your location.';
  return 'wants access to your ' + words + '.';
};

// A stored origin must already be canonical: this drops localStorage-style
// keys, file://, dbapp:// and anything a hand-edited file might contain.
const normalizeSitePermissions = (raw) => {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const origin of Object.keys(raw)) {
    if (Object.keys(out).length >= MAX_SITES) break;
    if (mediaOrigin(origin) !== origin) continue;
    const entry = raw[origin];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const clean = {};
    for (const kind of KINDS) if (VALUES.has(entry[kind])) clean[kind] = entry[kind];
    if (Object.keys(clean).length) out[origin] = clean;
  }
  return out;
};

// 'ask' until every requested kind has an answer; one block is enough to say no.
const decisionFor = (map, origin, kinds) => {
  const asked = kindsOf(kinds);
  if (!asked.length || !origin) return 'ask';
  const entry = valuesOf(map, origin);
  if (asked.some((k) => entry[k] === 'block')) return 'block';
  return asked.every((k) => entry[k] === 'allow') ? 'allow' : 'ask';
};

const remember = (map, origin, kinds, allow) => {
  const asked = kindsOf(kinds);
  if (!asked.length || mediaOrigin(origin) !== origin) return map;
  const next = { ...(map && typeof map === 'object' ? map : {}) };
  const entry = { ...valuesOf(next, origin) };
  for (const kind of asked) entry[kind] = allow ? 'allow' : 'block';
  next[origin] = entry;
  // keep settings.json bounded: the oldest sites fall off first
  const keys = Object.keys(next);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SITES))) delete next[key];
  return next;
};

const forget = (map, origin) => {
  const next = { ...(map && typeof map === 'object' ? map : {}) };
  delete next[origin];
  return next;
};

module.exports = {
  KINDS, MAX_SITES, kindsOf, kindsOfMedia, kindOfMediaType, sentenceFor,
  normalizeSitePermissions, decisionFor, remember, forget
};
