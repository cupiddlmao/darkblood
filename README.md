# darkblood

A small, opinionated desktop browser for Linux, built on Electron. No Chromium
chrome, no sync account, no telemetry — just a fast shell with the parts people
actually miss when they move off a mainstream browser: real ad blocking, a
built-in passkey manager, userscripts, and a tab strip that behaves.

Darkblood's UI follows the terminal palette it grew up in (`#171321` ink,
`#e8def5` paper, `#eb6f92` accents) rather than a generic browser theme.

```
git clone https://github.com/cupiddlmao/darkblood
cd darkblood
npm install
npm start
```

## What it does

**Blocking that is actually on.** EasyList, EasyPrivacy and uBlock Origin's
filter sets are compiled once into a single cached engine and applied to every
request. The first page load is filtered too — requests that arrive while the
engine is still warming up are held, not let through.

**Cosmetic filtering.** Sites that serve ads inside their own payload (Google
search results, Reddit promoted posts, Guardian ad slots) get per-host rules so
the slots collapse instead of leaving holes in the layout.

**YouTube without the ads.** In-stream ads are force-finished: playback rate is
raised while an ad is showing, the skip button is clicked when it appears, and
overlay close buttons are pressed. SponsorBlock cuts known segments. Normal
playback runs at 1× — the speed-up only ever applies to ads.

**Passkeys, built in.** The browser ships a software authenticator (Chromium's
virtual authenticator over the DevTools protocol), so you can create a passkey
in a site and use it later without a password manager extension. The vault is
encrypted with the OS keyring. Passkeys exported from Proton Pass can be
imported. Google sign-in works with a passkey alone — no password fallback
needed.

**Userscripts.** A userscript manager with `@match` globs, `GM_setValue` /
`GM_getValue` / `GM_listValues` / `GM_addStyle`, and a `GM_xmlhttpRequest`
shim that bypasses page CORS by routing requests through the browser process,
gated by each script's `@connect` permissions.

**Tabs that keep up.** The tab strip reorders by live pointer drag with
one-to-one tracking under the cursor, eased neighbour slides, and a drag-out
gesture that detaches a tab into its own window. Tabs sleep when idle to free
memory — but never the active tab, a pinned tab, or one that is playing audio.

**Windows that come back.** Position, size and maximized state persist between
launches. Sessions restore, including reading position on bookmarked pages.

**Context menus that know what you clicked.** Right-click a tab for duplicate,
pin, mute, reopen-closed. Right-click a page and the menu adapts: links,
images (including copy-image for webp/avif/svg), media, and text selections all
get their own actions.

## Keyboard

| Shortcut | Action |
| --- | --- |
| `Ctrl`/`Cmd`+`T` | New tab |
| `Ctrl`/`Cmd`+`W` | Close tab |
| `Ctrl`/`Cmd`+`L` | Focus the address bar |
| `Alt`+`←` / `→` | Back / forward |
| `Ctrl`/`Cmd`+`+` / `-` | Zoom |
| `Ctrl`/`Cmd`+`0` | Reset zoom |

## Keyboard-free navigation

Every control is reachable with the mouse alone: settings, history, the
userscript editor and the passkey vault all live in internal pages served from
the app itself.

## Layout

```
main.js      browser process — windows, shields, menus, passkeys, downloads
preload.js   the contextBridge the UI talks to
renderer.js  the shell UI: tab strip, omnibox, toasts, webview wiring
hooks.js     code injected into pages (identity surface, shared by tabs and popups)
index.html   the shell
newtab.html  start page
settings.html  settings, userscripts, passkeys, import
history.html browsing history
scripts.html userscript editor
```

Pages are served over a privileged `dbapp://` scheme rather than `file://`,
so extensions and pages share one security model.

## Requirements

Linux, Node 18+, and a desktop session. Tested on CachyOS with KDE Plasma on
Wayland.

## Limitations

- macOS and Windows are untested; the Linux-specific bits (secret storage,
  window restore) assume a desktop portal.
- Some ad formats are stitched into the media stream itself and cannot be
  filtered at the network layer.
- The software authenticator cannot satisfy sites that require hardware
  attestation.
- Only one passkey per account can be restored per browser process.

## License

MIT
