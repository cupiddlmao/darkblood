# darkblood for Gentoo

A small Gentoo overlay with an ebuild for the darkblood browser.

```
packaging/gentoo/
├── metadata/layout.conf          masters = gentoo
├── profiles/repo_name            darkblood
└── www-client/darkblood/
    ├── darkblood-0.1.0.ebuild
    ├── metadata.xml
    └── files/
        ├── darkblood.desktop
        └── darkblood.svg
```

## Install

Copy the overlay somewhere permanent and point Portage at it:

```sh
sudo mkdir -p /var/db/repos /etc/portage/repos.conf
sudo cp -r packaging/gentoo /var/db/repos/darkblood
printf '[darkblood]\nlocation = /var/db/repos/darkblood\n' \
  | sudo tee /etc/portage/repos.conf/darkblood.conf
```

If you use `eselect repository`, that last step is instead:

```sh
sudo eselect repository enable darkblood   # after adding it to /etc/portage/repos.conf
```

The package is `~amd64` and testing, so accept that keyword:

```sh
echo 'www-client/darkblood ~amd64' | sudo tee /etc/portage/package.accept_keywords/darkblood
sudo emerge -av www-client/darkblood
```

Then start it from the application menu or with `darkblood`.

## The source tarball

The ebuild fetches `https://github.com/cupiddlmao/darkblood/archive/refs/tags/v${PV}.tar.gz`,
so the tag has to exist upstream. Until it does, build the tarball locally from
a checkout and drop it in `DISTDIR`:

```sh
cd packaging/arch && ./make-tarball.sh
sudo cp darkblood-0.1.0.tar.gz "$(portageq distdir)/"
```

`make-tarball.sh` produces the same directory layout as a GitHub archive
(`darkblood-0.1.0/`), but not the same bytes. So when the real tag exists,
generate the Manifest from the fetched archive:

```sh
sudo ebuild /var/db/repos/darkblood/www-client/darkblood/darkblood-0.1.0.ebuild manifest
```

Commit the resulting `Manifest` alongside the ebuild. The Electron distfile
hash is stable and needs no regeneration.

## Why the runtime is bundled

Gentoo has no Electron package: there is no `dev-util/electron`, no Electron
eclass, and nothing in the tree or in GURU that provides the runtime, so an
" depend on system Electron" ebuild like the Arch one is not possible. This
package therefore bundles the official prebuilt Electron binary, fetched from
Electron's own GitHub release, which is the usual approach for Electron
applications on Gentoo.

`RDEPEND` lists the libraries that binary links against — taken from its
`NEEDED` entries (`objdump -p`), not guessed:

- `dev-libs/nss`, `dev-libs/nspr`, `media-libs/alsa-lib`, `dev-libs/expat`,
  `net-print/cups`, `sys-apps/dbus`, `virtual/libudev`
- `x11-libs/gtk+:3`, `x11-libs/cairo`, `x11-libs/pango`, with
  `x11-libs/libX11`, `libxcb`, `libXcomposite`, `libXdamage`, `libXext`,
  `libXfixes`, `libXrandr`, `libxkbcommon`
- `media-libs/mesa[opengl(+)]` for `libgbm.so.1`
- `>=app-accessibility/at-spi2-core-2.46.0` for `libatspi.so.0`, and for
  `libatk-1.0.so.0` / `libatk-bridge-2.0.so.0`: at-spi2-core absorbed
  `dev-libs/atk`, which pkgcheck flags as deprecated, so depending on it
  directly would be wrong.

Two consequences of bundling, both handled in the ebuild:

- `RESTRICT="strip"`, since stripping a prebuilt binary breaks it.
- `runtime/chrome-sandbox` is installed setuid root, which the renderer sandbox
  needs unless the kernel allows unprivileged user namespaces.

`node_modules` for the app's own dependencies (`adm-zip`,
`@ghostery/adblocker-electron`, `electron-chrome-extensions`) is built by
`npm ci` during the build, so `src_compile` needs network access. With
`FEATURES="network-sandbox"` it will fail; drop that feature or use a
vendored dependency tarball. The npm copy of the `electron` package is
removed at install time: `require('electron')` resolves to the runtime's own
builtin, and the npm package is nothing but a download shim plus zip
extractors for other platforms.

## Laying out the install

| Path | What it is |
| --- | --- |
| `/usr/lib64/darkblood/runtime/` | Electron runtime + license files |
| `/usr/lib64/darkblood/app/` | the browser's own code + `node_modules` |
| `/usr/bin/darkblood` | launcher: clears `ELECTRON_RUN_AS_NODE`, execs the bundled runtime |
| `/usr/share/applications/darkblood.desktop` | menu entry |
| `~/.config/darkblood-browser` | profile, untouched by upgrades |

## Releasing a new version

1. Bump `version` in `package.json` (the settings page reads the running version
   from there) and rename `darkblood-0.1.0.ebuild` to the new `PV`.
2. Bump `ELECTRON_PV` in the ebuild only when you raise Electron deliberately.
3. Tag `vX.Y.Z`, push the tag, and publish the GitHub release for it — the
   "Check for updates" button compares against the newest release, so the
   check can only work once a release exists.
4. Regenerate the Manifest and commit it.
