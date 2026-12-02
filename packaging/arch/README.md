# darkblood for Arch Linux

An Arch package for the darkblood browser. The app is plain JavaScript on top
of Electron, so there is nothing to compile — the package installs the source
tree and uses the Electron runtime from the Arch repos.

## Install

Build and install from a checkout of the repository:

    cd packaging/arch
    ./make-tarball.sh
    makepkg -si

`makepkg -si` asks for the sudo password and installs the package with
pacman. To install the finished package on another machine instead:

    scp darkblood-0.1.0-1-any.pkg.tar.zst friend@host:/tmp/
    ssh friend@host 'sudo pacman -U /tmp/darkblood-0.1.0-1-any.pkg.tar.zst'

The `electron44` dependency is pulled from the official repositories
automatically.

After installing, darkblood appears in the application menu. It can also be
started from a terminal with `darkblood`.

## How it is put together

| Path | What it is |
| --- | --- |
| `PKGBUILD` | the package recipe |
| `make-tarball.sh` | builds the source tarball from the checkout |
| `darkblood.sh` | `/usr/bin/darkblood`, the launcher |
| `darkblood.desktop` | the application menu entry |
| `darkblood.svg` | the icon |

The launcher picks the newest `/usr/bin/electron*` it finds, because Arch ships
each Electron major under its own name (`electron44`, `electron43`, ...) and
the `electron` meta package follows the newest stable release.

The app itself lives in `/usr/lib/darkblood`. Its profile — history,
bookmarks, cookies, the encrypted passkey vault — stays in
`~/.config/darkblood-browser` and is untouched when the package is upgraded or
removed.

## Releasing a new version

1. Bump `version` in `package.json`. The settings page reads the running
   version from there.
2. Bump `pkgver` in `PKGBUILD` to match and set `pkgrel=1`.
3. Tag `vX.Y.Z` and push the tag.
4. Publish a GitHub release for that tag. The "Check for updates" button in
   the settings page compares the installed version against the latest
   release, so a release has to exist for the check to find anything.
5. Run `updpkgsums` to fill in the checksums.

## Note on the Electron runtime

The npm `electron` package is only a development dependency. It is not shipped
in the package: the runtime comes from the Arch repos, so pacman keeps it
updated and the package stays small (about 1.7 MB).

`@ghostery/adblocker-electron` pulls the npm `electron` package in as a
regular dependency. It is an install shim plus extractor binaries for other
platforms and is never used at runtime, so the PKGBUILD removes it along with
its helpers (`@electron/get`, `env-paths`, `semver`).
