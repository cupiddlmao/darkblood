#!/bin/sh
# Builds the source tarball makepkg expects, from the current checkout.
#
#     cd packaging/arch && ./make-tarball.sh && makepkg -si
#
# The tarball is what PKGBUILD unpacks and builds from, so it is made from the
# files on disk (including uncommitted work), with the development-only parts
# left out.
set -e

cd "$(dirname "$0")"
repo=$(git rev-parse --show-toplevel 2>/dev/null) || repo=$(cd ../.. && pwd)
version=$(node -p "require('$repo/package.json').version")
name=darkblood
tarball="$name-$version.tar.gz"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/$name-$version"
(cd "$repo" && tar \
  --exclude=./node_modules \
  --exclude=./.git \
  --exclude=./.freebuff \
  --exclude=./packaging \
  --exclude=./.DS_Store \
  -cf - .) | tar -xf - -C "$work/$name-$version"

rm -f "$tarball"
(cd "$work" && tar -czf "$repo/packaging/arch/$tarball" "$name-$version")

echo "wrote packaging/arch/$tarball"
echo "now run: cd packaging/arch && makepkg -si"
