// Electron approves every permission request unless a handler says otherwise.
// The browser itself only needs page/video fullscreen, copy buttons that write
// sanitized text, and pointer lock. Camera, microphone, clipboard reads and
// location get the shell's per-site prompt (main.js askPermission) and are
// never granted by this static list; notifications, MIDI, serial and USB stay
// denied outright.
const ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);
const PROMPTED = new Set(['media', 'clipboard-read', 'geolocation']);

const isPermissionAllowed = (permission) => ALLOWED.has(String(permission));
const needsPrompt = (permission) => PROMPTED.has(String(permission));

// Only a real web origin can be shown in the prompt and remembered per site.
const mediaOrigin = (value) => {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
  } catch { return ''; }
};

// getUserMedia asks for 'audio' and/or 'video'; ignore anything else and keep
// a stable order so two requests for the same pair compare equal.
const mediaTypesOf = (details) => {
  const asked = Array.isArray(details && details.mediaTypes) ? details.mediaTypes : [];
  return ['audio', 'video'].filter((t) => asked.includes(t));
};

module.exports = { isPermissionAllowed, needsPrompt, ALLOWED, PROMPTED, mediaOrigin, mediaTypesOf };
