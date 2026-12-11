# darkblood for Arch Linux

An Arch package for the darkblood browser. The app is plain JavaScript on top
of Electron, so there is nothing to compile — the package installs the source
tree and uses the Electron runtime from the Arch repos.

## Install

From a checkout of the repository:

    cd packaging/arch
    makepkg -si

This fetches the pinned source asset from the GitHub release. For a private
release, download the asset with an authenticated GitHub account and place
`darkblood-<version>.tar.gz` next to the PKGBUILD first. The recipe verifies
its SHA-256 either way. `makepkg -si` builds and installs with pacman. To
install a finished package on another machine:

    scp darkblood-0.2.7-1-any.pkg.tar.zst friend@host:/tmp/
    ssh friend@host 'sudo pacman -U /tmp/darkblood-0.2.7-1-any.pkg.tar.zst'

The `electron44` dependency is pulled from the official repositories
automatically.

After installing, darkblood appears in the application menu. It can also be
started from a terminal with `darkblood`.

## How it is put together

| Path | What it is |
| --- | --- |
| `PKGBUILD` | the package recipe |
| `darkblood.sh` | `/usr/bin/darkblood`, the launcher |
| `darkblood.desktop` | the application menu entry |
| `darkblood.svg` | the icon |

The launcher uses `/usr/bin/electron44`, the same runtime declared by
the package. Other installed Electron versions do not change what Darkblood
uses. When changing majors, update the launcher and PKGBUILD together. When the
proprietary NVIDIA driver is loaded and both Wayland and XWayland are
available, the launcher prefers XWayland. An explicit `--ozone-platform`
or `--ozone-platform-hint` flag from the command line or the Electron flags
file takes precedence, as does `ELECTRON_OZONE_PLATFORM_HINT`. Wayland-only
sessions keep using Wayland.

The app itself lives in `/usr/lib/darkblood`. Its profile — history,
bookmarks, cookies, the encrypted passkey vault — stays in
`~/.config/darkblood-browser` and is untouched when the package is upgraded or
removed.

## Releasing a new version

1. Bump the version in `package.json` and the root entries in
   `package-lock.json`. Commit the application sources.
2. From that commit, create the exact archive that will be uploaded:
   `git archive --format=tar.gz --prefix=darkblood-X.Y.Z/ HEAD > darkblood-X.Y.Z.tar.gz`.
   Keep this asset; do not substitute GitHub's automatically generated
   source tarball.
3. Bump `pkgver` in PKGBUILD, set `pkgrel=1`, and record the archive's SHA-256
   from `sha256sum`. Put the archive beside the recipe and run `makepkg`
   (without `-i`). Verify the staged package and smoke-test it with Electron 44.
4. Commit the recipe. After release approval, tag that recipe commit
   `vX.Y.Z` and attach the unchanged archive and built Arch package to the
   GitHub release. Settings checks the latest published release for updates.

The source asset is built before recording its own hash, so the published
recipe can pin the source without a circular checksum.


## Note on the Electron runtime

The npm `electron` package is only a development dependency. It is not shipped
in the package: the runtime comes from the Arch repos, so pacman keeps it
updated and the package stays small (about 1.7 MB).

`@ghostery/adblocker-electron` pulls the npm `electron` package in as a
regular dependency. It is an install shim plus extractor binaries for other
platforms and is never used at runtime, so the PKGBUILD removes it along with
its helpers (`@electron/get`, `env-paths`, `semver`).
