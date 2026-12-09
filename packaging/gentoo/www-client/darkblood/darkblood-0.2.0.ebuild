EAPI=8

inherit desktop xdg

DESCRIPTION="A small web browser: real ad blocking, built-in passkeys, userscripts"
HOMEPAGE="https://github.com/cupiddlmao/darkblood"
# Keep ELECTRON_PV in step with devDependency "electron" in package.json: it is
# the version the browser is tested against. Gentoo ships no Electron package,
# so the official prebuilt runtime is bundled and the app runs on that.
ELECTRON_PV="45.5.0"
SRC_URI="
	https://github.com/cupiddlmao/darkblood/archive/refs/tags/v${PV}.tar.gz -> ${P}.tar.gz
	https://github.com/electron/electron/releases/download/v${ELECTRON_PV}/electron-v${ELECTRON_PV}-linux-x64.zip
"
S="${WORKDIR}/${P}"

LICENSE="MIT"
SLOT="0"
KEYWORDS="~amd64"
RESTRICT="strip"

# Libraries the bundled runtime links against, taken from its NEEDED entries.
# dev-libs/atk is deliberately absent: at-spi2-core 2.46 absorbed it, and it is
# what ships libatk-1.0 and libatk-bridge today.
RDEPEND="
	>=app-accessibility/at-spi2-core-2.46.0
	dev-libs/expat
	dev-libs/glib:2
	dev-libs/nspr
	dev-libs/nss
	media-libs/alsa-lib
	media-libs/mesa[opengl(+)]
	net-print/cups
	sys-apps/dbus
	virtual/libudev
	x11-libs/cairo
	x11-libs/gtk+:3
	x11-libs/libX11
	x11-libs/libXcomposite
	x11-libs/libXdamage
	x11-libs/libXext
	x11-libs/libXfixes
	x11-libs/libXrandr
	x11-libs/libxcb
	x11-libs/libxkbcommon
	x11-libs/pango
"
BDEPEND="
	app-arch/unzip
	net-libs/nodejs[npm]
"

src_unpack() {
	unpack "${P}.tar.gz"

	# Electron's zip has no top-level directory: give it one of its own so its
	# files cannot mix with the application tree.
	mkdir -p "${WORKDIR}/runtime" || die
	cd "${WORKDIR}/runtime" || die
	unpack "electron-v${ELECTRON_PV}-linux-x64.zip"
}

src_compile() {
	# Production dependencies only. --ignore-scripts keeps the npm electron
	# package's postinstall from downloading a second, unbundled runtime.
	npm ci --omit=dev --ignore-scripts --no-audit --no-fund ||
		die "npm ci failed (needs network access; drop network-sandbox from FEATURES)"
}

src_test() {
	npm test || die "tests failed"
}

src_install() {
	local appdir="/usr/$(get_libdir)/${PN}"

	# Electron finds chrome-sandbox next to its own binary, so the runtime and
	# the application stay in separate directories.
	insinto "${appdir}/runtime"
	doins -r "${WORKDIR}/runtime"/*
	fperms 0755 "${appdir}/runtime/electron" "${appdir}/runtime/chrome_crashpad_handler"

	# The sandbox helper needs to be setuid root unless the kernel allows
	# unprivileged user namespaces, which the sandbox uses when it can.
	fowners root:root "${appdir}/runtime/chrome-sandbox"
	fperms 4755 "${appdir}/runtime/chrome-sandbox"

	insinto "${appdir}/app"
	doins main.js preload.js renderer.js hooks.js package.json style.css
	doins index.html newtab.html settings.html history.html scripts.html notes.html \
		downloads.html bookmarks.html
	doins -r lib node_modules

	# require('electron') resolves to the runtime's own builtin, never to this
	# npm copy, which is only a download shim plus zip extractors built for
	# other platforms. Its helpers serve nothing else.
	local nm="${ED}${appdir}/app/node_modules"
	rm -rf "${nm}/electron" "${nm}/@electron-internal" "${nm}/@electron" \
		"${nm}/env-paths" "${nm}/semver" || die
	find "${nm}/.bin" -type l ! -exec test -e {} \; -delete

	# ELECTRON_RUN_AS_NODE makes Electron behave as plain node, where the
	# 'electron' module does not exist and the app cannot start. Some
	# environments set it globally, so clear it in the launcher.
	{
		echo '#!/bin/sh'
		echo 'unset ELECTRON_RUN_AS_NODE'
		echo
		echo "exec \"${appdir}/runtime/electron\" \"${appdir}/app\" \"\$@\""
	} > "${T}/${PN}" || die
	exeinto /usr/bin
	doexe "${T}/${PN}"

	newicon -s scalable "${FILESDIR}/${PN}.svg" "${PN}.svg"
	domenu "${FILESDIR}/${PN}.desktop"

	dodoc README.md
	insinto /usr/share/licenses/${PN}
	doins LICENSE
}

pkg_postinst() {
	xdg_pkg_postinst

	einfo "Your profile (history, bookmarks, passkeys) lives in"
	einfo "~/.config/darkblood-browser and survives updates."
}
