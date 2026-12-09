# darkblood for Gentoo

A small Gentoo overlay with an ebuild for the darkblood browser.

```
packaging/gentoo/
├── metadata/layout.conf          masters = gentoo
├── profiles/repo_name            darkblood
└── www-client/darkblood/
    ├── darkblood-0.2.0.ebuild
    ├── Manifest                      checksums for both distfiles
    ├── metadata.xml
    └── files/
        ├── darkblood.desktop
        └── darkblood.svg
```

## Download and install

Everything comes from the repository; Portage fetches the source and the
Electron runtime itself. Run:

```sh
git clone https://github.com/cupiddlmao/darkblood.git
cd darkblood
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
echo 'www-client/darkblood ~amd64' | sudo tee -a /etc/portage/package.accept_keywords
sudo emerge -av www-client/darkblood
```

Then start it from the application menu or with `darkblood`.

If Portage cannot solve the Electron runtime's graphics dependencies, check
that a desktop profile is selected (a plain stage3 has none):

```sh
eselect profile list
sudo eselect profile set default/linux/amd64/23.0/desktop
```

On a machine already running a graphical desktop, this is normally already
the case.

## Both distfiles are published

The ebuild fetches the `v0.2.0` tag archive from GitHub and the Electron
runtime from Electron's own release, so Portage needs no local staging. The
`Manifest` committed next to the ebuild holds both checksums — which is why the
tag had to exist before it could be generated.

The 0.2.0 entry in the committed Manifest carries placeholder checksums,
because its tag did not exist when the ebuild was bumped. Once the tag
archive is there, generate the Manifest from the fetched archive and commit
it with the ebuild:

```sh
sudo ebuild /var/db/repos/darkblood/www-client/darkblood/darkblood-<ver>.ebuild manifest
```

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
   from there) and rename `darkblood-0.2.0.ebuild` to the new `PV`.
2. Bump `ELECTRON_PV` in the ebuild only when you raise Electron deliberately.
3. Tag `vX.Y.Z`, push the tag, and publish the GitHub release for it — the
   "Check for updates" button compares against the newest release, so the
   check can only work once a release exists.
4. Regenerate the Manifest and commit it.
