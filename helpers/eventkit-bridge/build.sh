#!/usr/bin/env bash
#
#  build.sh
#  AppleMailMCP
#
#  Created by Michel Storms on 26/10/2026.
#
#  Builds the EventKit helper the remote server's Calendar and Reminders write
#  tools speak to (#111), ported from GrokBotMCP's bin/grokbot build-eventkit.
#  EventKit only grants access to a binary carrying the Calendars and Reminders
#  usage descriptions, embedded here as __TEXT,__info_plist. Ad-hoc signed with
#  a fixed identifier, which is what the grant attaches to.
#
#  Usage: helpers/eventkit-bridge/build.sh [<output dir>]   (default: its build/)
#

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${1:-$HERE/build}"
mkdir -p "$OUT"

swiftc -O \
  -o "$OUT/applemail-eventkit" \
  "$HERE/main.swift" \
  -framework EventKit -framework Foundation \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$HERE/Info.plist"

codesign --force --sign - --identifier com.stormychel.applemailmcp.eventkit-bridge "$OUT/applemail-eventkit"
echo "$OUT/applemail-eventkit"
