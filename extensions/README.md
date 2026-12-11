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

The extension layer in darkblood (`electron-chrome-extensions` 4.10.0) does
**not** implement `chrome.proxy`, `webRequestAuthProvider` or proxy-auth
callbacks. The extension's popup can install and open, but its **Connect**
button cannot create a tunnel. darkblood does not fake a proxy. A working
browser VPN needs a proxy bridge from the extension to Electron's session proxy
plus proxy authentication; the Proton VPN desktop app is the working option
until that exists.
