#!/bin/bash
#
#  build.sh
#  AppleMailMCP
#
#  Created by Michel Storms on 21/10/2026.
#
#  Builds the menu-bar app into app/build/AppleMailMCP.app and signs it.
#
#    app/build.sh                 Developer ID if one is in the keychain, else ad hoc
#    SIGN_IDENTITY=- app/build.sh ad hoc, for a quick local build
#
#  Sparkle checks https://michelstorms.com/applemailmcp/sparkle/appcast.xml, signed
#  with the "applemailmcp" EdDSA key, as the other apps' feeds are (Info.plist).
#  SPARKLE_FEED_URL / SPARKLE_PUBLIC_KEY override them, for a test feed; set
#  either to "" to build with updates off.
#
#  The servers ship inside, under Contents/Resources/server (bundle-server.sh, #98).
#  NO_SERVER=1 leaves them out, for a quick build of the app alone.
#
#  GUMROAD_PRODUCT_ID turns the license check on (#100), GUMROAD_URL is where to buy.
#  Without a product id the build needs no license, as every developer build does.
#
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out="$here/build"
bundle="$out/AppleMailMCP.app"

identity="${SIGN_IDENTITY:-}"
if [ -z "$identity" ]; then
  identity="$(security find-identity -v -p codesigning 2>/dev/null \
    | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)"
  identity="${identity:--}"
fi

echo "building (release)"
( cd "$here" && swift build -c release --product AppleMailMCPBar >/dev/null )
bin="$(cd "$here" && swift build -c release --show-bin-path)"
framework="$(find "$bin" "$here/.build/artifacts" -name Sparkle.framework -type d -maxdepth 6 2>/dev/null | head -1)"
[ -n "$framework" ] || { echo "build: Sparkle.framework not found" >&2; exit 1; }

echo "assembling $bundle"
rm -rf "$bundle"
mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Frameworks"
cp "$bin/AppleMailMCPBar" "$bundle/Contents/MacOS/"
cp "$here/Info.plist" "$bundle/Contents/Info.plist"
mkdir -p "$bundle/Contents/Resources"
cp "$here/Resources/"* "$bundle/Contents/Resources/"
ditto "$framework" "$bundle/Contents/Frameworks/Sparkle.framework"
if [ "${NO_SERVER:-0}" != "1" ]; then
  "$here/bundle-server.sh" "$bundle/Contents/Resources/server"
fi
install_name_tool -add_rpath "@executable_path/../Frameworks" "$bundle/Contents/MacOS/AppleMailMCPBar" 2>/dev/null || true

plist="$bundle/Contents/Info.plist"
if [ -n "${SPARKLE_FEED_URL+set}" ]; then
  /usr/libexec/PlistBuddy -c "Set :SUFeedURL $SPARKLE_FEED_URL" "$plist"
fi
if [ -n "${SPARKLE_PUBLIC_KEY+set}" ]; then
  /usr/libexec/PlistBuddy -c "Set :SUPublicEDKey $SPARKLE_PUBLIC_KEY" "$plist"
fi
/usr/libexec/PlistBuddy -c "Set :AMMGumroadProductID ${GUMROAD_PRODUCT_ID:-}" "$plist"
/usr/libexec/PlistBuddy -c "Set :AMMGumroadURL ${GUMROAD_URL:-}" "$plist"
if [ -n "${VERSION:-}" ]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$plist"
fi
if [ -n "${BUILD_NUMBER:-}" ]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$plist"
fi

echo "signing with: $identity"
# Inside out, as Sparkle's documentation lays out: its helpers, then the
# framework, then the app. Hardened runtime only with a real identity, so a
# Developer ID build can be notarised: under it an ad hoc app refuses to load
# its own framework, since ad hoc signatures carry no team to match.
sign() { codesign --force --timestamp=none --sign "$identity" "$@"; }
if [ "$identity" != "-" ]; then
  sign() { codesign --force --timestamp --options runtime --sign "$identity" "$@"; }
fi
# The bundled Mach-Os each keep a fixed identifier, which is what a privacy grant
# attaches to, so a grant survives updates. Node's V8 needs JIT under the hardened
# runtime; the helpers need the Calendars (and Reminders) entitlements for EventKit to ask at all.
server="$bundle/Contents/Resources/server"
if [ -d "$server" ]; then
  sign --identifier com.stormychel.applemailmcp.node --entitlements "$here/node.entitlements" "$server/bin/node"
  helper="$server/helpers/calendar-delete/build/applecal-delete"
  [ -e "$helper" ] && sign --identifier com.stormychel.applemailmcp.calendar-delete \
    --entitlements "$here/calendar-delete.entitlements" "$helper"
  bridge="$server/helpers/eventkit-bridge/build/applemail-eventkit"
  [ -e "$bridge" ] && sign --identifier com.stormychel.applemailmcp.eventkit-bridge \
    --entitlements "$here/eventkit-bridge.entitlements" "$bridge"
  # Anything else that is a Mach-O (a dependency's prebuilt binary, say) is signed too,
  # or notarisation refuses the app.
  while IFS= read -r file; do
    [ "$file" = "$server/bin/node" ] || [ "$file" = "${helper:-}" ] || [ "$file" = "${bridge:-}" ] && continue
    file -b "$file" | grep -q 'Mach-O' && sign "$file"
  done < <(find "$server" -type f -perm +111)
fi
sparkle="$bundle/Contents/Frameworks/Sparkle.framework"
for helper in \
  "$sparkle/Versions/B/XPCServices/Installer.xpc" \
  "$sparkle/Versions/B/XPCServices/Downloader.xpc" \
  "$sparkle/Versions/B/Autoupdate" \
  "$sparkle/Versions/B/Updater.app"; do
  [ -e "$helper" ] && sign --preserve-metadata=entitlements "$helper"
done
sign "$sparkle"
sign "$bundle"
codesign --verify --deep --strict "$bundle"
echo "built $bundle"
