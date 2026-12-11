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

# Ozone picks its backend before main.js runs. Native Wayland can render a
# black window with proprietary NVIDIA; use XWayland if both are available.
if [ -n "${DISPLAY:-}" ] && [ -n "${WAYLAND_DISPLAY:-}" ] && [ -d /sys/module/nvidia ] &&
   [ -z "${ELECTRON_OZONE_PLATFORM_HINT:-}" ]; then
  chosen=
  for arg; do
    case "$arg" in
      --ozone-platform|--ozone-platform=*|--ozone-platform-hint|--ozone-platform-hint=*) chosen=1 ;;
    esac
  done
  config=${XDG_CONFIG_HOME:-$HOME/.config}
  flags="$config/electron44-flags.conf"
  [ -f "$flags" ] || flags="$config/electron-flags.conf"
  if [ -f "$flags" ] && grep -Eq '^[[:space:]]*--ozone-platform(-hint)?([=[:space:]]|$)' "$flags"; then
    chosen=1
  fi
  [ -n "$chosen" ] || set -- --ozone-platform=x11 "$@"
fi

exec "$bin" /usr/lib/darkblood "$@"
