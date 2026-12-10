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
