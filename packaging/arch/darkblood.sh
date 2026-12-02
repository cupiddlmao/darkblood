#!/bin/sh
# Launcher for the packaged darkblood browser.
#
# Arch ships each Electron major under its own name (/usr/bin/electron44, ...),
# so pick the newest one installed. The wrapper script also picks up the
# system-wide flags from /etc/electron-flags.conf.
#
# ELECTRON_RUN_AS_NODE makes Electron behave like plain node, where the
# 'electron' module does not exist and the app cannot start. Some environments
# set it globally, so clear it here.
unset ELECTRON_RUN_AS_NODE

bin=$(ls /usr/bin/electron[0-9]* 2>/dev/null | sort -V | tail -n 1)
if [ -z "$bin" ]; then
  echo "darkblood: no Electron runtime found (install the 'electron' package)" >&2
  exit 1
fi

exec "$bin" /usr/lib/darkblood "$@"
