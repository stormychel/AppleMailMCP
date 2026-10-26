#!/usr/bin/env bash
#
#  deploy.sh
#  AppleMailMCP
#
#  Created by Michel Storms on 24/08/2026.
#
#  Publishes a committed revision to a stable location that Claude points at,
#  so the MCP server no longer runs out of a working tree where a branch switch
#  or a half-finished edit changes what every Claude session executes.
#
#  Releases are immutable and kept; `current` is a symlink flipped atomically
#  once the release has passed its tests and answered a real MCP handshake.
#

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="${APPLEMAIL_DEPLOY_ROOT:-$HOME/.local/share/applemail}"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
KEEP="${APPLEMAIL_KEEP_RELEASES:-5}"
SERVER_REL="src/server.ts"
CALENDAR_SERVER_REL="src/calendar-server.ts"
MESSAGES_SERVER_REL="src/messages-server.ts"
REMINDERS_SERVER_REL="src/reminders-server.ts"
NOTES_SERVER_REL="src/notes-server.ts"

REF="origin/main"
SKIP_TESTS=0
ACTION="deploy"

usage() {
  cat <<'USAGE'
Usage: scripts/deploy.sh [options] [<git-ref>]

  <git-ref>        Revision to deploy. Default: origin/main

Options:
  --status         Show what is deployed, and whether it is behind the remote
  --rollback       Point `current` back at the previous release
  --list           List retained releases
  --skip-tests     Deploy without running the suite (not recommended)
  --register       Print the claude mcp add commands for the deployed path
  -h, --help       This

The deployed tree is exported from git, so uncommitted and untracked files in
the working tree are never published.
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --status) ACTION="status" ;;
    --rollback) ACTION="rollback" ;;
    --list) ACTION="list" ;;
    --register) ACTION="register" ;;
    --skip-tests) SKIP_TESTS=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    *) REF="$1" ;;
  esac
  shift
done

say() { printf '  %s\n' "$*"; }
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }

LOCK="$ROOT/.deploy.lock"

# mkdir is atomic, so it doubles as the mutex. Every writer takes it —
# --rollback moves `current` just as a deploy does, and the two racing would
# leave the symlink pointed at a release the other is about to remove.
acquire_lock() {
  mkdir -p "$ROOT"
  if ! mkdir "$LOCK" 2>/dev/null; then
    die "another deploy is in progress. If none is, remove $LOCK"
  fi
  lock_held=1
}

release_lock() {
  [ "${lock_held:-0}" -eq 1 ] && rmdir "$LOCK" 2>/dev/null
  lock_held=0
  return 0
}

# The remote server (#113) runs from `current` under its own LaunchAgent, so it
# keeps the old code until it restarts. Restart it only when it is loaded.
restart_remote() {
  local label="gui/$(id -u)/com.stormychel.applemailmcp.remote"
  if launchctl print "$label" >/dev/null 2>&1; then
    launchctl kickstart -k "$label" >/dev/null 2>&1 && say "restarted the remote server" \
      || printf 'deploy: warning: could not restart the remote server; run scripts/applemail-remote start\n' >&2
  fi
}

# Point `current` at a release.
#
# `mv -h` is load-bearing: without it mv FOLLOWS the existing `current` symlink
# and moves the replacement inside the directory it points at, leaving `current`
# untouched while every command reports success. The verification afterwards is
# there because that failure was silent — the script said "current -> …" for a
# flip that never happened.
flip() {
  target="$1"
  tmp="$ROOT/.current.$$.tmp"
  ln -sfn "$target" "$tmp"
  mv -hf "$tmp" "$CURRENT"
  rm -f "$tmp"
  now="$(readlink "$CURRENT" 2>/dev/null || echo '')"
  [ "$now" = "$target" ] || die "failed to point current at $target (it is $now)"
}

deployed_sha() {
  [ -L "$CURRENT" ] || return 1
  basename "$(readlink "$CURRENT")" | sed 's/.*-//'
}

# MARK: - Read-only actions

case "$ACTION" in
  status)
    git -C "$REPO" fetch -q origin 2>/dev/null || say "(could not reach origin; comparing against local refs)"
    remote="$(git -C "$REPO" rev-parse --short "$REF" 2>/dev/null || echo unknown)"
    if live="$(deployed_sha)"; then
      printf 'deployed: %s -> %s\n' "$live" "$(readlink "$CURRENT")"
    else
      printf 'deployed: nothing at %s\n' "$CURRENT"
      live=""
    fi
    printf '%-9s %s\n' "$REF:" "$remote"
    if [ -n "$live" ] && [ "$live" = "$remote" ]; then
      printf 'up to date\n'
    elif [ -n "$live" ]; then
      printf 'BEHIND — run scripts/deploy.sh to publish %s\n' "$remote"
      git -C "$REPO" log --oneline "$live..$REF" 2>/dev/null | sed 's/^/  /' || true
    fi
    for server in applemail applecalendar applemessages applereminders applenotes; do
      registered="$(SERVER_NAME="$server" node -e 'try{const d=require(require("os").homedir()+"/.claude.json");const s=(d.mcpServers||{})[process.env.SERVER_NAME];process.stdout.write(s?(s.args||[]).join(" "):"(not registered)")}catch(e){process.stdout.write("(unreadable)")}' 2>/dev/null || echo "(unreadable)")"
      printf 'claude runs %-14s %s\n' "$server:" "$registered"
      case "$registered" in
        "$CURRENT"/*) ;;
        *) printf 'NOTE: %s is not pointed at the deployed copy. See --register.\n' "$server" ;;
      esac
    done
    exit 0
    ;;
  list)
    ls -1 "$RELEASES" 2>/dev/null | sort || die "no releases at $RELEASES"
    exit 0
    ;;
  register)
    printf 'claude mcp add applemail -s user -- node %s/%s\n' "$CURRENT" "$SERVER_REL"
    printf 'claude mcp add applecalendar -s user -- node %s/%s\n' "$CURRENT" "$CALENDAR_SERVER_REL"
    printf 'claude mcp add applemessages -s user -- node %s/%s\n' "$CURRENT" "$MESSAGES_SERVER_REL"
    printf 'claude mcp add applereminders -s user -- node %s/%s\n' "$CURRENT" "$REMINDERS_SERVER_REL"
    printf 'claude mcp add applenotes -s user -- node %s/%s\n' "$CURRENT" "$NOTES_SERVER_REL"
    printf '\n(remove the old registrations first: claude mcp remove applemail -s user)\n'
    printf '(calendar writes stay off unless APPLECAL_ENABLE_WRITE=1 is in that registration'"'"'s env)\n'
    printf '(reminder writes stay off unless APPLEREM_ENABLE_WRITE=1 is in that registration'"'"'s env)\n'
    printf '(mail writes stay off unless APPLEMAIL_ENABLE_WRITE=1 is in that registration'"'"'s env)\n'
    printf '(or set any switch for every registration at once in ~/.config/applemail/config.json; see applemail switches)\n'
    exit 0
    ;;
  rollback)
    [ -d "$RELEASES" ] || die "no releases to roll back to"
    acquire_lock
    trap 'release_lock' EXIT
    live="$(basename "$(readlink "$CURRENT" 2>/dev/null || echo '')")"
    [ -n "$live" ] || die "nothing is currently deployed"
    # A dangling `current` is not a position in the list. Without this check awk
    # never matches, `prev` ends up as the newest release, and rollback silently
    # flips FORWARD.
    [ -d "$RELEASES/$live" ] || die "current points at a missing release ($live); redeploy rather than rolling back"
    # Read the listing once and feed awk from a here-string: an early-exiting
    # awk on the end of a pipe SIGPIPEs `sort`, which trips pipefail.
    sorted="$(ls -1 "$RELEASES" | sort)"
    previous="$(awk -v live="$live" '$0 == live { print prev; exit } { prev = $0 }' <<<"$sorted")"
    [ -n "$previous" ] || die "$live is the oldest retained release; nothing to roll back to"
    flip "$RELEASES/$previous"
    say "rolled back to $previous"
    restart_remote
    say "restart Claude Code, or run: pkill -f '$SERVER_REL'; pkill -f '$CALENDAR_SERVER_REL'; pkill -f '$MESSAGES_SERVER_REL'; pkill -f '$REMINDERS_SERVER_REL'; pkill -f '$NOTES_SERVER_REL'"
    exit 0
    ;;
esac

# MARK: - Deploy

git -C "$REPO" fetch -q origin || say "(could not reach origin; deploying from local refs)"
sha="$(git -C "$REPO" rev-parse --short "$REF")" || die "unknown ref: $REF"

acquire_lock
trap 'release_lock' EXIT

if live="$(deployed_sha)" && [ "$live" = "$sha" ]; then
  say "$sha is already deployed; nothing to do"
  exit 0
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
release="$RELEASES/$stamp-$sha"
staging="$ROOT/.staging-$$"
committed=0

# P3: two deploys of the same sha inside one UTC second would collide, and
# `mv staging release` would nest the staging tree inside the existing release.
# The suffix joins with '.' rather than '-' so it sorts AFTER the un-suffixed
# name: '-' is 0x2D and '.' is 0x2E, so "…Z-sha" < "…Z.2-sha". With a dash the
# collision would sort as the OLDER release and quietly corrupt the ordering
# that rollback and pruning depend on.
suffix=1
while [ -e "$release" ]; do
  suffix=$((suffix + 1))
  release="$RELEASES/$stamp.$suffix-$sha"
done

cleanup() {
  rm -rf "$staging" "$ROOT"/.smoke-$$.log "$ROOT"/.tests-$$.log "$ROOT/.current.$$.tmp"
  # A release only earns its place once `current` points at it. Anything that
  # fails between the move and the flip must not be left behind looking real.
  # Never delete what `current` resolves to. A signal landing between a
  # successful flip and `committed=1` would otherwise remove the live release
  # and leave every new MCP launch pointed at nothing.
  if [ "$committed" -eq 0 ] && [ -n "${release:-}" ]; then
    if [ "$(readlink "$CURRENT" 2>/dev/null || echo '')" != "$release" ]; then
      rm -rf "$release"
    fi
  fi
  release_lock
  return 0
}
trap cleanup EXIT

mkdir -p "$RELEASES" "$staging"

# Export from git, never from the working tree: uncommitted edits and untracked
# files must not be able to reach the copy Claude depends on.
say "exporting $REF ($sha)"
git -C "$REPO" archive "$REF" | tar -x -C "$staging"

say "installing production dependencies"
( cd "$staging" && npm ci --omit=dev --silent >/dev/null 2>&1 ) || die "npm ci failed"

# The EventKit helper delete_event needs (#42). Only that one tool depends on
# it, and it is gated off by default, so a failed build warns rather than
# holding back a release of everything else.
if command -v swiftc >/dev/null 2>&1; then
  say "building the calendar delete helper"
  "$staging/helpers/calendar-delete/build.sh" >/dev/null 2>&1 \
    || printf 'deploy: warning: the calendar delete helper did not build; delete_event will refuse until it does\n' >&2
  # The remote server's Calendar and Reminders writes (#111), off by default too.
  say "building the remote EventKit helper"
  "$staging/helpers/eventkit-bridge/build.sh" >/dev/null 2>&1 \
    || printf 'deploy: warning: the remote EventKit helper did not build; remote Calendar and Reminders writes will refuse until it does\n' >&2
else
  printf 'deploy: warning: no swiftc, so the calendar delete and remote EventKit helpers were not built\n' >&2
fi

if [ "$SKIP_TESTS" -eq 0 ]; then
  say "running tests against the staged copy"
  test_log="$ROOT/.tests-$$.log"
  ( cd "$staging" && APPLEMAIL_HEALTH_DIR= APPLEMAIL_CONFIG= node --test test/*.test.ts >"$test_log" 2>&1 ) || {
    printf 'deploy: tests failed; not deploying %s\n' "$sha" >&2
    grep -E "^(not ok|✖|# fail)" "$test_log" | head -20 | sed 's/^/    /' >&2
    rm -f "$test_log"
    exit 1
  }
  say "$(sed -n 's/^.*pass \([0-9][0-9]*\)$/\1/p' "$test_log" | tail -1) tests passed"
  rm -f "$test_log"
fi

# A real MCP handshake against each staged server. Tests exercise the modules;
# this proves the things Claude actually spawns start and answer — and that the
# tool surface is the one this release claims. The mail, messages, reminders and notes servers must
# still carry no write verb at all; the calendar server must not grow one unless
# the deploy was told to enable it, which it is not.
say "smoke-testing the MCP handshakes"
smoke_log="$ROOT/.smoke-$$.log"
( cd "$staging" && APPLEMAIL_HEALTH_DIR= SERVER="$staging/$SERVER_REL" CALENDAR_SERVER="$staging/$CALENDAR_SERVER_REL" MESSAGES_SERVER="$staging/$MESSAGES_SERVER_REL" REMINDERS_SERVER="$staging/$REMINDERS_SERVER_REL" NOTES_SERVER="$staging/$NOTES_SERVER_REL" node --input-type=module -e '
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function toolsOf(script) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [script],
    // The gate is read at registration time, so an operator env that happens to
    // enable writes must not change what a release is verified to expose.
    env: { ...process.env, APPLECAL_ENABLE_WRITE: "", APPLECAL_ENABLE_DELETE: "", APPLEREM_ENABLE_WRITE: "", APPLEMAIL_ENABLE_WRITE: "", APPLEMAIL_ENABLE_COMPOSE: "", APPLEMAIL_CONFIG: "" },
  });
  const client = new Client({ name: "deploy-smoke", version: "0" });
  await client.connect(transport);
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  await client.close();
  return names;
}

const checks = [
  {
    label: "applemail",
    script: process.env.SERVER,
    expected: ["get_message","get_thread","list_accounts","list_mailboxes","search_mail"],
  },
  {
    label: "applecalendar",
    script: process.env.CALENDAR_SERVER,
    expected: ["get_event","list_calendars","search_events"],
  },
  {
    // Messages has no gated verb to enable, so this list is the whole surface.
    label: "applemessages",
    script: process.env.MESSAGES_SERVER,
    expected: ["get_conversation","list_chats","list_handles","search_messages"],
  },
  {
    // create_reminder is gated off here, the same way create_event is for calendar.
    label: "applereminders",
    script: process.env.REMINDERS_SERVER,
    expected: ["get_reminder","list_reminder_lists","search_reminders"],
  },
  {
    // Notes has no write path at all, gated or otherwise.
    label: "applenotes",
    script: process.env.NOTES_SERVER,
    expected: ["get_note","list_note_folders","search_notes"],
  },
];

for (const check of checks) {
  const names = await toolsOf(check.script);
  if (names.join(",") !== check.expected.join(",")) {
    throw new Error(`${check.label}: unexpected tools: ${names.join(", ")}`);
  }
  if (names.some((n) => /send|reply|flag|move|draft|compose|delete|create|update|trash/i.test(n))) {
    throw new Error(`${check.label}: a write verb appeared in a release that gates writes off`);
  }
}
' ) >"$smoke_log" 2>&1 || {
  printf 'deploy: MCP smoke test failed; not deploying %s\n' "$sha" >&2
  sed 's/^/    /' "$smoke_log" >&2
  rm -f "$smoke_log"
  exit 1
}
rm -f "$smoke_log"

mv "$staging" "$release"
staging=""

flip "$release"
committed=1
say "current -> $(basename "$release")"
restart_remote

# Keep a few releases so --rollback has somewhere to go.
all_releases="$(ls -1 "$RELEASES" | sort)"
total="$(printf '%s\n' "$all_releases" | grep -c . || true)"
if [ "$total" -gt "$KEEP" ]; then
  while read -r old; do
    [ -n "$old" ] || continue
    [ "$RELEASES/$old" = "$(readlink "$CURRENT")" ] && continue
    rm -rf "$RELEASES/$old"
    say "pruned $old"
  done <<<"$(awk -v n="$((total - KEEP))" 'NR <= n' <<<"$all_releases")"
fi

printf '\ndeployed %s\n' "$sha"
printf 'Running Claude sessions keep the old process until they restart:\n'
printf '  pkill -f %s\n' "$SERVER_REL"
printf '  pkill -f %s\n' "$CALENDAR_SERVER_REL"
printf '  pkill -f %s\n' "$MESSAGES_SERVER_REL"
printf '  pkill -f %s\n' "$REMINDERS_SERVER_REL"
printf '  pkill -f %s\n' "$NOTES_SERVER_REL"
