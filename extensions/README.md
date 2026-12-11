# Extensions

## Proton Pass

`proton-pass/` holds the unpacked Chrome Web Store build of **Proton Pass:
Free Password Manager** by Proton AG.

- Chrome Web Store id: `ghmbeldphafepmbegfdlkpapadhbakde`
- Unpacked when this note was written: version **1.45.0**, manifest V3
- Source: `https://clients2.google.com/service/update2/crx?...id=ghmbeldphafepmbegfdlkpapadhbakde`
- Licence: GPLv3 (the extension's own licence)
- Size: about **28 MB** unpacked (the CRX is about 13 MB)

The folder is **not committed**. It is 28 MB of third-party code, and a copy in
git would go stale with every Proton release. Fetch it instead:

    node scripts/fetch-proton-pass.js

The app loads this extension into the normal profile session only
(`persist:main`). Private windows use their own in-memory session and never
load it. darkblood does not store passwords: the vault and the sign-in belong to
Proton Pass.

Tabs are `WebContentsView` objects, so extension content scripts run in them.
The UI test proves this with Proton Pass's own main-world script: the page's
`navigator.credentials.get` is patched. The vault, the in-page icon and the
save prompt appear after the user signs in to Proton Pass himself.

## Proton VPN

Proton VPN ships a standalone browser extension for Chromium. It is not the
native VPN app and it does not use native messaging.

- Chrome Web Store id: `jplgfhpmjnbigmhklmmbgecoobifkmpa`
- Chrome Web Store name: **Proton VPN: Fast & Secure** by Proton AG
- Version at the time of writing: **1.3.16**, manifest V3
  (the store listing showed 1.3.11 while the store update service served 1.3.16)
- Source: `https://clients2.google.com/service/update2/crx?...id=jplgfhpmjnbigmhklmmbgecoobifkmpa`

The extension is **not committed** and is not copied into this folder. The
Settings page installs it from the Chrome Web Store by id into the profile's
extensions directory. On the next start the normal extension loader picks it
up again.

It asks for `proxy`, `webRequest`, `webRequestAuthProvider`,
`declarativeNetRequestWithHostAccess`, `privacy`, `notifications`, `scripting`
and storage access. It routes browser traffic through Proton's proxy servers.

darkblood supplies the APIs `electron-chrome-extensions` 4.10.0 leaves out:

- `chrome.proxy.settings.get/set/clear` for `fixed_servers` (singleProxy,
  proxyForHttp/Https/Ftp, fallbackProxy, bypassList), `pac_script` (URL or
  inline data), `direct`, `system` and `auto_detect`.
- The setting is applied with `session.setProxy` on the extension session
  (`persist:main`, the tab session). Private windows use their own session and
  are not changed. `scope: "regular"` is supported. An incognito request is
  reported as `not_controllable`, and `scope: "incognito_persistent"` is
  rejected: Electron does not have a separate incognito extension session.
- `chrome.webRequest.onAuthRequired` is backed by Electron's page and app
  `login` events. A request with a proxy listener is held, the extension answers
  with `{authCredentials}`, and its answer goes to the login callback. With no
  answer the request is cancelled after 10 seconds and the failure is logged.
- `chrome.proxy.onProxyError` comes from `session.webRequest.onErrorOccurred`
  only for proxy-specific net errors (`ERR_PROXY_*`, `ERR_TUNNEL_*`,
  `ERR_PAC_*`, `ERR_MANDATORY_PROXY_*`, `ERR_SOCKS_*`). It is not a synthetic
  timer: if Chromium reports no such error, no event fires.
- `chrome.privacy` values are readable and never throw. A set value is stored
  per extension; `network.webRTCIPHandlingPolicy` goes to
  `webContents.setWebRTCIPHandlingPolicy` for the tab pages of the session,
  both those open at set time and those created later.
- `chrome.permissions` answers from the manifest plus the grants in
  `extension-permissions.json` in the profile. Electron's implementation keeps
  runtime grants in memory only, so after a restart Proton VPN saw the origins
  it had asked for as missing and showed "Allow VPN permissions" on every
  launch. A grant now survives a quit, exactly as it does in Chrome.

The Settings page no longer says Connect cannot work. Connect still needs a
Proton account and a reachable Proton server. No Proton account was available
when this bridge was added, so the tunnel itself was not tested. The machinery
was tested end to end with `tests/proxy-server.js` and
`tests/fixtures/ext-proxy`: a fixed proxy receives the request, clear sends it
back to the origin, a Basic proxy challenge is answered through
`onAuthRequired`, a broken proxy fires `onProxyError`, and privacy reads do not
throw. See `npm run test:ui`.
