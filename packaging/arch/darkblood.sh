#!/bin/sh
# Launcher for the packaged darkblood browser.
#
# Use the same runtime as the PKGBUILD dependency. Its Arch wrapper reads
# electron44-flags.conf or electron-flags.conf in the user's config directory.
#
# ELECTRON_RUN_AS_NODE makes Electron behave like plain node, where the
# 'electron' module does not exist and the app cannot start. Some environments
# set it globally, so clear it here.
unset ELECTRON_RUN_AS_NODE

bin=/usr/bin/electron44
if [ ! -x "$bin" ]; then
  echo "darkblood: Electron 44 is missing (install the 'electron44' package)" >&2
  exit 1
fi

exec "$bin" /usr/lib/darkblood "$@"
