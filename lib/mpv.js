// Open a video address in mpv, the user's player.
//
// The rules match cyncord's OpenInMpv: only http/https, no userinfo in the
// address, and no port other than the normal 80/443. A blob: or data: address
// only works inside the page that made it, so those never reach mpv.
//
// mpv is started detached with its own stdio, so closing darkblood does not
// kill it. A missing binary resolves with a clear error instead of throwing.

const VIDEO_EXT = /\.(mp4|m4v|webm|mkv|mov|avi|flv|wmv|ogv|ts|m3u8|mpd|mp3|m4a|flac|opus|ogg|wav)$/i;

function parseMpvArgs(text) {
  const out = [];
  const s = String(text || '');
  let cur = '';
  let quoted = false;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') { quoted = !quoted; has = true; continue; }
    if (c === '\\' && quoted && i + 1 < s.length) { cur += s[++i]; has = true; continue; }
    if (!quoted && /\s/.test(c)) {
      if (has || cur) { out.push(cur); cur = ''; has = false; }
      continue;
    }
    cur += c;
    has = true;
  }
  if (has || cur) out.push(cur);
  return out;
}

// true when the address is one mpv can fetch on its own
function isMpvUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;           // no credentials in the URL
  if (u.port && u.port !== '80' && u.port !== '443') return false;   // no odd ports
  return !!u.hostname;
}

// a link that points at a media file (a live .m3u8 playlist counts)
function isVideoFileUrl(raw) {
  if (!isMpvUrl(raw)) return false;
  try { return VIDEO_EXT.test(new URL(raw).pathname); } catch { return false; }
}

// the first address mpv can really fetch, in the order the page offered them
function usableVideoAddress(...urls) {
  return urls.map((u) => String(u || '').trim()).find((u) => isMpvUrl(u)) || '';
}

// the first address worth copying out of the page (a blob: address dies with it)
function copyableVideoAddress(...urls) {
  return urls.map((u) => String(u || '').trim()).find((u) => /^https?:/i.test(u)) || '';
}

function buildMpvArgv({ command, extraArgs, url }) {
  const cmd = String(command || '').trim() || 'mpv';
  return { command: cmd, args: [...parseMpvArgs(extraArgs), String(url)] };
}

// spawn is injected so a test can fake it. Resolves { ok:true } once the
// child exists, or { ok:false, error } when it cannot start (ENOENT).
function openInMpv({ command, extraArgs, url, spawn }) {
  const { command: cmd, args } = buildMpvArgv({ command, extraArgs, url });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    } catch (e) {
      resolve({ ok: false, error: e.message || String(e) });
      return;
    }
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    if (child && typeof child.once === 'function') {
      child.once('error', (e) => {
        const msg = e && e.code === 'ENOENT'
          ? 'mpv not found at "' + cmd + '" — set the mpv path in Settings'
          : 'Could not start mpv: ' + ((e && e.message) || e);
        finish({ ok: false, error: msg });
      });
      child.once('spawn', () => {
        try { child.unref(); } catch {}
        finish({ ok: true });
      });
    } else {
      finish({ ok: true });
    }
  });
}

module.exports = {
  parseMpvArgs, isMpvUrl, isVideoFileUrl, usableVideoAddress, copyableVideoAddress,
  buildMpvArgv, openInMpv, VIDEO_EXT
};
