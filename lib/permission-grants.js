'use strict';
// Persistent extension permission grants.
//
// electron-chrome-extensions answers chrome.permissions from a Map that it
// rebuilds from the manifest on every launch. An origin the extension asked
// for at runtime (Proton VPN asks for "https://*/*" while its manifest says
// "https://*/") therefore looks ungranted again after a restart, and the
// extension shows its first-run page forever. Chrome stores these grants; this
// module is the same idea on disk.
//
// This file has no Electron dependency so npm test can exercise it directly.

const { readJsonFile, writeFileAtomicKeepBackup } = require('./store.js');

const list = (value) => (Array.isArray(value) ? value.map(String).filter(Boolean) : []);
const clean = (entry) => ({
  permissions: [...new Set(list(entry && entry.permissions))],
  origins: [...new Set(list(entry && entry.origins))]
});

function readGrants(file) {
  const raw = readJsonFile(file, {});
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, entry] of Object.entries(raw)) {
    if (/^[a-p]{32}$/.test(id) && entry && typeof entry === 'object') out[id] = clean(entry);
  }
  return out;
}

function writeGrants(file, grants) {
  writeFileAtomicKeepBackup(file, JSON.stringify(grants || {}, null, 1));
}

// What the browser grants from the manifest alone. request() adds to this.
function manifestGrants(manifest) {
  const m = manifest || {};
  return clean({
    permissions: [...list(m.permissions), ...list(m.optional_permissions)],
    origins: [...list(m.host_permissions), ...list(m.optional_host_permissions)]
  });
}

function mergeGrants(manifest, extra) {
  const base = manifestGrants(manifest);
  const more = clean(extra);
  return {
    permissions: [...new Set([...base.permissions, ...more.permissions])],
    origins: [...new Set([...base.origins, ...more.origins])]
  };
}

function containsGrants(granted, request) {
  const want = clean(request);
  const have = clean(granted);
  return want.permissions.every((p) => have.permissions.includes(p)) &&
    want.origins.every((o) => have.origins.includes(o));
}

// Chrome refuses a request for a permission the manifest never declared. An
// origin is accepted as asked: that is the broader host access the extension
// is asking the user to allow, and it is stored so the answer survives a quit.
function nextGrants(manifest, extra, request) {
  const declared = new Set([
    ...list(manifest && manifest.permissions),
    ...list(manifest && manifest.optional_permissions)
  ]);
  const want = clean(request);
  const bad = want.permissions.filter((p) => !declared.has(p));
  if (bad.length) throw new Error('Permissions request includes undeclared permission');
  const more = clean(extra);
  return {
    permissions: [...new Set([...more.permissions, ...want.permissions])],
    origins: [...new Set([...more.origins, ...want.origins])]
  };
}

function removedGrants(extra, request) {
  const drop = clean(request);
  const more = clean(extra);
  return {
    permissions: more.permissions.filter((p) => !drop.permissions.includes(p)),
    origins: more.origins.filter((o) => !drop.origins.includes(o))
  };
}

module.exports = {
  readGrants,
  writeGrants,
  manifestGrants,
  mergeGrants,
  containsGrants,
  nextGrants,
  removedGrants
};
