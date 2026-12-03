// Which stored passkeys a page is allowed to see. Keep the URL parsing and the
// rpId comparison in one place so the injected map and the IPC handler cannot
// drift apart.
const passkeyHost = (url) => {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
};

// A passkey for example.com may answer on login.example.com (WebAuthn's rpId
// rules), but not on evil-example.com. Both sides are lowercased: rpIds are
// domains, and the page side is location.hostname (already lowercase).
const hostMatchesRpId = (host, rpId) => {
  const h = String(host || '').toLowerCase();
  const rp = String(rpId || '').toLowerCase();
  return !!h && !!rp && (h === rp || h.endsWith('.' + rp));
};

module.exports = { passkeyHost, hostMatchesRpId };
