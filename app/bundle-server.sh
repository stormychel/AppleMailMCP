#!/bin/bash
#
#  bundle-server.sh
#  AppleMailMCP
#
#  Created by Michel Storms on 21/10/2026.
#
#  Lays out the servers the app ships with (#98): a pinned Node, the committed
#  sources with production dependencies, and the calendar delete helper, so a
#  buyer needs no Node, Homebrew or checkout. build.sh signs what this makes.
#
#    app/bundle-server.sh <dest>          dest becomes Contents/Resources/server
#
#  NODE_VERSION picks another Node, NODE_ARCHS the slices (default arm64: the
#  app is Apple silicon only; "arm64 x64" makes a universal Node, twice the size);
#  REF another revision (default HEAD). Like
#  deploy.sh it exports from git, so uncommitted edits never ship.
#
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"
dest="${1:?usage: bundle-server.sh <dest>}"
NODE_VERSION="${NODE_VERSION:-24.22.1}"
NODE_ARCHS="${NODE_ARCHS:-arm64}"
REF="${REF:-HEAD}"
cache="$here/build/node-cache/v$NODE_VERSION"

rm -rf "$dest"
mkdir -p "$dest/bin" "$cache"

# Each slice checked against the release's published SHA-256 sums, then joined with
# lipo, which for the default single slice is a plain copy.
base="https://nodejs.org/dist/v$NODE_VERSION"
[ -s "$cache/SHASUMS256.txt" ] || curl -fsSL "$base/SHASUMS256.txt" -o "$cache/SHASUMS256.txt"
slices=()
for arch in $NODE_ARCHS; do
  name="node-v$NODE_VERSION-darwin-$arch"
  tarball="$cache/$name.tar.gz"
  [ -s "$tarball" ] || curl -fsSL "$base/$name.tar.gz" -o "$tarball"
  expected="$(awk -v f="$name.tar.gz" '$2 == f { print $1 }' "$cache/SHASUMS256.txt")"
  actual="$(shasum -a 256 "$tarball" | awk '{ print $1 }')"
  [ -n "$expected" ] && [ "$expected" = "$actual" ] || {
    rm -f "$tarball"
    echo "bundle-server: $name.tar.gz does not match its published checksum" >&2
    exit 1
  }
  tar -xzf "$tarball" -C "$cache" "$name/bin/node" "$name/LICENSE"
  slices+=("$cache/$name/bin/node")
done
lipo -create "${slices[@]}" -output "$dest/bin/node"
cp "$(dirname "${slices[0]}")/../LICENSE" "$dest/bin/NODE-LICENSE"

# Remote mode is disabled (#122): its server, CLI and EventKit helper stay out of the app.
git -C "$repo" archive "$REF" src helpers/calendar-delete package.json package-lock.json \
  ':(exclude)src/remote' ':(exclude)src/remote-server.ts' ':(exclude)src/remote-cli.ts' | tar -x -C "$dest"
( cd "$dest" && npm ci --omit=dev --ignore-scripts --silent >/dev/null 2>&1 ) || {
  echo "bundle-server: npm ci failed" >&2
  exit 1
}
"$dest/helpers/calendar-delete/build.sh" "$dest/helpers/calendar-delete/build" >/dev/null

# What the app's header shows for the bundled servers, in place of a release directory's name.
sha="$(git -C "$repo" rev-parse --short "$REF")"
printf '{"sha": "%s", "node": "%s"}\n' "$sha" "$NODE_VERSION" > "$dest/release.json"

# Must start from what Claude registers: node running a .ts file.
"$dest/bin/node" -e 'process.exit(0)'
echo "bundled server $sha with Node $NODE_VERSION in $dest"
