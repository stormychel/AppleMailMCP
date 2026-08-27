# AppleMailMCP

MCP servers giving Claude Code read — and eventually write — access to Apple Mail and Apple Calendar on macOS.

Built in stages. **Stages 1–3 are shipped**: read-only search over Mail's SQLite envelope index, body retrieval from `.emlx` on disk, and an MCP server over stdio. That solves the immediate problem (*"did Apple ever reply about X?"*) in milliseconds with no daemon, no Mail.app dependency, and no write risk. Stage 4 adds send/reply/organise via AppleScript, behind a flag that defaults off.

**Calendar ships alongside it** as a second server (`applecalendar`) over the same snapshot machinery: read events from the local store, and create one through Calendar.app behind a gate that defaults off. See [Calendar](#calendar).

The target is a full implementation. Stages 1–3 are the wedge, not the ceiling.

## Requirements

- **macOS** with Apple Mail configured
- **Node `^24.12.0 || >=25.1.0`** — `node:sqlite`'s `setAuthorizer` landed in 24.10 and `enableDefensive` in 24.12/25.1, and both are load-bearing for the read-only guarantee. Nothing is compiled; TypeScript runs directly on Node's native type stripping.
- **Full Disk Access** for whatever process spawns the server (see [Claude Code / MCP](#claude-code--mcp))

---

## Why not just use an existing one

Several Apple Mail MCP servers already exist ([macos-mail-mcp](https://github.com/marius-cetanas/macos-mail-mcp), [jayvee6/apple-mail-mcp](https://github.com/jayvee6/apple-mail-mcp), [LionSR/mcp-apple](https://github.com/LionSR/mcp-apple), [sweetrb/apple-mail-mcp](https://github.com/sweetrb/apple-mail-mcp), [falconbradley/claude-connector-apple-mail](https://github.com/falconbradley/claude-connector-apple-mail)). All of them drive Mail.app through AppleScript or JXA.

That's the slow path. Mail's `whose` filters degrade badly on large mailboxes, Mail.app has to be running, and every call eats a TCC Automation round-trip. For *search* — the dominant operation — reading the index directly is orders of magnitude faster and works headless.

None of them have been audited here. This is a category where you hand a server your entire mail archive, so we build it ourselves and keep write access behind an explicit gate.

---

## Verified groundwork

Everything below was confirmed on this machine (macOS 26.6 / Darwin 25.6.0) on 2026-08-13, not assumed from documentation. The counts are a snapshot of that day and drift as mail arrives; the structural facts are what matter.

### The store

| Fact | Value |
|---|---|
| Mail store root | `~/Library/Mail/V10` |
| Envelope index | `~/Library/Mail/V10/MailData/Envelope Index` (SQLite 3) |
| Accounts | 2 — one `imap://` (30 mailboxes), one `local://` (4: Outbox, SendLater, Recovered, Deleted) |
| Exchange | none — `ews_folders` is empty, so EWS paths are untested and out of scope for now |
| Indexed messages | 12,484 |
| `.emlx` files on disk | 27,473 (9,845 of them `.partial.emlx`) |
| Full Disk Access | already granted to the shell — index opens with no extra setup |

Open it read-only and immune to Mail.app's concurrent writes:

```
sqlite3 "file:$HOME/Library/Mail/V10/MailData/Envelope Index?immutable=1"
```

### Schema (the parts that matter)

- `messages` — `ROWID`, `subject` (FK), `sender` (FK), `mailbox` (FK), `date_sent`, `date_received` (unix epoch), `read`, `flagged`, `deleted`, `conversation_id`, `size`
- `subjects` — `ROWID`, `subject` (deduplicated; join, don't scan)
- `addresses` — `ROWID`, `address` (`COLLATE NOCASE`), `comment` (the display name)
- `recipients` — `message`, `address`, `type` (to/cc/bcc), `position`
- `mailboxes` — `ROWID`, `url` (e.g. `imap://<ACCOUNT-UUID>/INBOX`), `total_count`, `unread_count`
- `attachments` — `message`, `attachment_id`, `name`

Working query shape:

```sql
SELECT datetime(m.date_received,'unixepoch'), a.address, s.subject
FROM messages m
JOIN subjects  s ON s.ROWID = m.subject
LEFT JOIN addresses a ON a.ROWID = m.sender
WHERE a.address LIKE '%apple.com%' AND m.deleted = 0
ORDER BY m.date_received DESC LIMIT 40;
```

### Locating a message body on disk

The index stores no path. It's derived from `messages.ROWID`:

1. Take the ROWID as a string, **drop the last 3 digits**
2. **Reverse** the remaining digits — each becomes one directory level
3. Look under that account's mailbox directory

```
ROWID 121906  →  stem "121"  →  /1/2/1
  ~/Library/Mail/V10/<ACCOUNT-UUID>/<Mailbox>.mbox/<UUID>/Data/1/2/1/Messages/121906.emlx

ROWID 78279   →  stem "78"   →  /8/7
  …/Data/8/7/Messages/78279.emlx

ROWID 62      →  stem ""     →  (no levels)
  …/Data/Messages/62.emlx
```

ROWIDs below 1,000 leave an empty stem and land directly in `Data/Messages/` — the rule holds, it just yields zero directory levels. Don't special-case it; just let the loop produce nothing.

**Always try `<ROWID>.emlx`, then fall back to `<ROWID>.partial.emlx`.** A naive `.emlx`-only lookup misses ~⅓ of messages — measured 18/25 misses on a first pass, all of which were `.partial`. With the fallback: **60/60 random messages resolved, 40 full + 20 partial, zero missing.**

`.partial.emlx` means Mail downloaded headers and usually the text body but not attachments — fine for search and summarisation, insufficient for attachment work. Stage 2 must report which it got rather than silently returning a truncated body.

### `.emlx` format

A byte-count line, then RFC-822 message, then a plist trailer of Mail's own metadata. Standard MIME parsers handle the middle once the first line is stripped.

### Available runtimes

`node v26.0.0` · `npm 11.12.1` · `python3 3.12.2` · `uv 0.10.0` · `swift 6.3.3` · no `bun`

---

## Stages

### Stage 1 — local index search (read-only)

- [x] Locate the store; detect the `V*` version directory instead of hard-coding `V10`
- [x] Clone the live index to a temp snapshot; SQLite never opens `~/Library/Mail`
- [x] `search` — filter by sender, recipient, subject substring, date range, mailbox, read/flagged, `deleted = 0` by default
- [x] `list-mailboxes`, `list-accounts` (parse account UUIDs out of `mailboxes.url`)
- [x] Return structured rows: id, date, from, to, subject, mailbox, has-attachments, body-availability
- [x] Output JSON; convert epochs to ISO-8601
- [x] Bound every query with `LIMIT`, default ~50

### Stage 2 — body retrieval

- [x] Implement the ROWID → path derivation above, with the `.partial` fallback
- [x] Parse `.emlx`: strip the length prefix, MIME-parse, prefer `text/plain`, fall back to HTML→text
- [x] Return `bodyStatus: "full" | "partial" | "unavailable"` — never silently truncate a body that resolved (a *malformed* body still throws; see Known limitations)
- [x] Handle multipart, quoted-printable, base64, non-UTF-8 charsets
- [x] List attachment names/sizes without extracting by default
- [x] Thread reconstruction via `conversation_id`

### Stage 3 — MCP server

- [x] TypeScript on the official `@modelcontextprotocol/sdk`, stdio transport (Node 26 is present; Python is the fallback if the SQLite/MIME story gets easier there)
- [x] Tools: `search_mail`, `get_message`, `get_thread`, `list_mailboxes`, `list_accounts`
- [x] Every tool read-only; no write verbs exist in this stage
- [x] Token discipline — cap result counts, truncate bodies with an explicit continuation, never return a whole mailbox
- [x] Register with `claude mcp add`; document the Full Disk Access requirement
- [x] Graceful failure when the index is missing, locked, or a schema version we don't know

### Stage 4 — write operations (gated)

This is where blast radius appears. Nothing here ships until Stages 1–3 are solid.

- [ ] AppleScript/JXA bridge via `osascript` — this half cannot use the SQLite path
- [ ] `send_mail`, `reply`, `create_draft`, `flag`, `mark_read`, `move_to_mailbox`
- [ ] **Draft-first default**: compose creates a draft; actually sending is a separate, explicitly-confirmed call
- [ ] Config switch defaulting to read-only, so the write tools aren't even registered unless enabled
- [ ] Handle Mail.app not running, and the first-run TCC Automation prompt

### Stage 5 — hardening

- [x] Schema-version detection — errors on an unknown `properties.version`, refusing to guess column meanings
- [ ] Error on an unknown `V*` **directory** rather than silently taking the highest, and on a missing `properties` row (Apple has bumped this before and will again)
- [x] Test fixtures — a synthetic index + `.emlx` tree, so tests don't depend on real mail
- [ ] Benchmarks: index search vs. the AppleScript equivalent
- [ ] Optional Spotlight (`mdfind`) backend for full-text, which the index doesn't cover
- [ ] Packaging + install docs

---

## Calendar

A second MCP server, `applecalendar`, in the same repo and behind the same snapshot machinery. It is separate from `applemail` on purpose: the mail server's guarantee is that no write verb exists in it at all, and bolting a write-capable calendar tool onto it would quietly end that.

### Verified groundwork

Confirmed on macOS 26.6 / Darwin 25.6.0 on 2026-08-26. Counts are a snapshot of that day.

| Fact | Value |
|---|---|
| Store | `~/Library/Group Containers/group.com.apple.calendar/Calendar.sqlitedb` (17.4 MB) |
| Sidecars | `-wal` 3.4 MB, `-shm` 32 KB — CalendarAgent writes continuously |
| `~/Library/Calendars` | **empty** — the pre-Catalina path every older guide names. Not consulted |
| Accounts (`Store`) | 4 — `Default` (type 0), `Other` (5), `iCloud` (2), `Reminders` (6) |
| Calendars | 13 |
| `CalendarItem` rows | 4,231, all `entity_type = 2` (events; reminders are a different entity type) |
| `OccurrenceCache` rows | 4,108, covering 940 distinct events |

**Dates are Core Data reference-date seconds — epoch 2001-01-01, stored as REAL.** Add `978307200` for a unix epoch. Mail's columns are unix seconds, so nothing in `format.ts` can be pointed at these columns unconverted.

**All-day events are floating and inclusive — and the two tables anchor them to different midnights.** All 742 in `CalendarItem` carry `start_tz = '_float'` and a start divisible by 86400, i.e. **UTC** midnight. Every all-day row in `OccurrenceCache` instead sits at 79200 or 82800 seconds past a UTC midnight — **local** midnight in `OccurrenceCacheTimeZone`, two hours or one behind it. A birthday on 28 August is `1604-08-28 00:00:00` UTC in the item table and `2026-08-27 22:00:00` UTC in the cache; both mean the 28th, and reading the second as UTC reports the 27th. The zone a value is anchored to therefore travels with it. A single-day all-day event measures 86,399 seconds in both — it ends at 23:59:59 on its own day, not at midnight on the next. Dates are returned as plain `YYYY-MM-DD`, because rendering one as an instant is how an all-day event lands on the wrong day for anyone but UTC.

Join keys, each verified by row count rather than assumed: `Participant.owner_id` → `CalendarItem.ROWID`, `Participant.identity_id` → `Identity.rowid`, `CalendarItem.organizer_id` → `Participant.ROWID`, `CalendarItem.location_id` → `Location.ROWID`, `Recurrence.owner_id` and `Alarm.calendaritem_owner_id` → `CalendarItem.ROWID`. `Calendar.type` is NULL for every calendar, so the account row is what distinguishes iCloud from local from subscribed.

### Repeating events, and what the cache does not cover

Occurrences come from `OccurrenceCache`, whose start column is `occurrence_date` — `occurrence_start_date` is filled in only when the two differ, which on the store checked is 381 rows out of 4,108 (a multi-day event has one row per day, each naming that day and the event's true start). Calendar maintains the cache only between `OccurrenceCacheStart` and `OccurrenceCacheEnd` — about two years either side of today on the store checked. Outside that window the cache is empty.

Non-repeating events outside the window are still found, straight from `CalendarItem`. Repeating ones are **not** expanded there, and the result says so in `notes` rather than returning an empty list. Reporting a weekly meeting once, on the day it started in 2019, would be worse than admitting the range is not covered — this is the same rule as mail's "not found locally".

### Writing

`create_event` goes through Calendar.app via `osascript`, never through SQLite. CalendarAgent owns that database — it maintains the `*Changes` sync journal and the occurrence and alarm caches — so a direct INSERT is invisible at best and corrupting at worst.

- **Off by default.** With `APPLECAL_ENABLE_WRITE` unset the tool is not registered, so it is absent from `tools/list` rather than merely refusing.
- **No attendees.** Inviting people is not undoable from the recipients' side, so the parameter does not exist yet.
- **`dryRun`** resolves and validates the event, returns exactly what would be handed to osascript, and writes nothing.
- Values reach AppleScript as `on run argv` arguments, never interpolated into the source, so a quote or a newline in a title is data and cannot become script.
- **A title matching two calendars is refused**, not resolved to whichever sorts first — titles are not unique across accounts. Pass `calendarId` (the uuid from `list_calendars`) instead — one or the other, never both.
- First use prompts for Automation access to Calendar; a denial comes back as an instruction to grant it, not as `-1743`.

### CLI

```sh
node src/calendar-cli.ts list-calendars
node src/calendar-cli.ts search --from 2026-08-27 --to 2026-08-27   # one whole day
node src/calendar-cli.ts search --title standup --calendar Personal
node src/calendar-cli.ts get --id 4231
node src/calendar-cli.ts create --calendar Personal --title "Coffee" --start 2026-09-01T14:00 --dry-run
node src/calendar-cli.ts mcp        # stdio MCP server
```

`--db` points at a fixture. Without it the live store is copied to a temp snapshot first; SQLite never opens the group container.

### Tools

| Tool | Arguments |
|---|---|
| `list_calendars` | — |
| `search_events` | `title`, `notes`, `calendar`, `from`, `to`, `limit` (default 20, cap 50). A bare date means that whole day in local time; the same date for both is a single day |
| `get_event` | `id` — notes, location, organizer, attendees, recurrence, alarms. A hidden item is returned marked `hidden`, not denied |
| `create_event` | `calendar` or `calendarId`, `title`, `start`, `end`, `allDay`, `location`, `notes`, `url`, `alarmMinutesBefore`, `dryRun` — **only when `APPLECAL_ENABLE_WRITE=1`** |

`search_events` reports `occurrenceWindow` on every call, so the caller can always see the range repeats are expanded over.

---

## Design rules

**Read-only until proven.** Stages 1–3 physically cannot mutate mail. Write verbs arrive in Stage 4 behind a config flag that defaults off. Calendar's `create_event` follows the same rule with its own switch, `APPLECAL_ENABLE_WRITE`, until Stage 4's lands and absorbs it.

**SQLite never opens a live store.** Mail.app owns the envelope index and CalendarAgent owns `Calendar.sqlitedb` and writes to it continuously. The index is copied to a private temp snapshot first — `cp -c` for an APFS clone where the filesystem supports it, falling back to a plain copy — and SQLite only ever opens that copy. `immutable=1` is used for explicit `--index` fixtures, where no sidecar may be created next to a file we do not own; snapshots deliberately drop it so the cloned `-wal` is honoured.

**A snapshot must be consistent or refused.** The database and its `-wal` are cloned as two operations, so a checkpoint in between can pair an old main image with a WAL describing pages it has never seen — which replays into structurally valid B-trees and would return silently wrong rows. The clone is bracketed by a fingerprint (size, mtime, ctime, inode of index/`-wal`/`-shm`) and retried if anything moved. `PRAGMA quick_check` is deliberately *not* used: it costs 374ms on a 52MB store with a fresh session per tool call, and it passes on exactly the corruption that matters.

**Reads stay inside the Mail store.** Mailbox paths come from `mailboxes.url` and are decoded, so `..` and symlinks are both reachable. Every candidate directory and every `.emlx` is resolved with `realpath` and confirmed to live under the account directory by **device and inode** — not by comparing path strings, which is wrong on case-insensitive and case-sensitive volumes in opposite directions.

**The local store is not the whole mailbox.** It contains what's synced to this Mac. A zero-result search means "not found locally," and the tool must say so in those words — an over-confident "no such email" is exactly the failure that motivated this project.

**Privacy is the point of building it ourselves.** Mail contents stay local; nothing is sent anywhere except into the model context the user already asked for. No telemetry, no cloud, no third-party dependency that reads the store.

**Fail loudly on version drift.** When the schema changes, error out with the detected version. Never guess at column meanings.

---

## Open questions

- Is Spotlight's mail index a better full-text backend than parsing `.emlx` on demand?
- Should Stage 4 use MailKit for real-time new-mail events instead of polling?

---

## CLI

```sh
node src/cli.ts search --from apple.com --subject entitlement
node src/cli.ts search --mailbox "Deleted Messages" --after 20260801 --limit 5
node src/cli.ts get --id 121906
node src/cli.ts thread --id 121906
node src/cli.ts list-mailboxes
node src/cli.ts list-accounts
node src/cli.ts mcp          # stdio MCP server
```

`--index` points at a fixture. Without it the live store is copied to a temp snapshot first; SQLite never opens `~/Library/Mail`.

Dates accept **ISO-8601** (`2026-08-01`) or an **all-digit value**, with one carve-out: a value of *exactly eight* digits is read as `YYYYMMDD`, not as an epoch. Any other all-digit value is an epoch — in seconds, or in milliseconds if it exceeds `1e12`.

The carve-out exists because the epochs that collide with that shape all fall in 1970–73, whereas a compact date silently read as 1970 matches every message in the store. Pass a 9+ digit epoch or ISO-8601 if you genuinely need that window.

## Deploying

Point Claude at a deployed copy, not at this working tree. Running from source means a `git checkout`, a stash, or a half-finished edit silently changes what every Claude session on the machine executes — and the server is registered at user scope, so that is every project.

```sh
scripts/deploy.sh              # publish origin/main
scripts/deploy.sh --status     # what is live, and whether it is behind
scripts/deploy.sh --rollback   # back to the previous release
scripts/deploy.sh --list
scripts/deploy.sh <git-ref>    # publish a specific revision
```

A deploy exports the revision **from git**, so uncommitted and untracked files can never reach the copy Claude depends on. It then installs production dependencies, runs the suite, and completes a real MCP handshake against **both** staged servers — asserting mail's five tools and calendar's three read-only tools are present and that no write verb has appeared in either, with the write gate forced off for the check — before `current` is flipped. A release that fails any step is discarded and `current` does not move.

Releases live under `~/.local/share/applemail/releases/<timestamp>-<sha>` and are immutable; `current` is a symlink. Five are kept so `--rollback` has somewhere to go. Override with `APPLEMAIL_DEPLOY_ROOT` and `APPLEMAIL_KEEP_RELEASES`.

## Claude Code / MCP

```sh
claude mcp add applemail -s user -- node ~/.local/share/applemail/current/src/server.ts
claude mcp add applecalendar -s user -- node ~/.local/share/applemail/current/src/calendar-server.ts
```

To allow calendar writes, add `APPLECAL_ENABLE_WRITE=1` to that second registration's environment (`claude mcp add -e APPLECAL_ENABLE_WRITE=1 …`). Without it the server starts with three read-only tools.

`-s user` makes it available in every project. Verify with `claude mcp get applemail`, and `scripts/deploy.sh --status` will warn if Claude is pointed somewhere other than the deployed copy.

**Running sessions keep the process they already spawned.** A deploy affects the next one. To pick it up immediately, restart Claude Code or `pkill -f src/server.ts` — each server is a stdio child and respawns on next use. Stale processes otherwise accumulate, one per session, and long-lived ones can be running code from several deploys ago.

For development, point a project-scoped registration at the working tree instead — the repo ships a `.mcp.json` for exactly that, so running `claude` from inside this directory uses live source while the user-scoped registration stays on the deployed copy.

**Full Disk Access must be granted to the process that spawns the server, not to the server.** A child process inherits its parent's TCC grants, so it is your terminal for CLI use, or the Claude Code app, or the host app embedding it. Granting FDA to `node` itself does nothing. Without it every call fails with `EPERM` on the index rather than returning an empty mailbox.

### Tools

All read-only. No send, reply, flag, move or draft verb exists in this stage.

| Tool | Arguments |
|---|---|
| `search_mail` | `from`, `to`, `subject`, `mailbox`, `after`, `before`, `unread`, `flagged`, `includeDeleted`, `limit` (default 20, cap 50) |
| `get_message` | `id`, `offset`, `maxChars` — body is sliced, with `nextOffset` for continuation |
| `get_thread` | `id`, `limit` — reconstructed via `conversation_id` |
| `list_mailboxes` | — |
| `list_accounts` | — |

A zero-result search returns `"note": "…not found locally"`. That wording is deliberate and load-bearing: the local store holds only what is synced to this Mac, and an over-confident "no such email" is the failure that motivated the project.

Mailbox names are matched in decoded *and* percent-encoded form, and in both NFC and NFD, so `mailbox: "Deleted Messages"` finds `imap://…/Deleted%20Messages` and `"Envoyés"` matches whichever normalisation Mail stored.

## Safety guarantees

Writes are blocked by four layers. They are not equivalent, and the distinction matters:

1. **The live store is cloned**; SQLite is never pointed at `~/Library/Mail` or at the Calendar group container. This protects the user's data specifically — it does not stop SQLite writing to the private snapshot.
2. `mode=ro` in the connection URI
3. `readOnly: true` on the `DatabaseSync` handle
4. A SQLite authorizer allowing only `SELECT`, `READ`, `FUNCTION` and `RECURSIVE`, plus a wrapper that rejects any statement not starting with `SELECT`

Layers 2–4 are what make the connection itself read-only; layer 1 is what makes a mistake in 2–4 unable to reach real mail.

Every caller-supplied value reaches SQL as a bound parameter; `LIKE` patterns are escaped with an explicit `ESCAPE` clause. No tool accepts a filesystem path or SQL text.

Output is bounded — result counts capped, bodies sliced with an explicit continuation offset, thread rows metadata-only — so no call can dump a mailbox into the context window. Calendar reads are capped the same way.

Calendar's one write verb is outside these layers by construction: it never touches SQLite, it is unregistered unless `APPLECAL_ENABLE_WRITE=1`, it only ever adds an event (nothing existing is modified or deleted), and it cannot invite anyone.

## Known limitations

- **TOCTOU.** Containment is checked before the read, and a path could be swapped in between. Node exposes no portable `openat`/`O_NOFOLLOW`. Reachable only by someone who can already write to `~/Library/Mail`, at which point they have better options.
- **8-digit unix epochs** (26 Apr 1970 – 3 Mar 1973) are read as `YYYYMMDD`. Use a 9+ digit epoch or ISO-8601 for those.
- **`get_message` fails rather than degrading** when a body is malformed, instead of returning metadata with `bodyStatus: "unavailable"`.
- **Whole-message buffering.** Reporting attachment names and sizes parses the entire message, so a multi-MB attachment costs a proportional memory spike.
- **Exchange is untested.** `ews_folders` is empty on the development machine, so EWS paths are out of scope.
- **`--subject "-urgent"`** and negative epochs cannot be passed: the mail flag parser rejects any value beginning with `-`. The calendar CLI's parser does not have this bug.
- **Repeating calendar events outside the occurrence cache window are not expanded.** The window is reported on every search and the gap is called out in `notes`; expanding `Recurrence` + `ExceptionDate` ourselves is the open follow-up.
- **`create_event` cannot invite attendees**, set a recurrence, or modify or delete an existing event.
- **Times inside a daylight-saving transition are refused**, not guessed: a time the clocks skip does not exist, and one they repeat cannot be said unambiguously through AppleScript's wall-clock components. Sub-hour shifts (Lord Howe Island) are detected too.
- **`create_event` works to the minute.** A start carrying non-zero seconds is refused rather than quietly rounded.
- **Reminders share `Calendar.sqlitedb`** as a different entity type and are deliberately not surfaced.

## Development

```sh
npm test        # 109 tests, synthetic fixtures only — never touches ~/Library/Mail or Calendar
```

Tests build a synthetic envelope index, `.emlx` tree and `Calendar.sqlitedb`. The calendar write path is exercised against a stub standing in for `osascript`, which is what proves a quoted title reaches AppleScript as an argument rather than as source. Guards are verified in both directions: reverting a guard must fail the test covering it, and the containment tests carry a positive control so they cannot pass by rejecting everything.

## Status

**Stages 0–3 implemented and merged.** The live envelope index is never opened by SQLite. **Calendar read plus gated `create_event` implemented** (#40). 109 tests passing.

Stage 4 (mail write verbs) and the remaining Stage 5 hardening are open — see the roadmap above and the repo issues.
