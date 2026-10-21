#!/bin/bash
#
#  release.sh
#  AppleMailMCP
#
#  Created by Michel Storms on 21/10/2026.
#
#  Publishes the menu-bar app as a Sparkle update, the way GhostPlug, ClaudGet
#  and CatchMatch publish theirs: into the michelstorms.com site repo, which
#  GitHub Pages serves (#81).
#
#    app/release.sh 1.0.1 [-m "What changed"]   build, notarise, sign, publish
#    app/release.sh --test 1.0.1                 everything local, no notarising or publishing
#
#  Published layout, served at $CDN_BASE:
#    applemailmcp/sparkle/appcast.xml
#    applemailmcp/sparkle/releases/AppleMailMCP_v{version}_{build}.zip
#    applemailmcp/sparkle/notes/applemailmcp-{version}.html
#
#  SUFeedURL in app/Info.plist is compiled into every copy, so CDN_BASE must keep
#  matching it; moving it strands every installed copy.
#
#  Needs: the Developer ID certificate, the "notary-profile" notarytool keychain
#  profile (AMM_NOTARY_PROFILE), the "applemailmcp" Sparkle EdDSA key in the login
#  keychain (AMM_SPARKLE_ACCOUNT), and a checkout of stormychel.github.io on its
#  publishing branch (AMM_SITE_REPO, AMM_SITE_BRANCH). The feed's history is read from
#  that checkout, so even --test needs it present.
#
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
test_mode=0
message=""
version=""
while [ $# -gt 0 ]; do
  case "$1" in
    --test) test_mode=1 ;;
    -m|--message) message="${2:-}"; shift ;;
    -h|--help) sed -n '2,27p' "$0"; exit 0 ;;
    *) version="$1" ;;
  esac
  shift
done
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "release: give a version like 1.0.1" >&2; exit 2; }

CDN_BASE="${AMM_CDN_BASE:-https://michelstorms.com/applemailmcp/sparkle}"
SITE_REPO="${AMM_SITE_REPO:-$HOME/Source/stormychel.github.io}"
SITE_BRANCH="${AMM_SITE_BRANCH:-main}"
NOTARY_PROFILE="${AMM_NOTARY_PROFILE:-notary-profile}"
SPARKLE_ACCOUNT="${AMM_SPARKLE_ACCOUNT:-applemailmcp}"
prefix="applemailmcp/sparkle"
feed_in_plist="$(/usr/libexec/PlistBuddy -c 'Print :SUFeedURL' "$here/Info.plist")"
[ "$feed_in_plist" = "$CDN_BASE/appcast.xml" ] || {
  echo "release: Info.plist feeds from $feed_in_plist, not $CDN_BASE/appcast.xml" >&2
  exit 1
}

# Checked before anything is built, so a release cannot be half-made and then stuck.
[ -d "$SITE_REPO/.git" ] || { echo "release: no site checkout at $SITE_REPO" >&2; exit 1; }
if [ "$test_mode" -eq 0 ]; then
  branch="$(git -C "$SITE_REPO" branch --show-current)"
  [ "$branch" = "$SITE_BRANCH" ] || { echo "release: $SITE_REPO is on $branch, not $SITE_BRANCH" >&2; exit 1; }
  if [ -n "$(git -C "$SITE_REPO" status --porcelain -- "$prefix")" ]; then
    echo "release: $SITE_REPO has uncommitted changes under $prefix; clear them first" >&2
    exit 1
  fi
  # The feed's history is read from the publishing branch itself, brought up to date,
  # not over HTTP: a failed fetch or a page Pages still has cached would otherwise
  # look like no releases at all, and the new feed would replace the real one.
  git -C "$SITE_REPO" pull -q --ff-only origin "$SITE_BRANCH" || {
    echo "release: could not bring $SITE_REPO up to date with origin/$SITE_BRANCH" >&2
    exit 1
  }
fi

# The build number is how Sparkle orders releases, so it only ever goes up: one more
# than the highest already in the feed.
feed_file="$SITE_REPO/$prefix/appcast.xml"
feed_now=""
[ -f "$feed_file" ] && feed_now="$(cat "$feed_file")"
last_build="$(printf '%s' "$feed_now" | sed -n 's/.*sparkle:version="\([0-9]*\)".*/\1/p' | sort -n | tail -1)"
build=$(( ${last_build:-0} + 1 ))
if printf '%s' "$feed_now" | grep -q "sparkle:shortVersionString=\"$version\""; then
  echo "release: $version is already in the feed" >&2
  exit 1
fi

out="$here/build/release-$version"
rm -rf "$out"
mkdir -p "$out"
echo "== building $version ($build)"
# A test feed or key left in the environment must never reach a published copy.
# NO_SERVER is for quick local builds; a release always carries the servers.
env -u SPARKLE_FEED_URL -u SPARKLE_PUBLIC_KEY -u NO_SERVER VERSION="$version" BUILD_NUMBER="$build" "$here/build.sh"
app="$here/build/AppleMailMCP.app"
built="$app/Contents/Info.plist"
for key in SUFeedURL SUPublicEDKey; do
  [ "$(/usr/libexec/PlistBuddy -c "Print :$key" "$built")" = "$(/usr/libexec/PlistBuddy -c "Print :$key" "$here/Info.plist")" ] || {
    echo "release: the built app's $key differs from app/Info.plist" >&2
    exit 1
  }
done
server="$app/Contents/Resources/server"
[ -x "$server/bin/node" ] && [ -f "$server/src/server.ts" ] && [ -f "$server/release.json" ] || {
  echo "release: the built app has no bundled servers" >&2
  exit 1
}
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$built")" = "$build" ] || { echo "release: build number not applied" >&2; exit 1; }
if [ -n "$(/usr/libexec/PlistBuddy -c 'Print :AMMGumroadProductID' "$built")" ]; then
  echo "== licensing: on (Gumroad product $(/usr/libexec/PlistBuddy -c 'Print :AMMGumroadProductID' "$built"))"
else
  echo "== licensing: off (no GUMROAD_PRODUCT_ID)"
fi
identity="$(codesign -dvv "$app" 2>&1 | sed -n 's/^Authority=\(Developer ID Application:.*\)/\1/p' | head -1)"
[ -n "$identity" ] || { echo "release: the app is not Developer ID-signed; a release needs it" >&2; exit 1; }

zip="$out/AppleMailMCP_v${version}_${build}.zip"
if [ "$test_mode" -eq 0 ]; then
  echo "== notarising"
  ditto -c -k --keepParent "$app" "$out/notarize.zip"
  xcrun notarytool submit "$out/notarize.zip" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$app"
  rm -f "$out/notarize.zip"
else
  echo "== test mode: not notarising"
fi
ditto -c -k --keepParent "$app" "$zip"

echo "== signing the update"
sign_update="$(find "$here/.build/artifacts" -type f -name sign_update -not -path '*/old_dsa_scripts/*' | head -1)"
[ -n "$sign_update" ] || { echo "release: Sparkle's sign_update not found; run swift build in app/ first" >&2; exit 1; }
signature="$("$sign_update" --account "$SPARKLE_ACCOUNT" "$zip")"
# sign_update prints: sparkle:edSignature="…" length="…"
printf '%s' "$signature" | grep -q 'sparkle:edSignature=' || { echo "release: sign_update gave no signature" >&2; exit 1; }

notes_text="${message:-$(git -C "$here/.." log -1 --format=%s)}"
escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'; }
notes="$out/applemailmcp-$version.html"
cat > "$notes" <<HTML
<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>AppleMailMCP $version</title>
<style>body{font:14px -apple-system,sans-serif;margin:16px;color:#222}@media(prefers-color-scheme:dark){body{color:#eee;background:#1e1e1e}}</style>
</head><body><h3>AppleMailMCP $version</h3><p>$(escape "$notes_text")</p></body></html>
HTML

date_rfc="$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')"
item="    <item>
      <title>Version $version</title>
      <sparkle:releaseNotesLink>$CDN_BASE/notes/applemailmcp-$version.html</sparkle:releaseNotesLink>
      <pubDate>$date_rfc</pubDate>
      <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>
      <enclosure
          url=\"$CDN_BASE/releases/$(basename "$zip")\"
          sparkle:shortVersionString=\"$version\"
          sparkle:version=\"$build\"
          sparkle:os=\"macos\"
          $signature
          type=\"application/octet-stream\" />
    </item>"

appcast="$out/appcast.xml"
if printf '%s' "$feed_now" | grep -q '<channel>'; then
  # Newest first: the new item goes straight after the channel's header fields.
  # Through the environment: BSD awk refuses a newline in a -v value.
  printf '%s\n' "$feed_now" | ITEM="$item" WHEN="$date_rfc" awk '
    /<lastBuildDate>/ { sub(/<lastBuildDate>.*<\/lastBuildDate>/, "<lastBuildDate>" ENVIRON["WHEN"] "</lastBuildDate>") }
    { print }
    /<\/lastBuildDate>/ && !done { print ""; print ENVIRON["ITEM"]; done = 1 }
  ' > "$appcast"
  grep -q "sparkle:shortVersionString=\"$version\"" "$appcast" || { echo "release: could not add the item to the feed" >&2; exit 1; }
else
  cat > "$appcast" <<XML
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"
     xmlns:sparkle="https://sparkle-project.org/xmlns/sparkle"
     xmlns:dc="http://purl.org/dc/elements/1.1/">

  <channel>
    <title>AppleMailMCP Updates</title>
    <link>$CDN_BASE/appcast.xml</link>
    <description>Release feed for the AppleMailMCP menu-bar app</description>
    <language>en</language>
    <lastBuildDate>$date_rfc</lastBuildDate>

$item
  </channel>
</rss>
XML
fi
xmllint --noout "$appcast"

echo
echo "== $version ($build) is ready in $out"
echo "   $(basename "$zip"), $(stat -f%z "$zip") bytes"
echo "   notes: $notes_text"
if [ "$test_mode" -eq 1 ]; then
  echo "== test mode: nothing published"
  exit 0
fi

read -r -p "Publish to $CDN_BASE? [y/N] " answer
[ "$answer" = "y" ] || [ "$answer" = "Y" ] || { echo "Not published; everything is in $out."; exit 0; }

dest="$SITE_REPO/$prefix"
mkdir -p "$dest/releases" "$dest/notes"
cp "$zip" "$dest/releases/"
cp "$notes" "$dest/notes/"
cp "$appcast" "$dest/appcast.xml"
git -C "$SITE_REPO" add -- "$prefix"
git -C "$SITE_REPO" commit -q -m "AppleMailMCP $version ($build)" -- "$prefix"
if ! git -C "$SITE_REPO" push -q origin "$SITE_BRANCH"; then
  echo "release: committed but not pushed; run git pull --rebase && git push in $SITE_REPO" >&2
  exit 1
fi
echo "== published. Live within a minute or so (Pages caches about ten):"
echo "   $CDN_BASE/appcast.xml"
