# darkblood

A small Electron browser I built for Linux because I wanted ad blocking that
actually lands, passkeys that don't need an extension, and a tab strip that
behaves. No sync account, no telemetry, no Chromium chrome around the content.

The UI uses the terminal palette I live in (`#171321` background, `#e8def5`
foreground, `#eb6f92` accents) — it looks like a terminal and acts like a
browser.

A [cuckcoded](https://cuckcoding.pages.dev) project.

```
git clone https://github.com/cupiddlmao/darkblood
cd darkblood
npm install
npm start
```

## What it does

**Blocking that actually lands.** EasyList, EasyPrivacy and uBlock Origin's filter
sets get compiled once into a single cached engine that every request goes
through. The first page load is filtered too — requests arriving while the
engine is still warming up are held rather than let through.

**Cosmetic filtering.** Some sites serve ads inside their own payload (Google
search results, Reddit promoted posts, Guardian ad slots), where a network
blocker can't touch them. Those get per-host rules so the slot collapses
instead of leaving a hole in the page.

**YouTube without the ads.** In-stream ads get force-finished: playback rate
climbs while an ad is showing, the skip button is clicked when it appears, and
overlay close buttons are pressed. SponsorBlock cuts known segments. Normal
playback stays at 1× — the speed-up only ever applies to ads.

**Passkeys, built in.** The browser ships a software authenticator (Chromium's
virtual authenticator over the DevTools protocol), so a passkey created on a
site can be used later without a password manager extension. The vault is
encrypted with the OS keyring when one is available (Settings warns when it
isn't), and passkeys exported from Proton Pass import
straight in. Google sign-in works with a passkey alone — no password fallback
required.

**Userscripts.** A manager with `@match` globs, `GM_setValue` / `GM_getValue` /
`GM_listValues` / `GM_addStyle`, and a `GM_xmlhttpRequest` shim that gets
around page CORS by routing requests through the browser process — gated on
each script's `@connect` permissions, like Tampermonkey does.

**PDFs in a tab.** A PDF link opens in Chromium's built-in viewer, with its
page controls, instead of downloading the file.

**Private windows.** The ◐ button or Ctrl+Shift+N opens a window on an
in-memory session. Cookies, cache and site data go when the last private window
closes, and private pages never enter history or the saved session.

**Notes beside the page.** The ✎ button on the left rail opens a notes panel
next to whatever you are reading. Notes are Markdown with a live preview, and
they hold pictures: drop one off a page, paste a screenshot, or pick a file.
Each picture is kept in the notes database, so it stays when the page that
served it is gone, and it can be resized or removed. A note exports to `.md`
with its pictures inlined. The panel width and open state are remembered, and
the same rail holds Bookmarks, History and Downloads, so each opens beside the
page instead of taking a tab.

**An AI panel that reads the page.** The ✦ button opens ChatGPT, Claude,
Perplexity, Grok or DeepSeek (Settings picks one) beside the page. Type a
question in the Ask bar and press Ask: the page's text — or just your selection
— goes into the prompt with the page title and address. Nothing leaves the
browser until you press Ask, and only the site you picked receives it. ChatGPT
and DeepSeek take the text in their message box; Claude, Perplexity and Grok
take it in the address. If DeepSeek shows its sign-in page, Ask copies the
prompt instead.

**Tabs that keep up.** The strip reorders by live pointer drag, tracking the
cursor 1:1 with eased neighbour slides, and a tab can be dragged out into its
own window. Idle tabs sleep to free memory, but never the active tab, a pinned
tab, or one that's playing audio.

**Windows that come back.** Position, size and maximized state persist between
launches, and sessions restore including reading position on bookmarked pages.

**Context menus that know what you clicked.** Right-click a tab for duplicate,
pin, mute, reopen-closed. Right-click a page and the menu adapts: links,
images (copy-image works for webp/avif/svg, not just jpg), media and text
selections each get their own actions.

## Keyboard

| Shortcut | Action |
| --- | --- |
| `Ctrl`/`Cmd`+`T` | New tab |
| `Ctrl`/`Cmd`+`W` | Close tab |
| `Ctrl`/`Cmd`+`L` | Focus the address bar |
| `Alt`+`←` / `→` | Back / forward |
| `Ctrl`/`Cmd`+`+` / `-` | Zoom |
| `Ctrl`/`Cmd`+`0` | Reset zoom |
| `F11` | Enter or leave fullscreen |

## Everything is reachable by mouse

Settings, bookmarks, history, notes, the userscript editor and the passkey
vault are internal pages served by the app itself. Nothing important hides
behind a shortcut.

## Layout

```
main.js      browser process — windows, shields, menus, passkeys, downloads
preload.js   the contextBridge the UI talks to
renderer.js  the shell UI: tab strip, omnibox, toasts, tab-view wiring
hooks.js     code injected into pages (identity surface, shared by tabs and popups)
lib/tabviews.js  one WebContentsView per tab, with the owner map
lib/store.js atomic writes for the files that hold your state
index.html   the shell
newtab.html  start page
settings.html  settings, userscripts, passkeys, import
history.html browsing history
bookmarks.html  the bookmarks manager
scripts.html userscript editor
notes.html   the Notes editor and preview
downloads.html  the Downloads panel
tests/       storage tests (npm test)
```

Pages are served over a privileged `dbapp://` scheme instead of `file://`, so
extensions and pages end up in the same security model.

## Requirements

Linux, Node 18+, and a desktop session. Built and used on CachyOS with KDE
Plasma on Wayland.

## Installing on Arch Linux

    cd packaging/arch
    makepkg -si

The app is plain JavaScript on top of Electron, so there is nothing to
compile. The Electron runtime comes from the Arch repos and stays updated by
pacman. See `packaging/arch/README.md` for the details and for releasing a
new version.

## Installing on Gentoo

The `packaging/gentoo` directory is a small overlay with an ebuild for the
browser. Gentoo ships no Electron package, so that ebuild bundles the official
prebuilt runtime instead of depending on the system.

    sudo mkdir -p /var/db/repos /etc/portage/repos.conf
    sudo cp -r packaging/gentoo /var/db/repos/darkblood
    printf '[darkblood]\nlocation = /var/db/repos/darkblood\n' \
      | sudo tee /etc/portage/repos.conf/darkblood.conf
    echo 'www-client/darkblood ~amd64' | sudo tee /etc/portage/package.accept_keywords/darkblood
    sudo emerge -av www-client/darkblood

See `packaging/gentoo/README.md` for the source tarball step and for the
reasons behind the ebuild's dependency list.

## Checking for updates

The settings page has a **Check for updates** button. It asks GitHub for the
latest published release of this repository and compares it with the running
version. When a newer release exists, the button turns into **Open release**
and opens that release page.

## Known limitations

- macOS and Windows are untested. The Linux-specific bits (secret storage,
  window restore) assume a desktop portal.
- Ads stitched into the media stream itself can't be filtered at the network
  layer — only skipped client-side.
- The software authenticator can't satisfy sites that require hardware
  attestation.
- One passkey per account can be restored per browser process.

## License

MIT
