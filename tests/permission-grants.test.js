// Persistent chrome.permissions grants: a runtime grant survives a restart,
// the manifest still answers on its own, and only declared permissions can be
// requested. No Electron and no real profile.
// Run with: npm test
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  readGrants, writeGrants, manifestGrants, mergeGrants,
  containsGrants, nextGrants, removedGrants
} = require('../lib/permission-grants.js');

let fail = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond || !extra ? '' : ' — ' + extra));
  if (!cond) fail++;
};

// Proton VPN's manifest and the exact request its popup makes.
const VPN_ID = 'jplgfhpmjnbigmhklmmbgecoobifkmpa';
const manifest = {
  permissions: ['proxy', 'storage', 'webRequest', 'webRequestAuthProvider', 'privacy'],
  host_permissions: ['https://*/', 'http://*/', 'ftp://*/', 'wss://*/', 'ws://*/']
};
const ask = {
  permissions: ['proxy'],
  origins: [
    'http://*/*', 'https://*/*', 'ftp://*/*', 'ws://*/*', 'wss://*/*',
    'https://account.protonvpn.com/*', 'https://account.proton.me/*'
  ]
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbperm-'));
const file = path.join(dir, 'extension-permissions.json');

{
  check('the manifest alone answers for its own permissions',
    containsGrants(manifestGrants(manifest), { permissions: ['proxy'] }));
  check('the manifest alone does not cover the popup request',
    !containsGrants(manifestGrants(manifest), ask));
  check('a path-less origin is not the same as the asked origin',
    !containsGrants(manifestGrants(manifest), { origins: ['https://*/*'] }));
}

{
  const before = readGrants(file);
  check('a missing file reads as no grants', Object.keys(before).length === 0);
  const after = nextGrants(manifest, before[VPN_ID], ask);
  before[VPN_ID] = after;
  writeGrants(file, before);
  const again = readGrants(file);
  check('the grant is written to disk', !!again[VPN_ID] && again[VPN_ID].origins.length === 7);
  check('the grant is still there after a reload', containsGrants(mergeGrants(manifest, again[VPN_ID]), ask));
  check('the stored file keeps the extension id', !!again[VPN_ID], JSON.stringify(again));
}

{
  let threw = '';
  try { nextGrants(manifest, null, { permissions: ['management'] }); }
  catch (e) { threw = e.message; }
  check('an undeclared permission is refused', /undeclared permission/.test(threw), threw);
  check('the refusal does not store anything', !readGrants(file)[VPN_ID].permissions.includes('management'));
}

{
  const removed = removedGrants(readGrants(file)[VPN_ID], ask);
  check('remove drops the runtime origins', removed.origins.length === 0);
  check('remove keeps the ask unanswered', !containsGrants(mergeGrants(manifest, removed), ask));
  check('a permission can be removed too',
    removedGrants({ permissions: ['proxy', 'idle'] }, { permissions: ['proxy'] }).permissions.join() === 'idle');
}

{
  fs.writeFileSync(file, '{ not json');
  check('a broken file falls back to no grants', Object.keys(readGrants(file)).length === 0);
  fs.writeFileSync(file, JSON.stringify({ 'not-an-id': { permissions: ['proxy'] }, [VPN_ID]: { permissions: 'proxy' } }));
  const odd = readGrants(file);
  check('an invalid id is ignored', !odd['not-an-id']);
  check('a malformed entry becomes empty lists', odd[VPN_ID] && odd[VPN_ID].permissions.length === 0);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(fail ? `\n${fail} check(s) failed` : '\nall checks passed');
process.exit(fail ? 1 : 0);
