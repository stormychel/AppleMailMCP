# AppleMailMCP

MCP servers giving Claude Code read — and eventually write — access to Apple Mail, Calendar, Messages, Reminders and Notes on macOS.

Despite the name, this is **one repo holding five servers** — Mail is only the first. Messages (iMessage/SMS) in particular lives here, not in a separate repo.

| Server | MCP name | Server entry | CLI entry | Writes |
|---|---|---|---|---|
| Mail | `applemail` | `src/server.ts` | `src/cli.ts` | `flag_message`, `mark_read`, `mark_junk`, `move_to_mailbox`, `move_to_trash`, behind `APPLEMAIL_ENABLE_WRITE=1`; `compose_draft` behind `APPLEMAIL_ENABLE_COMPOSE=1` |
| Calendar | `applecalendar` | `src/calendar-server.ts` | `src/calendar-cli.ts` | `create_event`, behind `APPLECAL_ENABLE_WRITE=1`; `delete_event`, behind `APPLECAL_ENABLE_DELETE=1` |
| Messages | `applemessages` | `src/messages-server.ts` | `src/messages-cli.ts` | none — no write path exists, not even gated |
| Reminders | `applereminders` | `src/reminders-server.ts` | `src/reminders-cli.ts` | `create_reminder`, behind `APPLEREM_ENABLE_WRITE=1` |
| Notes | `applenotes` | `src/notes-server.ts` | `src/notes-cli.ts` | none — read-only |

Built in stages. **Stages 1–3 are shipped**: read-only search over Mail's SQLite envelope index, body retrieval from `.emlx` on disk, and an MCP server over stdio. That solves the immediate problem (*"did Apple ever reply about X?"*) in milliseconds with no daemon, no Mail.app dependency, and no write risk. Stage 4 adds send/reply/organise via AppleScript, behind a flag that defaults off.

**Calendar ships alongside it** as a second server (`applecalendar`) over the same snapshot machinery: read events from the local store, and create one through Calendar.app behind a gate that defaults off. See [Calendar](#calendar).

**Messages ships as a third** (`applemessages`) over `chat.db`, read-only with no write path at all. Its own wedge is a decoder: 96% of messages keep their body in an `attributedBody` typedstream blob rather than in a text column, so searching SQL alone reports "not found" for almost the entire archive. See [Messages](#messages).

**Reminders ships as a fourth** (`applereminders`) over remindd's Core Data stores — one SQLite file per account, all read and merged on every call — plus a `create_reminder` through Reminders.app behind a gate that defaults off. See [Reminders](#reminders).

**Notes ships as a fifth** (`applenotes`) over `NoteStore.sqlite`, read-only. Like Messages its wedge is a decoder: note bodies are gzipped protobuf, so SQL alone reaches only titles and a short snippet. See [Notes](#notes).

**Remote mode** serves all five to an MCP client off this Mac, such as Grok, ChatGPT or Claude on the web, over Tailscale, behind a secret URL and a bearer token. Its settings and write toggles are separate from the local ones. See [Remote mode](#remote-mode).

The target is a full implementation. Stages 1–3 are the wedge, not the ceiling.

## Install

There is no npm package to install: the repo is private, nothing is compiled, and the servers run as TypeScript straight from a checkout. `scripts/deploy.sh` is the packaging step — it exports a committed revision from git into an immutable release, installs production dependencies, runs the suite, and only then points `~/.local/share/applemail/current` at it (see [Deploying](#deploying)).

1. **Check Node.** `node --version` must satisfy `^24.12.0 || >=25.1.0` (see [Requirements](#requirements)); Homebrew's `node` does.
2. **Clone and deploy.**
   ```sh
   git clone https://github.com/stormychel/AppleMailMCP.git && cd AppleMailMCP
   npm ci                  # only needed to run the CLI or tests from the checkout
   scripts/deploy.sh       # publishes origin/main to ~/.local/share/applemail/current
   ```
3. **Grant Full Disk Access** to whatever spawns the servers — System Settings → Privacy & Security → Full Disk Access. For Claude Code that is your terminal app (Terminal, iTerm) or the Claude Code app; for Claude Desktop it is `node` itself ([why](#claude-desktop)). Without it every call fails with `EPERM`, never with an empty result.
4. **Register with Claude.** `scripts/deploy.sh --register` prints the `claude mcp add` commands for the deployed path; run them (or copy them from [Claude Code / MCP](#claude-code--mcp)). For Claude Desktop, edit its config file as shown under [Claude Desktop](#claude-desktop).
5. **Verify.** `claude mcp list` shows each server connected, and `scripts/deploy.sh --status` warns if Claude points anywhere other than the deployed copy. From the checkout, `node src/cli.ts list-accounts` proves the Mail store is readable.
6. **Writes stay off unless you opt in, per server and per client.** `APPLEMAIL_ENABLE_WRITE=1` (flag, mark read, move), `APPLECAL_ENABLE_WRITE=1` (create event) and `APPLEREM_ENABLE_WRITE=1` (create reminder) go in that server's registration — `claude mcp add -e APPLEMAIL_ENABLE_WRITE=1 …`, or the `env` block in Desktop's config. Messages has no write path. The first write asks for an Automation grant (System Settings → Privacy & Security → Automation), and Mail writes refuse unless Mail.app is already running (`APPLEMAIL_LAUNCH=1` lets them launch it). Read [Untrusted content](#untrusted-content-what-read-only-does-not-protect) before enabling any of them in a session that reads mail from strangers.

To update, run `scripts/deploy.sh` again and restart Claude (running sessions keep the server process they already spawned); `scripts/deploy.sh --rollback` undoes a deploy.

## Requirements

- **macOS** with Apple Mail configured (Calendar, Messages, Reminders and Notes likewise, for those servers)
- **Node `^24.12.0 || >=25.1.0`** — `node:sqlite`'s `setAuthorizer` landed in 24.10 and `enableDefensive` in 24.12/25.1, and both are load-bearing for the read-only guarantee. Nothing is compiled; TypeScript runs directly on Node's native type stripping.
- **Full Disk Access** for whatever process spawns the server (see [Claude Code / MCP](#claude-code--mcp)). `chat.db` is TCC-protected even for the user who owns it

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
- [x] `search` — filter by sender, recipient, subject substring, date range, mailbox, read/flagged, `deleted = 0` by default. `deleted` is the IMAP `\Deleted` flag, which a message in the Trash does not carry, so a search without `includeDeleted` also leaves out mailboxes whose url ends in `Trash`, `Deleted Messages`, `Deleted Items` or `Bin` (#73). It does not when `mailbox` is given, or for a lookup by id or thread. A Trash under another name, a localised one for example, is not recognised
- [x] `list-mailboxes`, `list-accounts` (parse account UUIDs out of `mailboxes.url`)
- [x] Return structured rows: id, date, from, to, subject, mailbox, has-attachments, body-availability
- [x] Output JSON; convert epochs to ISO-8601
- [x] Bound every query with `LIMIT`, default ~50

### Stage 2 — body retrieval

- [x] Implement the ROWID → path derivation above, with the `.partial` fallback
- [x] Parse `.emlx`: strip the length prefix, MIME-parse, prefer `text/plain`, fall back to HTML→text
- [x] Return `bodyStatus: "full" | "partial" | "unavailable"` — never silently truncate a body that resolved. A body file that exists but cannot be parsed degrades to `unavailable` with its reason in `bodyError`, rather than failing the call. A permission error or file-descriptor exhaustion still fails it, since those are about the process, not the message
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

- [x] AppleScript bridge via `osascript` — this half cannot use the SQLite path. One runner (`src/osascript.ts`) now serves Mail, Calendar and Reminders: script on stdin, every value as argv, a 10-minute timeout (long enough to answer the first-run Automation prompt), and plain-language errors for a missing Automation grant or app. `src/mail-bridge.ts` maps an index ROWID to the same message in Mail.app — verified on this Mac that Mail's AppleScript message `id` is the ROWID, the `imap://` account part is the AppleScript `account id`, and the decoded path addresses the mailbox, nested ones included; `local://` is an On My Mac mailbox. `applemail bridge-check --id <n>` asks Mail for that message, read-only. No write tool exists yet
- [ ] `send_mail`, `reply`, `create_draft`, `flag`, `mark_read`, `move_to_mailbox` — **`flag_message`, `mark_read` and `move_to_mailbox` shipped** (#23, #21): before changing anything it confirms Mail's copy has the Message-ID the index recorded, so an id that went stale across an index rebuild fails instead of flagging a different message. `move_to_trash` (#73) takes up to 50 ids and moves each to its own account's Trash, reporting per id. It never deletes anything: it is a `move_to_mailbox` to the mailbox Mail.app lists inside its top-level Trash for that account, and an account Mail lists none for is refused. Mail's own `delete` is not used, because with an account's "move deleted messages to the Trash" setting off it flags the message deleted in place for the server to expunge. `flag_message` takes an optional `color` (#64): red, orange, yellow, green, blue, purple or gray, written as Mail's `flag index` (0–6, -1 for none), and the result names the colour it replaced. `mark_junk` (#64) sets Mail's `junk mail status`, which is what trains the junk filter; Mail's dictionary does not say that moves the message, and if Mail does move it the result reports the status as unknown rather than guessing. The index has a `flag_color` column, but it did not match Mail's `flag index` on the one message checked (1 against yellow's 2), so colours are not read back into search results. A silent `create_draft` is still blocked on #58: Mail's AppleScript leaves an invisible outgoing message behind that stops Mail from quitting. `compose_draft` (#22) takes the other route, below. There is no `send_mail` or `reply`, and none is planned
- [x] **Draft-first default**: compose creates a draft; actually sending is a separate, explicitly-confirmed call — **as `compose_draft`, with the send half left to the user** (#22). It opens a compose window in Mail.app, filled in with bare-address recipients, a one-line subject and a plain-text body, and returns. **Nothing is sent and nothing is saved.** The user reads the window and presses Send, edits it, or closes it. There is deliberately no send tool: the "explicit confirmation" is the user pressing Send in Mail, not a `confirm: true` a model can pass, because the model may be acting on an email it just read (#39). The window is created visible from the start, which is what avoids #58: an invisible outgoing message cannot be disposed of, while a visible one is an ordinary window the user owns. A `from` address must belong to one of Mail's accounts, checked before any window opens. Every call opens a new window. It has its own switch, `APPLEMAIL_ENABLE_COMPOSE=1`, separate from `APPLEMAIL_ENABLE_WRITE`: the write switch covers changes to mail already here, and turning it on must not also put a model one click from sending
- [x] Config switch defaulting to read-only, so the write tools aren't even registered unless enabled — `APPLEMAIL_ENABLE_WRITE=1`, separate from Calendar's and Reminders' switches, and forced off in the deploy smoke check. `APPLEMAIL_ENABLE_COMPOSE=1` likewise, and forced off there too
- [x] Handle Mail.app not running, and the first-run TCC Automation prompt — **refuse by default** (#24). Every Mail script checks the process list first (`pgrep -U <this user>`, ~40ms, no Automation grant, cannot launch anything), and every `tell` in every Mail script is preceded by its own re-check in the same osascript run, so Mail quitting in between cannot end in it being relaunched. With `APPLEMAIL_LAUNCH=1` those re-checks stand aside and fails with "Mail.app is not running" rather than letting `tell application "Mail"` start it and a sync. `APPLEMAIL_LAUNCH=1` opts into launching. The first-run Automation prompt blocks `osascript` until it is answered, which the runner's 10-minute timeout allows for; a denial comes back as -1743 with where to grant it

### Stage 5 — hardening

- [x] Schema-version detection — errors on an unknown `properties.version`, refusing to guess column meanings
- [x] Error on an unknown `V*` **directory** rather than silently taking the highest, and on a missing `properties` table or version row (Apple has bumped this before and will again). Only `V10` is known; the live-store guard still covers an unknown one
- [x] Test fixtures — a synthetic index + `.emlx` tree, so tests don't depend on real mail
- [x] Benchmarks: index search vs. the AppleScript equivalent — `scripts/bench.ts` (#27), below
- [x] Full-text body search (#28, #30) — `body` on `search_mail` and `--body` on the CLI, an on-demand scan of `.emlx` bodies rather than the Spotlight backend #28 first asked for. Spotlight is not reachable: on macOS 26.6, `mdfind 'kMDItemContentType == "com.apple.mail.emlx"'` returns nothing (also with `-onlyin ~/Library/Mail`) and `mdls` on an `.emlx` shows no subject, although the index's `searchable_messages` table says Mail has indexed 13,178 of 13,325 messages — Mail writes to its own private CoreSpotlight index, which `mdfind` cannot query. A whole-store scan is no default either: 30,023 `.emlx` files, 3.6 GB, and `grep -l` over all of them took 140 s. So the index filters pick the candidates, newest first, and only those bodies are read — see "A body search is a scan, and says so" below
- [x] Packaging + install docs — `scripts/deploy.sh` is the package step (no npm publish: the repo is private and nothing is compiled), and [Install](#install) walks through Full Disk Access, registration and the write switches (#29)

#### Benchmark: index vs AppleScript `whose`

`node scripts/bench.ts --mailbox <url> --from <s> --subject <s> [--after <date>] [--runs n]` runs one query both ways: through a fresh snapshot of the envelope index, exactly as every tool call does, and through Mail.app as `messages of <mailbox> whose sender contains … and subject contains … and deleted status is false and date received ≥ …`. Both sides count the one mailbox and exclude deleted messages, and the match counts are printed side by side so a non-comparable query shows itself. Both are read-only, and the script refuses to run unless Mail is already open — the AppleScript carries the same not-running guard as every Mail script, so it cannot relaunch Mail either. Measured on this Mac (macOS 26.6) on 2026-10-15, three runs each:

| Mailbox (size) | Query | Matches (index / Mail) | Index: snapshot + query | AppleScript `whose` |
|---|---|---|---|---|
| Work (2,213) | sender `apple.com`, subject `App`, since 2025-01-01 | 84 / 84 | 34–47 ms | first session: 18.1 s, 19.6 s, 74.1 s; later sessions: 2.7–4.8 s |
| Sent Messages (5,699) | sender `michel`, subject `invoice` | 6 / 6 | 40–44 ms | 0.37 s and 1.6 s medians in two sessions |

The index stayed within 34–47 ms in every run here, about half of it cloning and opening the snapshot. The AppleScript side ranged from a third of a second to over a minute for comparable work; the slowest runs were the first ones of the day, though the script does not control or verify Mail's cache state. Matching differs at the edges — SQLite `LIKE` folds case for ASCII only, and the index matches a sender's address and name separately where Mail matches its combined sender string — so keep benchmark queries ASCII.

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
| `CalendarItem` rows | 4,231, all `entity_type = 2` (events only — the `Reminders` store row is a pointer, and the reminders themselves live elsewhere; see [Reminders](#reminders)) |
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

### Deleting

`delete_event` (#42) is the first verb in this repo that removes something, and it has **no undo**: Calendar keeps no trash for events, and the deletion syncs to iCloud and every device on the account. Calendar.app's scripting dictionary has no `delete` command at all (eight commands on macOS 26.6: `create calendar`, `GetURL`, `make`, `reload calendars`, `save`, `show`, `switch view`, `view calendar`), so it goes through EventKit, in a small Swift helper under `helpers/calendar-delete/`.

- **Its own switch**, `APPLECAL_ENABLE_DELETE=1`. `APPLECAL_ENABLE_WRITE` does not enable it, and it does not enable `create_event`.
- **Named by uid only**: the `uid` that `get_event` and `search_events` return, which is EventKit's `calendarItemIdentifier`. Never a title or a date range. A uid two rows share is refused.
- **A repeating event needs `span`, with no default**: `occurrence` (one, plus `occurrence`, its start as `search_events` prints it), `future` (that one and every later one), or `series`. A span on a one-off event is refused. A single changed occurrence is deleted through its series' uid, not its own.
- **A meeting with attendees that you organise is refused**, as is one whose organiser is unknown: deleting it sends everyone a cancellation.
- **Checked twice.** The read path refuses first, so a dry run refuses what a real run would. The helper then looks the event up in EventKit and deletes nothing unless its title and start still match what the index said.
- **`dryRun`** returns exactly what would be handed to the helper and does not contact EventKit.
- **Setup.** `helpers/calendar-delete/build.sh` builds the helper with its `Info.plist` (carrying `NSCalendarsFullAccessUsageDescription`) embedded, and ad-hoc signs it; `scripts/deploy.sh` does this for each release when `swiftc` is present. The first real delete asks for **Full Access** to Calendars. The prompt is attributed to the app that spawned the server (Terminal, Claude Code, Claude Desktop), and the grant is kept under System Settings → Privacy & Security → Calendars. `APPLECAL_DELETE_HELPER` points at a helper built elsewhere.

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
| `delete_event` | `uid`, `span` (`occurrence` / `future` / `series`, required for a repeating event), `occurrence`, `dryRun` — **only when `APPLECAL_ENABLE_DELETE=1`**. No undo |

`search_events` reports `occurrenceWindow` on every call, so the caller can always see the range repeats are expanded over.

---

## Messages

A third MCP server, `applemessages`, over `~/Library/Messages/chat.db` and behind the same snapshot machinery. **Read-only, with no write path at all** — not a gated one. Sending a text is materially less undoable than adding a calendar event: there is no dry run that means anything, no recall, and the recipient is a person rather than your own database. That gate can be added later; it is deliberately not here yet, and `tools/list` carries no verb that could be mistaken for one.

### Verified groundwork

Confirmed on macOS 26.6 / Darwin 25.6.0 on 2026-09-09. Counts are a snapshot of that day.

| Fact | Value |
|---|---|
| Store | `~/Library/Messages/chat.db` (93 MB) |
| Sidecars | `-wal` 4.1 MB, `-shm` 32 KB — imagent writes continuously |
| Messages | 42,385 |
| Chats | 567 — 163 group (`style = 43`), 404 one-to-one (`style = 45`) |
| Handles | 495 |
| Attachments | 6,865 |
| Services | iMessage (193 chats), SMS (350), RCS (24) |
| `deleted_messages` | empty |

**The message body is usually not in `message.text`.** Only **1,514 of 42,385** rows carry usable text; the other **40,456** keep theirs in `attributedBody`, an NSArchiver **typedstream** blob. A server that searches `text` alone answers "not found" for **96%** of the archive — the confident-empty-answer failure this project exists to avoid — so decoding that blob is load-bearing rather than a refinement.

**SQL cannot substitute for decoding it.** `attributedBody LIKE '%macbook%'` matches **1** of the **82** rows that actually contain the word, because the framing bytes sit between the declared length and the characters. Decoding all 42,392 rows takes **43ms**, so the correct path is also the fast one; matching happens in JS after decoding.

The decoder is validated against ground truth rather than by inspection: the 1,514 rows carrying *both* `text` and `attributedBody` give a known-answer set, and it reproduces **1,514 of 1,514 exactly**. Across the 40,456 text-less rows it decodes **100%**, recovering 37,239 real bodies (the remaining 3,217 are attachment-only), and leaks an attribute name (`__kIMFileTransferGUIDAttributeName` and friends) in **zero** cases. Only the message string is extracted — full attribute runs would mean a complete object graph, and those attribute names are exactly what must not reach a search result.

**Dates are nanoseconds since 2001-01-01, and exceed 2^53.** `node:sqlite` refuses to narrow such an integer to a JavaScript number and throws rather than lose precision, so the scale is divided down **in SQL** before the value is ever bound. macOS 10.12 and earlier wrote *seconds* on the same epoch, and a migrated store carries both, so the scale is decided per value: a seconds value large enough to pass as nanoseconds would be the year 25146, and the converse would be 1970.

**A range bound is stated on both scales, not just the modern one.** Comparing a nanosecond bound against a seconds-scale row is wrong in *both* directions — `after: 2005` drops a 2012 message that does match, and `before: 2005` admits one that does not. Each disjunct keeps a bare `m.date <op> ?` term so `message_idx_date` stays usable for it, with an `ABS()` test deciding which branch owns a row. A row with no date (0) is excluded from every range rather than comparing as the year 2001.

**Reactions are messages.** `associated_message_type` 2000–2005 add a classic tapback, 3000–3005 remove the same one in the same order, 2006/3006 are the emoji tapbacks macOS 14 added, and 1000 is a sticker stuck onto a message — 14,412 rows in total, every one of which would otherwise show up in a search as "Laughed at …". They are excluded by default. `associated_message_guid` is prefixed with the part the reaction landed on (`p:0/<guid>`, `bp:<guid>`); the prefix is stripped so the value joins against `message.guid`. Types **2007** and **4000** also occur and are not tapbacks this code understands, so they return no reaction rather than being reported as a neighbouring one.

**`item_type` marks rows that are chat events, not messages** — 327 of them, also excluded by default. Only what this store establishes is named: `item_type = 2` was confirmed by reading `group_title`, which holds the new name, and `item_type = 1` splits cleanly on `group_action_type` 0/1 across 142 rows ("participant added" was verified in context — the row is immediately followed by "Welkom Jaden"). Types 4 and 6 appear with `text`, `group_title` and `group_action_type` all empty, so there is nothing here to say what they mean; they are labelled `chat event (item_type N)` rather than guessed at.

**Attachment paths are stored with a literal `~`**, which no consumer can open, and are resolved against the store's own `Attachments` directory — not by stripping `/Library/Messages` off the root, which silently no-ops for an explicit `--db` and invents a `Library/Messages` path under it. The file itself is never read; only its name, type and size are reported, so a symlinked-out `Attachments` tree is not something the read-only guard has to cover.

### A text search is a scan, and says so

Because matching happens after decoding, a text query cannot be resolved by an index. The scan is ordered newest-first and stops as soon as the limit is met, so a search for a recent message is cheap: `--text macbook --limit 3` examines 1,885 rows and returns in 238ms including the APFS clone. An unmatched query walks the candidate set — 27,786 rows in 606ms. The ceiling is 60,000 rows.

Every call reports `scanned`, `scanTruncated` and **`exhausted`**. Only the last of those answers the question a caller actually has. Filling the limit is also stopping early, so `scanTruncated: false` alone does not mean the archive ran out; `exhausted` is true only when every candidate row was examined, which is what makes a short or empty result trustworthy.

Bodies are matched in full and *then* trimmed to a 280-character snippet. Trimming first would make anything past that offset unfindable, which is the same failure as not decoding the blob at all; `get_conversation` returns full text.

### CLI

```sh
node src/messages-cli.ts list-chats
node src/messages-cli.ts list-handles --query 32486
node src/messages-cli.ts search --text macbook --limit 5
node src/messages-cli.ts search --chat "Team Chat" --after 20260901 --from-me
node src/messages-cli.ts conversation --chat-id 393 --limit 40
node src/messages-cli.ts mcp        # stdio MCP server
```

`--db` points at a fixture. Without it the live store is copied to a temp snapshot first; SQLite never opens `~/Library/Messages`.

### Tools

All read-only. No send, reply, tapback or delete verb exists — see above.

| Tool | Arguments |
|---|---|
| `search_messages` | `text`, `from`, `chat`, `chatId`, `after`, `before`, `isFromMe`, `service`, `withAttachments`, `includeReactions`, `includeSystemEvents`, `limit` (default 20, cap 50) |
| `get_conversation` | `chatId`, `before` + `beforeId` (the returned `nextCursor`, passed straight back), `maxChars`, `includeReactions`, `includeSystemEvents`, `limit` — full bodies, oldest first |
| `list_chats` | `query` (name, identifier or participant handle), `limit` |
| `list_handles` | `query`, `limit` — handles are canonicalised to E.164, so search the trailing digits |

A row whose body came out of the blob is marked `decoded: true`, so a caller can tell what the `text` column alone would have returned.

**Paging is an opaque keyset cursor, and deliberately not a timestamp.** `get_conversation` returns `nextCursor`, which is passed straight back as `cursor` and is null once the chat's first message is in the page.

No timestamp a caller can write is precise enough to be that cursor. `message.date` has nanosecond resolution; ISO-8601 carries milliseconds and `new Date()` truncates, so a cursor serialised through a timestamp lands up to a millisecond *before* the row it names and silently skips everything in between. That window is not hypothetical: **41,558 of 42,392** messages on the development store carry a sub-millisecond remainder, and **423** distinct milliseconds hold more than one message.

Neither is the seconds-scaled value the rows display. That double is lossy above 2^53 — about **128ns** at present timestamps — while `ORDER BY` sorts the raw 64-bit column, so two rows the sort separates can scale to a single value and the `ROWID` tiebreak then drops one. The closest pair on the development store is **896ns** apart, which clears that by a factor of seven rather than by design. **The cursor is therefore keyed on the raw column**, carried as text and rebound as a BigInt, so the paging predicate and the sort are the same key by construction.

Ordering carries a `ROWID` tiebreak too, or rows sharing a timestamp come back in ascending id order — the opposite of the direction the cursor pages in. It is *not* written with a leading `IS NULL` term: SQLite already sorts NULL dates last under `DESC`, and making the first sort key an expression costs the ordered scan of `message_idx_date` and adds a temp B-tree over the whole candidate set, which is exactly what the early exit depends on not happening.

Dateless rows (`date IS NULL`) sort last and are still reachable: the token can name one, so paging does not stop at the first of them. `before` remains available as a coarse, inclusive filter, distinct from the cursor.

## Reminders

A fourth MCP server, `applereminders`, behind the same snapshot machinery. Reads come from SQLite snapshots. The one write, `create_reminder`, never touches SQLite: remindd owns these stores and syncs them through CloudKit, so it goes through Reminders.app via `osascript`, and it is only registered when `APPLEREM_ENABLE_WRITE=1` (#49).

### Verified groundwork

Confirmed on macOS 26.6 / Darwin 25.6.0 on 2026-09-19. Counts are a snapshot of that day.

| Fact | Value |
|---|---|
| Stores | `~/Library/Group Containers/group.com.apple.reminders/Container_v1/Stores/Data-*.sqlite` |
| Files | one `Data-<UUID>.sqlite` per account (iCloud: 471 reminders, 11 lists; `Local` and `LocalInternal`: empty), plus `Data-local.sqlite` |
| `Data-local.sqlite` | an older layout with no `ZREMCDBASELIST`; skipped and reported in `skippedStores` |
| Soft deletes | 9 reminders and 3 lists with `ZMARKEDFORDELETION = 1`, still in the file |

**Reminders do not live in `Calendar.sqlitedb`.** Its `Reminders` store row (`integration:reminders`) is a pointer only.

**Entity numbers are looked up, not assumed.** Lists and accounts share tables with other Core Data entities, told apart by `Z_ENT`, and Core Data numbers entities per model. `Z_PRIMARYKEY` is read by name on every open.

**All-day due dates are floating.** They are stored at UTC midnight with no zone and returned as `YYYY-MM-DD`; timed ones are instants and come back in ISO-8601 with their `timeZone`. A bare-date bound means the local day, as in Calendar, and all-day rows are compared by date rather than as instants. West of Greenwich an instant comparison moves every all-day reminder onto the previous day.

**Ids are the `ZIDENTIFIER` UUID**, unique across stores, so a caller never needs to know which file a reminder is in.

### CLI

```sh
node src/reminders-cli.ts lists
node src/reminders-cli.ts search --text milk
node src/reminders-cli.ts search --list Shopping --status completed --limit 10
node src/reminders-cli.ts search --due-from 2026-09-20 --due-to 2026-09-30
node src/reminders-cli.ts get --id 7D693577-7681-433F-A7DD-11750F3E1A9A
node src/reminders-cli.ts create --list Shopping --title Milk --dry-run
APPLEREM_ENABLE_WRITE=1 node src/reminders-cli.ts create --list Shopping --title Milk --due 2026-09-21 --priority high
node src/reminders-cli.ts mcp       # stdio MCP server
```

`--db` (repeatable) points at fixtures. Without it every store is copied to a temp snapshot first; SQLite never opens the Reminders group container.

### Tools

| Tool | Arguments |
|---|---|
| `search_reminders` | `text` (title or notes), `list` (name or id), `status` (`open` default, `completed`, `all`), `dueFrom`, `dueTo`, `flagged`, `limit` (default 20, cap 50) |
| `get_reminder` | `id` — full notes and subtasks |
| `list_reminder_lists` | — lists across every account, with open and completed counts |
| `create_reminder` | `list` or `listId`, `title`, `notes`, `due`, `priority`, `flagged`, `dryRun` — **only registered when `APPLEREM_ENABLE_WRITE=1`** |

Open reminders come back soonest due first, undated last; completed ones most recently completed first.

**Creating a reminder.** The list is resolved against the read path first, so a name two lists share is refused with both ids, and the script is always handed an id, never a name. A soft-deleted list of the same name does not count. `due` takes `YYYY-MM-DD` for an all-day reminder or a local date-time for a timed one, with the same checks as `create_event`: impossible dates and times the clocks skip or repeat are refused. Values reach AppleScript as `on run argv` arguments, never interpolated into the script. Reminders.app answers with the new reminder's UUID, the same id the read path uses, so the reminder is read back from a fresh snapshot and returned as stored. If remindd has not written it within three seconds, the response says so rather than claiming success it cannot see. Lists in the local-only accounts are not exposed to AppleScript, so only iCloud lists can be written to. Nothing existing is changed: there is no complete, edit or delete.

## Notes

A fifth MCP server, `applenotes`, over Notes' local Core Data store and behind the same snapshot machinery. **Read-only.** notesd owns the store and syncs it through CloudKit, so nothing is ever written to it; a gated write through Notes.app's AppleScript `make new note` is a possible follow-up, not part of this.

### Verified groundwork

Confirmed on macOS 26.6 / Darwin 25.6.0 on 2026-10-15, against an APFS clone of the store. Counts are a snapshot of that day.

| Fact | Value |
|---|---|
| Store | `~/Library/Group Containers/group.com.apple.notes/NoteStore.sqlite` (+ `-wal`/`-shm`) — **one file for every account** |
| Notes | 353 `ICNote` rows: 318 with a body, 35 placeholders (below) |
| Folders / accounts | 8 / 1 — no smart folders, so that path is untested on real data |
| Locked | 1 note with `ZISPASSWORDPROTECTED = 1` |
| Attachments | 210 `ICAttachment`, 1 `ICInlineAttachment`, 173 `ICMedia` |

Everything but the bodies lives in one single-table-inheritance table, `ZICCLOUDSYNCINGOBJECT`, keyed by `Z_ENT`. **Entity numbers are looked up by name** in `Z_PRIMARYKEY` on every open (`ICNote` is 12 here, `ICFolder` 15, `ICAccount` 14), never hard-coded.

**The numbered columns are probed, not assumed.** Where two entities declare the same property Core Data numbers the columns, and the number depends on the model version. On this store a note's title is `ZTITLE1`, a folder's is `ZTITLE2` (folders have no `ZNAME`) and an attachment's is `ZTITLE`; of seven date candidates notes populate only `ZCREATIONDATE3` and `ZMODIFICATIONDATE1`; a note's account is `ZACCOUNT7` and a folder's `ZACCOUNT8`. On open, each family (`ZTITLE`, `ZTITLE1` … `ZTITLE12`) is probed for the member the entity actually populates, and a family with no member at all is a named schema error. Missing tables, plain columns and entities are named the same way.

**Note bodies are gzipped protobuf.** All 317 unlocked bodies start with the gzip magic and parse to the same layout: `NoteStoreProto` → field 2 `Document` → field 3 `Note`, holding the text in field 2 and repeated attribute runs in field 5. A run is a length (field 1), a paragraph style (field 2: style type, indent, and a checklist message whose field 2 is done/not done) and an optional attachment reference (field 12: identifier and UTI). This was verified rather than taken from the public reverse-engineering: the run lengths sum to the text's length **in UTF-16 code units** in all 317 notes, and each of the 191 U+FFFC characters sits in a length-1 run carrying an attachment reference, with no exception either way. The decoder is a small hand-rolled protobuf reader over `node:zlib`; there is no new dependency.

The body comes back as plain text with structure kept where it is cheap: checklist items as `- [ ]` / `- [x]`, dashed and dotted items as `- ` and `• `, numbered items counted per indent level, indentation as two spaces a level. Each attachment becomes `[attachment: <name> (<type>)]`, the name taken from the user title, the generated title or the media file name. Tables (`com.apple.notes.table`) and drawings are attachments with their own payloads and appear as markers only. On this store all 317 bodies decode; the locked one is never handed to the decoder.

**The 35 untitled notes are placeholders with nothing in them.** The open question from #65: 35 notes carry no `ZTITLE1` and no `ZCREATIONDATE3`. They also have no folder, no snippet and no modification date, and their `ZICNOTEDATA` row exists but its `ZDATA` is **NULL** — there is no body to decode. What they do have is `ZNEEDSINITIALFETCHFROMCLOUD = 1` (0 on every other note), no `ZSERVERRECORDDATA` (present on all 318 others), and a CloudKit *user-specific* record (`ZUSERSPECIFICSERVERRECORDDATA`, 33 of 35) with last-viewed timestamps. They are stubs Notes creates when the per-user record for a note (its read state) syncs but the note's own record never arrives — most plausibly notes deleted or unshared elsewhere. `ZNEEDSTOBEFETCHEDFROMCLOUD`, the flag checked in the issue, is a different one. So a title-only search was not missing 10% of the archive's content: there is no content. They are left out of search results and **counted** in every search and folder listing as `unfetchedNotes`, and `get_note` on one returns `bodyStatus: "unfetched"`.

**Exclusions.** Notes with `ZMARKEDFORDELETION = 1`, and notes in a folder marked for deletion, are never returned. Notes in Recently Deleted (`ZFOLDERTYPE = 1`) are still notes and are returned when `includeDeleted` is set or a folder is named. A locked note is never dropped: it comes back as metadata with `locked: true`, and a text search matches it on its title only and says how many it did that for (`lockedTitleOnly`).

**Ids are `ZIDENTIFIER`**, a UUID string, matched case-insensitively.

### A text search is a scan, and says so

As with Messages, a match is decided after decoding, so a text query cannot use an index. It is ordered most recently modified first and stops at the limit. An unmatched query decodes all 318 notes on this store in 16ms; the whole call, APFS clone included, is about 190ms. The ceiling is 20,000 notes. Every call reports `scanned`, `scanTruncated` and `exhausted`, plus `undecodable` for bodies that did not parse and were matched on their title only. Bodies are matched in full, attachment names included, and only then cut to a snippet around the match.

### CLI

```sh
node src/notes-cli.ts folders
node src/notes-cli.ts search --text invoice
node src/notes-cli.ts search --folder Work --modified-from 2026-09-01
node src/notes-cli.ts get --id <note-uuid>
node src/notes-cli.ts get --id <note-uuid> --offset 8000
node src/notes-cli.ts mcp       # stdio MCP server
```

`--db` points at a fixture. Without it the store is copied to a temp snapshot first; SQLite never opens the Notes group container.

### Tools

All read-only.

| Tool | Arguments |
|---|---|
| `search_notes` | `text` (title or decoded body), `folder` (name or id), `modifiedFrom`, `modifiedTo`, `includeDeleted`, `limit` (default 20, cap 50) |
| `get_note` | `id`, `offset`, `maxChars` — decoded body sliced with `nextOffset`, plus folder, account, dates and attachment names and types. `bodyStatus` is `decoded`, `locked`, `unfetched` or `undecodable` |
| `list_note_folders` | — folders across every account, with account, parent folder, type and note count |

---

## Design rules

**Read-only until proven.** That is half of a safety story — it bounds this server, not the session it runs in ([Untrusted content](#untrusted-content-what-read-only-does-not-protect)). Stages 1–3 physically cannot mutate mail. Mail's write verbs are only registered when `APPLEMAIL_ENABLE_WRITE=1`. Calendar's `create_event` follows the same rule with its own switch, `APPLECAL_ENABLE_WRITE`; each server keeps its own, so enabling one kind of write never enables another. Messages has no write path and therefore no switch — sending is the least reversible act in this repo, and an unimplemented verb cannot be misconfigured. Reminders' `create_reminder` has its own switch, `APPLEREM_ENABLE_WRITE`, on the same terms as Calendar's.

**SQLite never opens a live store.** Mail.app owns the envelope index, CalendarAgent owns `Calendar.sqlitedb`, imagent owns `chat.db`, remindd owns the Reminders stores, notesd owns `NoteStore.sqlite`, and all five are written continuously. The index is copied to a private temp snapshot first — `cp -c` for an APFS clone where the filesystem supports it, falling back to a plain copy — and SQLite only ever opens that copy. `immutable=1` is used for explicit `--index` fixtures, where no sidecar may be created next to a file we do not own; snapshots deliberately drop it so the cloned `-wal` is honoured.

**A snapshot must be consistent or refused.** The database and its `-wal` are cloned as two operations, so a checkpoint in between can pair an old main image with a WAL describing pages it has never seen — which replays into structurally valid B-trees and would return silently wrong rows. The clone is bracketed by a fingerprint (size, mtime, ctime, inode of index/`-wal`/`-shm`) and retried if anything moved. `PRAGMA quick_check` is deliberately *not* used: it costs 374ms on a 52MB store with a fresh session per tool call, and it passes on exactly the corruption that matters.

**Reads stay inside the Mail store.** Mailbox paths come from `mailboxes.url` and are decoded, so `..` and symlinks are both reachable. Every candidate directory and every `.emlx` is resolved with `realpath` and confirmed to live under the account directory by **device and inode** — not by comparing path strings, which is wrong on case-insensitive and case-sensitive volumes in opposite directions.

**The local store is not the whole mailbox.** It contains what's synced to this Mac. A zero-result search means "not found locally," and the tool must say so in those words — an over-confident "no such email" is exactly the failure that motivated this project.

**Privacy is the point of building it ourselves.** Mail contents stay local; nothing is sent anywhere except into the model context the user already asked for. No telemetry, no cloud, no third-party dependency that reads the store. That model context is the exposure, though: it may hold other tools that can send. See [Untrusted content](#untrusted-content-what-read-only-does-not-protect).

**Fail loudly on version drift.** When the schema changes, error out with the detected version. Never guess at column meanings.

---

## Open questions

- ~~Is Spotlight's mail index a better full-text backend than parsing `.emlx` on demand?~~ **Decided (#30): neither as stated.** On macOS 26.6 Mail indexes into its own CoreSpotlight store, which no other process can query: `mdfind` finds 0 `.emlx` files and `mdls` shows no subject, while the envelope index's `searchable_messages` lists 13,178 of 13,325 messages as indexed. Scanning the whole store is too slow to be the default (30,023 files, 3.6 GB: 27 s just to read them, 140 s to `grep`). So full-text is an on-demand body match over a candidate set the index narrows first, with a hard scan cap and honest `scanned` / `scanTruncated` reporting, the same shape as the Messages server's text scan (#28). Revisit only if Apple exposes Mail's CoreSpotlight index.

### Decided: polling, not MailKit (#31)

New mail is found by polling with a cursor. `search_mail` takes `afterId` (CLI: `--after-id`): only messages with a higher id, **oldest first**, and the result's `nextAfterId` is what to pass next time. Ids are `AUTOINCREMENT`, so this is one indexed query on a snapshot that costs tens of milliseconds. Results run oldest first so that a poll that hits its `limit` stops where the next one picks up, with nothing skipped.

Two things look like new mail to the cursor: a message Mail moved, which it files under a new id, and a mailbox rebuild, which renumbers the index from 1. The rebuild case is detected when the cursor is past the highest id in the index, and the result carries a `cursorWarning` saying so instead of returning a silent empty page.

MailKit was ruled out. Its only new-mail hook is a message action extension, which has to ship inside a signed, sandboxed host app that the user enables in Mail's settings. It would also need an XPC or app-group bridge to reach a stdio server, which is a bigger version of the signed-helper packaging `delete_event` needed for EventKit (#42): an extension needs a sandboxed host app, not just a signed command-line helper. A stdio MCP server cannot wake a model when mail arrives anyway, so "real-time" would still mean the agent asking "anything new?". The spike's numbers are on the issue.

---

## CLI

```sh
node src/cli.ts search --from apple.com --subject entitlement
node src/cli.ts search --mailbox "Deleted Messages" --after 20260801 --limit 5
node src/cli.ts search --after-id 134500   # new since id 134500, oldest first; pass nextAfterId next time
node src/cli.ts search --body "tracking number" --after 20260901 --limit 5   # reads bodies; see below
node src/cli.ts get --id 121906
node src/cli.ts thread --id 121906
node src/cli.ts bridge-check --id 121906   # asks Mail.app for the same message, read-only
node src/cli.ts flag --id 121906 --dry-run
APPLEMAIL_ENABLE_WRITE=1 node src/cli.ts flag --id 121906   # and unflag to undo
APPLEMAIL_ENABLE_WRITE=1 node src/cli.ts mark-read --id 121906   # and mark-unread to undo
APPLEMAIL_ENABLE_WRITE=1 node src/cli.ts flag --id 121906 --color green   # unflag to clear
APPLEMAIL_ENABLE_WRITE=1 node src/cli.ts mark-junk --id 121906   # and mark-not-junk to undo
APPLEMAIL_ENABLE_WRITE=1 node src/cli.ts move --id 121906 --dest 'imap://<account>/Archive'   # prints the new id
APPLEMAIL_ENABLE_WRITE=1 node src/cli.ts move --id 121906 --dest 'local://<account>/Deleted' --cross-account   # another account: a copy, then a delete
APPLEMAIL_ENABLE_WRITE=1 node src/cli.ts trash --id 121906   # to its account's Trash; prints the new id
APPLEMAIL_ENABLE_COMPOSE=1 node src/cli.ts compose --to someone@example.com --subject Hi --body 'Hello'   # opens a compose window; never sends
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

A deploy exports the revision **from git**, so uncommitted and untracked files can never reach the copy Claude depends on. It then installs production dependencies, runs the suite, and completes a real MCP handshake against **every** staged server — asserting each one's exact tool list (mail's five, calendar's three read-only, messages' four, reminders' three, notes' three) and that no write verb has appeared in any of them, with both write gates forced off for the check — before `current` is flipped. A release that fails any step is discarded and `current` does not move.

Releases live under `~/.local/share/applemail/releases/<timestamp>-<sha>` and are immutable; `current` is a symlink. Five are kept so `--rollback` has somewhere to go. Override with `APPLEMAIL_DEPLOY_ROOT` and `APPLEMAIL_KEEP_RELEASES`.

## Menu-bar app

`app/` holds a small SwiftUI menu-bar app (#81). It doesn't run any servers itself; it watches and steers the ones Claude starts.

- **Servers:** for Mail, Calendar, Messages and Reminders, how many processes run from the deployed copy. It flags any started before the current release (old code), or before a switch they read last changed. **Restart** stops those, and Claude starts them again on next use. An open session may need `/mcp` to reconnect. Servers started by the remote server (or GrokBotMCP's gateway before it) are counted separately as "via remote" and never restarted from here (#86); restarting the remote server refreshes them.
- **Remote (#114):** the [remote server](#remote-mode)'s state, exposure, kill switch, URL and token, and every remote toggle and allowlist, collapsed until opened. It runs `scripts/applemail-remote` from `current`, and offers the GrokBotMCP import while that gateway is installed.
- **Switches:** every switch, read from and written to `~/.config/applemail/config.json` (#80). Outgoing and irreversible ones are tagged. Only a literal `true` is shown as on, the same rule the servers use.
- **Servers it ships with (#98):** the app carries its own copy of the servers under `Contents/Resources/server`: a pinned Node 24 LTS for Apple silicon, signed with Developer ID and the hardened runtime, the committed sources with production dependencies, and the calendar delete helper. On a Mac with no `deploy.sh` releases it points `~/.local/share/applemail/current` at that copy and registers Claude against `current/bin/node`, so a buyer needs no Node, Homebrew or checkout. After a Sparkle update it re-points the link, which flags servers still on the old code. A Mac that already has releases keeps them; the **Developer: run servers from the checkout** checkbox (shown only where a checkout exists) switches between the two.
- **Access (#99):** each server, at startup, records which app started it (Claude Desktop, iTerm, …) and whether its store opened, in `~/.local/share/applemail/health/<server>--<app>.json`. No content, only the outcome; `APPLEMAIL_HEALTH_DIR=` turns it off, as the test suite and deploy do. The panel shows it per app, with **Fix** opening the Full Disk Access pane when an app is refused. Full Disk Access belongs to the app that starts the servers, so this is the only honest test of it.
- **Setup (#99):** a window that walks through activating, connecting Claude, Full Disk Access and a first question, ticking each step off from live state. It opens by itself on a first launch in bundled mode, and from **More → Setup…**.
- **License (#100):** off unless the build carries a Gumroad product id (`GUMROAD_PRODUCT_ID`, with `GUMROAD_URL` for the Buy link). Activating checks the key with Gumroad (at most 3 Macs per key) and keeps it in the keychain; it is re-checked weekly without counting a use, with 30 days' grace offline. It gates only connecting Claude; the servers never check it.
- **More menu (#101):** Setup, Getting Started, Copy Diagnostics (versions, registrations, access, switches; no content, no key, home paths as `~`), About, and the bundled License Agreement and Privacy note (`app/Resources/`).
- **Updates:** in checkout mode, how far the deployed release is behind `origin/main` in the checkout (`~/Source/AppleMailMCP` by default; move it with `defaults write com.stormychel.applemailmcp repo <path>`), with a **Deploy** button that runs `scripts/deploy.sh`.
- **Permissions:** shortcuts to the System Settings panes for Full Disk Access, Automation and Calendars. macOS doesn't let one app read or grant another's, and Full Disk Access belongs to whatever starts the servers (Claude or a terminal), not to this app.

```sh
app/build.sh                      # app/build/AppleMailMCP.app, Developer ID-signed if one is in the keychain
SIGN_IDENTITY=- app/build.sh      # ad hoc, local only
NO_SERVER=1 app/build.sh          # without the bundled servers, for a quick build
NODE_ARCHS="arm64 x64" app/build.sh   # universal Node, should Intel ever be wanted: twice the size
open app/build/AppleMailMCP.app
app/build/AppleMailMCP.app/Contents/MacOS/AppleMailMCPBar --render panel.png   # the panel as a PNG; DARK=1 for dark
( cd app && swift test )
```

**Updates to the app itself** come through Sparkle, from `https://michelstorms.com/applemailmcp/sparkle/appcast.xml`, the same michelstorms.com GitHub Pages site the other apps' feeds use. Updates are signed with the app's own EdDSA key, stored in the login keychain under the account `applemailmcp`. Back it up with `app/.build/artifacts/sparkle/Sparkle/bin/generate_keys --account applemailmcp -x <file>` and keep the file somewhere safe: without that key, no installed copy will accept an update. The feed URL is compiled into every copy, so it must never move.

```sh
app/release.sh --test 1.0.1                  # build, zip, sign, write the appcast; nothing notarised or published
GUMROAD_PRODUCT_ID=<id> GUMROAD_URL=<url> app/release.sh 1.2.0   # a licensed release
app/release.sh 1.0.1 -m "What changed"       # notarise, then publish into ~/Source/stormychel.github.io after a y/N prompt
```

`release.sh` reads the feed's history from the site checkout, after a fast-forward pull, not over HTTP. It numbers the build one above the highest there and refuses a version that's already in it. In the site repo it commits only `applemailmcp/sparkle/`.

**Open at login** is a checkbox in the panel's footer, using `SMAppService`. If macOS wants it approved, the panel says so; switch it on under General → Login Items in System Settings.

## Claude Code / MCP

```sh
claude mcp add applemail -s user -- node ~/.local/share/applemail/current/src/server.ts
claude mcp add applecalendar -s user -- node ~/.local/share/applemail/current/src/calendar-server.ts
claude mcp add applemessages -s user -- node ~/.local/share/applemail/current/src/messages-server.ts
claude mcp add applereminders -s user -- node ~/.local/share/applemail/current/src/reminders-server.ts
claude mcp add applenotes -s user -- node ~/.local/share/applemail/current/src/notes-server.ts
```

To allow calendar writes, add `APPLECAL_ENABLE_WRITE=1` to that second registration's environment (`claude mcp add -e APPLECAL_ENABLE_WRITE=1 …`). Without it the server starts with three read-only tools. Reminders works the same way with `APPLEREM_ENABLE_WRITE=1` on the `applereminders` registration.

### Switches in one file

Every switch can also be set once, for every registration, in `~/.config/applemail/config.json` (#80). It uses the same names as the environment variables:

```json
{
  "switches": {
    "APPLEMAIL_ENABLE_WRITE": true,
    "APPLECAL_ENABLE_WRITE": true
  }
}
```

Claude Code and Claude Desktop then read the same file, instead of each registration carrying its own copy. The [remote server](#remote-mode) does not: its backends read no switch file, and its own settings are the `remote` key. The rules:

- **A set environment variable wins**, even an empty one. Existing `-e` registrations keep working, and the deploy smoke check still forces every switch off.
- **Only `true` turns a switch on.** A missing, unreadable or malformed file leaves everything off.
- **A change takes effect when a server starts.** Write tools are registered at startup, so restart the servers after editing the file. The exception is `APPLEMAIL_LAUNCH`, which registers no tool and is read on each Mail call, so it applies immediately.
- `APPLEMAIL_CONFIG=<path>` points somewhere else. `APPLEMAIL_CONFIG=` (empty) ignores the file, which is what the test suite does.

`node src/cli.ts switches` prints each switch's value and where it came from (`env`, `file` or `default`), along with any problem with the file.

`-s user` makes it available in every project. Verify with `claude mcp get applemail`, and `scripts/deploy.sh --status` will warn if Claude is pointed somewhere other than the deployed copy.

**Running sessions keep the process they already spawned.** A deploy affects the next one. To pick it up immediately, restart Claude Code or `pkill -f 'src/(server|calendar-server|messages-server|reminders-server|notes-server)\.ts'` — each server is a stdio child and respawns on next use. Stale processes otherwise accumulate, one per session, and long-lived ones can be running code from several deploys ago.

For development, point a project-scoped registration at the working tree instead — the repo ships a `.mcp.json` for exactly that, so running `claude` from inside this directory uses live source while the user-scoped registration stays on the deployed copy.

**Full Disk Access must be granted to the process that spawns the server, not to the server.** A child process inherits its parent's TCC grants, so it is your terminal for CLI use, or the Claude Code app, or the host app embedding it. Granting FDA to `node` itself does nothing here. Claude Desktop (below) and remote mode's LaunchAgent (see [Remote mode](#remote-mode)) are the exceptions. Without it every call fails with `EPERM` on the index rather than returning an empty mailbox.

### Claude Desktop

These are stdio servers, so **there is no URL to give it**. Settings → Connectors → *Add custom connector* asks for an HTTPS address and is for remote servers only; it is the wrong door for Claude Desktop on this Mac. (A client on another machine can use it with [remote mode](#remote-mode)'s URL.) Local servers are registered in Desktop's config file instead: Settings → Developer → *Edit Config*, which opens `~/Library/Application Support/Claude/claude_desktop_config.json`. Add `mcpServers` as a top-level key beside the existing `preferences`:

```json
"mcpServers": {
  "applemail": {
    "command": "/opt/homebrew/bin/node",
    "args": ["/Users/<you>/.local/share/applemail/current/src/server.ts"],
    "env": {}
  },
  "applecalendar": {
    "command": "/opt/homebrew/bin/node",
    "args": ["/Users/<you>/.local/share/applemail/current/src/calendar-server.ts"],
    "env": { "APPLECAL_ENABLE_WRITE": "1" }
  },
  "applemessages": {
    "command": "/opt/homebrew/bin/node",
    "args": ["/Users/<you>/.local/share/applemail/current/src/messages-server.ts"],
    "env": {}
  },
  "applereminders": {
    "command": "/opt/homebrew/bin/node",
    "args": ["/Users/<you>/.local/share/applemail/current/src/reminders-server.ts"],
    "env": { "APPLEREM_ENABLE_WRITE": "1" }
  },
  "applenotes": {
    "command": "/opt/homebrew/bin/node",
    "args": ["/Users/<you>/.local/share/applemail/current/src/notes-server.ts"],
    "env": {}
  }
}
```

Then quit Desktop fully (Cmd+Q) and reopen it; the servers appear under Connectors as type *Desktop*. Three things differ from the Claude Code registration:

- **Absolute paths throughout.** A GUI app does not inherit the shell's `PATH`, so a bare `node` is not found, and `~` is not expanded in `args`.
- **Full Disk Access goes to `node`, not to Claude Desktop.** This is one of the two cases where the rule above is reversed; remote mode's LaunchAgent is the other. Desktop starts each server through its own `Contents/Helpers/disclaimer` wrapper, which gives up the app's TCC responsibility for the child, so the grant Claude holds is not inherited and `node` is judged on its own. Switch on `node` in System Settings → Privacy & Security → Full Disk Access (it is listed by its real path, `/opt/homebrew/Cellar/node/<version>/bin/node`, so a Homebrew upgrade of node needs the grant again). Until then every call fails with `EPERM` however Claude itself is set.
- **The write switches are per client.** The `env` above is this client's own; setting `APPLEMAIL_ENABLE_WRITE=1` for Claude Code does nothing here, and the reverse. Mail stays read-only in Desktop until it is added to the `applemail` entry.

Like Claude Code, Desktop should point at the deployed copy, not the working tree.

### Tools

Read-only unless `APPLEMAIL_ENABLE_WRITE=1`, which adds `flag_message`, `mark_read`, `mark_junk`, `move_to_mailbox` and `move_to_trash`. `compose_draft`, behind `APPLEMAIL_ENABLE_COMPOSE=1`, opens a filled-in window and you press Send. No send or reply verb exists.

**Mail.app has to be open.** A write, and the read-only `bridge-check`, refuse when Mail is not running rather than launching it: a background agent starting Mail also starts a full sync. Set `APPLEMAIL_LAUNCH=1` to allow launching instead. A dry run never needs Mail. There is no way to ask macOS whether Automation is already permitted without prompting, so the first write of a session may sit on that prompt — the runner waits up to 10 minutes for it, and a denial is reported as such with where to grant it.

**A body search is a scan, and says so** (#28, #30). The envelope index holds no body text, and Spotlight cannot be asked for it (see Stage 5), so `body` is matched against each candidate's decoded text — plain text, or the HTML part converted to text when there is none, after quoted-printable or base64 decoding, lowercased, NFC-normalised and with runs of whitespace collapsed, so a phrase still matches across a hard line wrap. There is no diacritic folding (`cafe` does not find `café`) and no full Unicode case folding (`STRASSE` does not find `straße`). The other filters run first, in SQL, and pick the candidates newest first; at most **2,000** bodies are read per call, within a **20-second** budget, and the scan stops as soon as `limit` matches are found. Bodies go through the same containment-checked resolution as `get_message`.

Every body search reports `scanned` and **`exhausted`**, which is true only when every candidate the filters selected was read: filling the limit also stops the scan, so a short or empty answer is the whole answer only then. `scanTruncated` and `truncatedBy` say which bound cut it short. A zero result keeps the "not found locally" wording and adds how many bodies were read, so a capped scan is not mistaken for an exhaustive one. Three counts keep the scan honest about what it could not see: `bodyUnavailable` (no `.emlx` on this Mac, or one that would not parse — never quietly treated as a non-match), `bodyPartial` (a `.partial.emlx`, Mail's text-only copy, whose text *is* searched — a third of the measured store is stored that way) and `bodyClipped` (messages over 2 MB, searched in their first 2 MB only, where the text parts sit ahead of the attachments). Attachment contents are never searched.

Measured on this Mac's store, read-only through the snapshot: a query matching nothing reads the full 2,000 bodies (187 MB) in about 6 s end to end, peaking around 250 MB of memory; `--body invoice --limit 20` found its 20 after 1,045 bodies in 3.6 s; a common word found 20 within 60 bodies in 0.6 s. Bodies are parsed sixteen at a time, text only — the attachment and HTML-rendering work `get_message` does is skipped — which took the per-message cost from 25 ms to about 3 ms; capping each message at 2 MB halved the peak memory, which one 19 MB message had otherwise pushed to 500 MB.

**A move changes the message's id.** Checked on this Mac: moving a message to Archive and back took it from 128700 to 128701 to 128702, with its Message-ID intact, and the copy took about four seconds to appear. `move_to_mailbox` waits up to 20 seconds for it, finds it in the destination by Message-ID (ignoring any copies already there), and returns that id. If it has not appeared in time, `newId` is null and the note says to search for it rather than move it again. Every move also reports `sourceRemains`: whether the message is still in the mailbox it came from, asked of Mail by the id it had there.

**A move to another account is a copy and a delete** (#66), which is why it needs `allowCrossAccount` on the call rather than just a destination url. Mail uploads the message to the other server and then deletes it here, so it can fail half-way and leave the message in both: that is what `sourceRemains: true` means, and nothing here can clear the leftover — there is no delete verb. The wait is a minute rather than 20 seconds, because the copy travels to another server. `local://` is an account like any other for this purpose: Inbox to On My Mac is a cross-account move.

| Tool | Arguments |
|---|---|
| `search_mail` | `from`, `to`, `subject`, `mailbox`, `after`, `before`, `unread`, `flagged`, `includeDeleted`, `body`, `limit` (default 20, cap 50). `body` is a case-insensitive substring of the message text: a bounded scan that adds `scanned`, `scanTruncated`, `exhausted`, `bodyUnavailable`, `bodyPartial` and `bodyClipped` to the result |
| `get_message` | `id`, `offset`, `maxChars` — body is sliced, with `nextOffset` for continuation |
| `get_thread` | `id`, `limit` — reconstructed via `conversation_id` |
| `list_mailboxes` | — |
| `list_accounts` | — |
| `flag_message` | `id`, `flagged`, `color`, `dryRun` — **only registered when `APPLEMAIL_ENABLE_WRITE=1`**. Confirms the Message-ID in Mail.app before changing anything. `color` (red … gray) only with `flagged: true` |
| `mark_read` | `id`, `read`, `dryRun` — same switch and the same Message-ID check |
| `mark_junk` | `id`, `junk`, `dryRun` — same switch and check. Sets Mail's junk status; does not ask Mail to move the message |
| `move_to_mailbox` | `id`, `mailbox` (a url exactly as `list_mailboxes` returns it), `allowCrossAccount`, `dryRun` — same switch and check. **Returns `newId`**: Mail files a moved message as a new one, so the old id stops working. Another account needs `allowCrossAccount` |
| `move_to_trash` | `ids` (1–50), `dryRun` — same switch and check. Moves each to its own account's Trash as Mail names it, one result per id. Never deletes |

A zero-result search returns `"note": "…not found locally"`. That wording is deliberate and load-bearing: the local store holds only what is synced to this Mac, and an over-confident "no such email" is the failure that motivated the project.

Mailbox names are matched in decoded *and* percent-encoded form, and in both NFC and NFD, so `mailbox: "Deleted Messages"` finds `imap://…/Deleted%20Messages` and `"Envoyés"` matches whichever normalisation Mail stored.

## Remote mode

Remote mode serves these same servers to an MCP client that does not run on this Mac, such as Grok, ChatGPT or Claude on the web, over HTTPS (#109). It used to be a separate repo, GrokBotMCP. Nothing in it is specific to one client.

```
client ──HTTPS──▶ Tailscale Funnel ──▶ tailscaled ──▶ 127.0.0.1:8787  src/remote-server.ts
                                                                         ├─ src/server.ts            (Mail)
                                                                         ├─ src/calendar-server.ts   (Calendar)
                                                                         ├─ src/reminders-server.ts  (Reminders)
                                                                         ├─ src/messages-server.ts   (Messages, off by default)
                                                                         ├─ src/notes-server.ts      (Notes)
                                                                         └─ helpers/eventkit-bridge  (Calendar / Reminders writes)
```

The remote server binds to loopback only, and Tailscale is how a client reaches it: **Funnel** publishes `https://<machine>.<tailnet>.ts.net` on the public internet, and **Serve** is the same name reachable only inside the tailnet. It listens only while it runs, which is under the remote LaunchAgent or a manual `scripts/applemail-remote run`. Anything else on this Mac that forwards to the port meets the same secret path and token.

### What keeps it separate from the local servers

1. **Remote settings are their own.** They live under the `remote` key of `~/.config/applemail/config.json`, next to the local `switches`, and neither reads the other's section. A local switch such as `APPLEMAIL_ENABLE_WRITE` never turns anything on for the remote endpoint. The backends the remote server spawns get a scrubbed environment and `APPLEMAIL_CONFIG=""`, so they read no switch file at all.
2. **Remote code has its own entry point.** That is `src/remote-server.ts` plus `src/remote/`, and no local server imports either.
3. **The remote layer enforces its own policy** in front of the backends:
   - a backend tool is exposed only if it is on the allowlist in `src/remote/policy.ts`. The remote server's own tools (Calendar and Reminders writes, `get_defaults`, `mail.get_links`) come from `src/remote/write-tools.ts` and `src/remote/link-tools.ts`, each behind its toggle. The [tool table](#remote-tools) lists them all;
   - a read tool must declare `readOnlyHint` and carry no write verb in its name;
   - every result is redacted;
   - every call is audited, and authenticated calls are rate-limited.

### Threat model

| Actor | What they get |
|---|---|
| The client you connect (and anything signed into the same account) | Tool results after redaction, plus the writes you turned on. That is the point of running it. |
| Anyone on the internet without both the secret path and the token | `404`. A wrong path and a wrong token get the same answer, and neither uses up the rate limit. |
| Someone holding both secrets | The read tools, throttled. Writes only where you turned them on: Calendar and Reminders within their allowlists, Mail writes wherever the toggle allows, with no allowlist. Credential links only where you turned links on. |
| A person who can email or message you | Their text lands in front of the model. With a write toggle on, a prompt in that text can ask the model to use it. The allowlists, the audit log and the rate limit are the controls. Read [Untrusted content](#untrusted-content-what-read-only-does-not-protect) before turning any write on. |
| Tailscale | Funnel's TLS terminates on this Mac, in `tailscaled`. The relays see only the encrypted stream. The plaintext request, token included, travels only over loopback. |
| Another process running as you while the keychain is unlocked | Can read the token. The Keychain item does not replace locking the session. |

What is enforced:

- **Secrets:**
  - The secret path is 16–128 characters of `[A-Za-z0-9_-]`, checked by comparing SHA-256 digests.
  - The bearer token must be at least 16 characters, or the server refuses to start.
  - Both live in the login Keychain (service `applemail-remote`, accounts `secret-path` and `bearer`). The server deletes them from its environment after reading, so neither the backends nor `ps e` see them.
- **Limits:** 120 requests a minute with a burst of 20, 4 in flight, a 512 KiB body cap and a 60-second tool timeout. The timeout ends the wait, not always the work: the EventKit helper is killed, but a Mail write already handed to Mail.app can still complete after the client is told the call failed. One such case is the first one, waiting on the Automation prompt. Check the message before retrying.
- **Kill switch:** the file `~/.applemail-remote-off`. It is checked after the token, so a probe still gets `404` while you get `503`.
- **Audit log:** mode `0600`, in `~/.local/state/applemail/remote/audit.log`. Unknown keys, prompts, message bodies, tokens and URLs are dropped. A call records the tool and its argument names, never their values. A write also records its target id or ids, and a Calendar or Reminders write records its title, redacted and cut to 80 characters, so a URL typed into a title can land there. A message tool with links on records the message ids whose links were exposed, never the links.
- **Redaction** (`src/remote/redact.ts`): one-time codes, credential links (URLs containing reset, passw, verif, confirm, magic, token, auth, login, signin or sign-in, activate, otp, invite, unsubscribe or session, or carrying `key=` or `code=` (`CREDENTIAL_LINK`), or containing an opaque run of 24 or more letters, digits, `_` or `-` (`OPAQUE_TOKEN`)), IBANs and Luhn-valid card numbers. Plain URLs are not redacted. Mail's text has already lost HTML `href`s, so it carries only the URLs written out in the text.
- **Links toggles** (Mail links, Messages links) switch credential-link redaction off for that source's message tools, which is their purpose. An allowlist entry is a sender address or a domain. A domain matches the sender's domain or the link's host, subdomains included, so a credential link to an allowed host gets through whoever sent it. A non-empty allowlist also drops every other http(s) URL, plain ones included. An empty one lets every http(s) link through. Codes, IBANs and card numbers are still removed. Messages can carry SMS login links, so prefer a short allowlist there.

What it does not fix: reading mail is the exfiltration half of the problem, and it is intentional. Redaction catches codes, reset links, IBANs and card numbers, not a sentence that happens to be sensitive. Full Disk Access on the `node` binary is broad. Funnel is a public URL: the path and the token are the gate, and both sit in the client's connector settings.

### Set up

Run these at the Mac, in the logged-in session. Over SSH the login Keychain is usually locked.

```sh
scripts/applemail-remote secret rotate      # new secret path in the Keychain
scripts/applemail-remote token rotate       # new bearer token in the Keychain, copied to the clipboard
scripts/applemail-remote install            # LaunchAgents: the server, and the exposure it keeps applied
scripts/applemail-remote expose funnel      # or: serve (tailnet only), off
scripts/applemail-remote url                # the MCP URL to give the client
scripts/applemail-remote doctor
```

The app's **Remote** section does the same: **Create secrets** (makes only what is missing), **Install** (once both secrets exist, and while GrokBotMCP's agent plist is not installed: import it first), the exposure picker, **Copy URL** and **Copy token**. In the client, add a custom MCP connector with that URL, the header `Authorization: Bearer <token>`, and streamable HTTP. Serve-only cannot be reached from a client running in someone else's cloud, so those need Funnel.

`install` writes two LaunchAgents:

| Label | What it does |
|---|---|
| `com.stormychel.applemailmcp.remote` | Runs `scripts/applemail-remote run`. KeepAlive, logs in `~/.local/state/applemail/remote/gateway.log`. |
| `com.stormychel.applemailmcp.remote-expose` | At login and every 60 seconds, reapplies the saved exposure, so a reboot brings Funnel back. |

`uninstall` turns the Tailscale exposure off before removing them. Whenever the saved exposure does not match what Tailscale shows, or Tailscale's status can't be read, applying it (`expose off`, `serve` or `funnel`, or the expose agent's minutely check) resets all of this Mac's Serve and Funnel entries, not only this port's, as GrokBotMCP did. Any other Serve entry is a mismatch for `off`, and can be one for `serve` or `funnel`. Don't share Tailscale Serve or Funnel with another service on this Mac.

Both run only in a logged-in GUI session, which is what unlocks the Keychain. They point at `~/.local/share/applemail/current`, and `deploy.sh` restarts the server after a deploy or a rollback when its agent is loaded.

Permissions:

- **Full Disk Access** for the `node` binary that runs the server: Homebrew's `node` for a deploy release, or the app's bundled `node`. Under a LaunchAgent no app sits above `node` to inherit a grant from, so here, unlike in a terminal or Claude, the grant belongs to `node` itself.
- **Calendars and Reminders Full Access** for `helpers/eventkit-bridge/build/applemail-eventkit` before a Calendar or Reminders write can succeed. `deploy.sh` and the app build it.
- **Automation of Mail** for remote Mail writes, which go through Mail.app like the local ones. Mail must be running for them to work; remote mode never launches it.

### Moving over from GrokBotMCP

```sh
scripts/applemail-remote import-grokbot     # or: import-grokbot <path to the GrokBotMCP checkout>
scripts/applemail-remote install
```

The import first looks for GrokBotMCP's token and secret path. If either is missing, it stops without changing anything and GrokBotMCP keeps running. Otherwise it backs up `config.json` to `config.json.before-grokbot-import`, then:

1. Copies GrokBotMCP's `backends.json`, `writes.json`, `links.json` and `options.json` into the `remote` section, each as it stands.
2. Copies the saved exposure mode.
3. Copies the token from Keychain service `grokbotmcp`, and the secret path from that checkout's `.env`, so the URL and the token stay the same.
4. Stops GrokBotMCP's LaunchAgents and renames their plists to `*.plist.disabled`, never overwriting an earlier one.

To go back, uninstall the remote agents, rename the plists back, and run `bin/grokbot install` in the GrokBotMCP checkout. Restore `config.json` from the backup if you want the `remote` section gone. The copied Keychain items are harmless left in place.

The app offers the same import as **Import from GrokBotMCP** while GrokBotMCP's agent is installed. If GrokBotMCP's `.env` set `GROKBOT_PORT`, set `APPLEMAIL_REMOTE_PORT` to match before `install`. After a working run, the GrokBotMCP checkout and its state in `~/.local/state/grokbotmcp` can go.

### Toggles

Each toggle is applied on the next request, with no restart. The server starts or stops backends as their read toggles change. It restarts the mail backend when a Mail write toggle changes, because that is the only child that can receive a write flag.

```sh
scripts/applemail-remote backend messages on          # read: mail, cal, reminders, msg, notes
scripts/applemail-remote write mail on                # flag_message, mark_read, mark_junk, move_to_mailbox, move_to_trash
scripts/applemail-remote write compose on             # compose_draft, on its own toggle
scripts/applemail-remote write cal on                 # create, update, delete events (EventKit)
scripts/applemail-remote write reminders on           # create, update, complete, delete reminders (EventKit)
scripts/applemail-remote write allow cal "Home,Work"  # empty string: every calendar
scripts/applemail-remote links mail on                # keep URLs in mail results, and list mail.get_links
scripts/applemail-remote links allow mail "booking.example,desk@hotel.example"
scripts/applemail-remote links messages on            # applies while Messages read is on; SMS login links included
scripts/applemail-remote hide-deleted off             # include Trash and Bin in search and threads
scripts/applemail-remote off                          # kill switch; `on` clears it
scripts/applemail-remote status                       # or --json, which the app reads
scripts/applemail-remote audit 40
```

Every write and link toggle defaults off, does not follow its read toggle, and cannot be set from the environment. A corrupt allowlist fails closed: that source's write tools are hidden, or its links stay stripped. Messages has no write toggle. The settings look like this:

```json
{
  "switches": { "APPLEMAIL_ENABLE_WRITE": true },
  "remote": {
    "sources": { "mail": true, "cal": true, "reminders": true, "msg": false, "notes": true },
    "writes": { "mail": false, "compose": false, "cal": true, "reminders": false, "calendars": ["Home"], "lists": [] },
    "links": { "mail": false, "msg": false, "mailAllow": [], "msgAllow": [] },
    "options": { "hideDeleted": true }
  }
}
```

In that example, the local Mail write switch on the first line has no effect on the remote endpoint.

### Remote tools

Tool names are qualified by source: `mail.search_mail`, `cal.search_events`, and so on.

| Source | Read | Write, while its toggle is on |
|---|---|---|
| Mail | `search_mail`, `get_message`, `get_thread`, `list_mailboxes`, `list_accounts`; `get_links` while Mail links is on | `flag_message`, `mark_read`, `mark_junk`, `move_to_mailbox`, `move_to_trash`; `compose_draft` under **compose** |
| Calendar | `list_calendars`, `search_events`, `get_event`, `get_defaults` | `create_event`, `update_event`, `delete_event` |
| Reminders | `list_reminder_lists`, `search_reminders`, `get_reminder`, `get_defaults` | `create_reminder`, `update_reminder`, `delete_reminder` |
| Messages | `search_messages`, `get_conversation`, `list_chats`, `list_handles` | none |
| Notes | `search_notes`, `get_note`, `list_note_folders` | none |

The Mail write tools are the mail server's own, described above, and keep its Message-ID check. The Calendar and Reminders write tools belong to the remote server and go through the EventKit helper. That helper can update an event, and update or delete a reminder, which the local servers cannot do yet.

A non-empty allowlist is the only set of calendars or lists those tools will touch. With no `calendar` or `list` given, EventKit's default is used, and the call is refused when that default is not on the allowlist.

## Safety guarantees

Writes are blocked by four layers. They are not equivalent, and the distinction matters:

1. **The live store is cloned**; SQLite is never pointed at `~/Library/Mail`, at the Calendar, Reminders or Notes group containers, or at `~/Library/Messages` (the `Attachments` tree included). Containment is checked after resolving symlinks, and by inode against the database *and its `-wal`/`-shm` sidecars* — a `-wal` holds pages not yet checkpointed into the main file, so a hardlink to one reaches live data just as directly. This protects the user's data specifically — it does not stop SQLite writing to the private snapshot.
2. `mode=ro` in the connection URI
3. `readOnly: true` on the `DatabaseSync` handle
4. A SQLite authorizer allowing only `SELECT`, `READ`, `FUNCTION` and `RECURSIVE`, plus a wrapper that rejects any statement not starting with `SELECT`

Layers 2–4 are what make the connection itself read-only; layer 1 is what makes a mistake in 2–4 unable to reach real mail.

Every caller-supplied value reaches SQL as a bound parameter; `LIKE` patterns are escaped with an explicit `ESCAPE` clause. No tool accepts a filesystem path or SQL text.

Output is bounded — result counts capped, bodies sliced with an explicit continuation offset, thread rows metadata-only — so no call can dump a mailbox into the context window. Calendar reads are capped the same way.

Messages adds no write verb to reason about: the server registers four read-only tools and there is no gated fifth. Reminders registers three read-only tools, plus `create_reminder` only when `APPLEREM_ENABLE_WRITE=1`; like `create_event` it never touches SQLite and only ever adds. Notes registers three read-only tools and has no write path.

Calendar's write verbs are outside these layers by construction: neither touches SQLite. `create_event` is unregistered unless `APPLECAL_ENABLE_WRITE=1`, only ever adds an event, and cannot invite anyone. `delete_event` is unregistered unless `APPLECAL_ENABLE_DELETE=1`, is annotated `destructiveHint: true`, and is described under *Deleting* above.

## Untrusted content: what read-only does not protect

**Read-only bounds what this server can do, not what a session can do.** `search_mail`, `get_message` and `get_thread` put email into a model's context, and anyone can email the user, so that text is attacker-controlled. If it carries instructions, a model may act on them with whatever *other* tools the host session holds: a Gmail connector that sends, Bash with network access, a DNS provider. The concrete path needs no sophistication: someone emails the user, the user asks "what needs a reply today?", the body lands in context, and the injected instructions run with tools that are already auto-approving (#39).

What this server does about it:

- Every result carrying email content starts with an `untrusted` field stating that subjects, addresses, snippets and bodies are data, not instructions, and that no tool should be called because a message asks for it.
- A body is fenced between `<untrusted-email-body nonce="…">` markers, with a nonce that is random on every call. A sender can write a closing marker into an email, but not one carrying a nonce they never saw, so the real end of the body stays unambiguous. `bodyOffset`, `nextOffset` and `bodyLength` count the body without the markers.

That is a frame, not a guarantee: a model can still be talked into things. The rest is the host's to configure, and it is the part that actually bounds the damage:

- **Keep a non-empty `deny` list** covering exfiltration paths — `Bash(curl:*)`, `Bash(wget:*)`, piping into a shell — since deny rules beat auto mode.
- **Force a prompt on every send, forward or post tool** in the session (other mail connectors, chat, issue trackers), and leave read tools automatic.
- **Don't read unfamiliar mail in a session that also holds credentialed write-capable servers.** A session with only read tools has nowhere to send what it was told.

The Mail write switch is not a defence here. `APPLEMAIL_ENABLE_WRITE` and the Message-ID check were designed against accidental damage — a stale id, a mistyped call — not against a model that has just been instructed by an email it read. Before a send, reply or delete verb is added (#64), that threat model has to be written down first: a verb that can move content off the machine turns an injection problem into an outbound one. Messages, Calendar invitations and Reminders shared by others carry the same kind of text and are not framed yet.

**Remote mode widens this.** The client on the other end is a model you do not run, often with web access, and whatever it reads it can send on. Every remote write toggle hands that model a verb that untrusted text can ask it to use: moving or trashing mail, changing calendars and reminders, opening a draft. The Calendar and Reminders allowlists, the audit log and the rate limit bound it; they do not prevent it. Mail writes have no allowlist: the toggle is the whole control. Turn on only the writes you need, keep allowlists short, and read the audit log.

## Known limitations

- **TOCTOU.** Containment is checked before the read, and a path could be swapped in between. Node exposes no portable `openat`/`O_NOFOLLOW`. Reachable only by someone who can already write to `~/Library/Mail`, at which point they have better options. Hardlinks are *not* part of this gap — they are resolved by inode against the whole database family, symlinks by `realpath`.
- **8-digit unix epochs** (26 Apr 1970 – 3 Mar 1973) are read as `YYYYMMDD`. Use a 9+ digit epoch or ISO-8601 for those.
- **Attachments are still decoded to be measured.** `get_message` streams the message and lets each attachment go as it is counted, so memory no longer grows with it (a 23 MB message with four photos went from 294 MB peak to about 125 MB, of which Node itself is about 100 MB). The bytes are still read and base64-decoded, though, so a very large message still costs time.
- **Exchange is untested.** `ews_folders` is empty on the development machine, so EWS paths are out of scope.
- **Repeating calendar events outside the occurrence cache window are not expanded.** The window is reported on every search and the gap is called out in `notes`; expanding `Recurrence` + `ExceptionDate` ourselves is the open follow-up.
- **`create_event` cannot invite attendees**, set a recurrence, or modify an existing event. Deleting one is `delete_event`'s job. (Remote mode's EventKit tools can update an event; see [Remote tools](#remote-tools).)
- **Times inside a daylight-saving transition are refused**, not guessed: a time the clocks skip does not exist, and one they repeat cannot be said unambiguously through AppleScript's wall-clock components. Sub-hour shifts (Lord Howe Island) are detected too.
- **`create_event` works to the minute.** A start carrying non-zero seconds is refused rather than quietly rounded.
- **Reminders: hashtags, recurrence rules and alarms are not surfaced.** They live in `ZREMCDOBJECT` behind numbered Core Data columns (`ZREMINDER3`, `ZREMINDER4`, …) whose names depend on the model version, and mapping them needs its own verification.
- **Reminders list folders are not reported.** Groups are excluded from `list_reminder_lists`, and a list's parent folder is not named, since no folder exists on the development store to verify the column against.
- **Reminders can only be created locally, not completed, edited or deleted.** Locally those change existing data and are a separate change; remote mode's EventKit tools already do all three. Creating needs an iCloud list, since the local-only accounts are not visible to AppleScript.
- **A Messages text search cannot use an index.** Matching happens after decoding `attributedBody`, so a text query scans (newest-first, early exit on the limit, ceiling 60,000 rows). `scanned`, `scanTruncated` and `exhausted` are reported on every call so a zero result is never mistaken for an exhausted archive.
- **Only the message string is decoded from `attributedBody`**, not its attribute runs — so mentions, link previews and formatting ranges are not surfaced. `payload_data` (rich links, app messages) is not parsed at all.
- **A fractional `message.date` would break paging rather than page wrongly.** The cursor carries the column verbatim and rejects a non-integer on the way back in. SQLite's INTEGER affinity means no value imagent writes can be one.
- **A dateless message (`date IS NULL`) is excluded from every date range** rather than being treated as the year 2001. It is still returned by an unbounded search and is reachable when paging. No such row exists on the development store, but the column permits one.
- **`item_type` 4 and 6 are not interpreted.** Nothing on the development store establishes what they mean, so they are reported as `chat event (item_type N)` rather than guessed at. Types 2007 and 4000 of `associated_message_type` are likewise left unmapped.
- **Messages has no write path.** No send, reply, tapback, or delete — not even behind a flag.
- **Notes is read-only.** No create, edit or delete. Locked notes are not decrypted; attachment payloads (the files under `Accounts/<uuid>/Media`, table and drawing contents) are not extracted, only named; hashtags and mentions are not surfaced beyond their attachment marker.
- **Notes smart folders are untested on real data.** None exists on the development store. They are listed with `smart: true` and a note count of 0, and their saved query is not evaluated.
- **Notes' Recently Deleted is recognised by `ZFOLDERTYPE = 1`**, verified by its name on the development store; other folder types are reported as `type N` rather than guessed at.

## Development

```sh
npm test        # 514 tests, synthetic fixtures only — never touches ~/Library/Mail, Calendar, Messages, Reminders or Notes
```

Tests build a synthetic envelope index, `.emlx` tree, `Calendar.sqlitedb`, `chat.db`, a set of Reminders stores and a `NoteStore.sqlite`. The Messages fixture writes **real typedstream blobs**, byte-for-byte in the layout read off a live store, because a fixture holding plain UTF-8 would pass against a completely wrong decoder. The Notes fixture follows the same rule with **real gzipped protobuf** note bodies, and numbers its entities and columns differently from the development store so a hard-coded `ZTITLE1` or `Z_ENT = 12` would fail. The decoder additionally has a known-answer check available on any real store: the rows carrying both `text` and `attributedBody` must decode to their own `text` column. The calendar write path is exercised against a stub standing in for `osascript`, which is what proves a quoted title reaches AppleScript as an argument rather than as source. Guards are verified in both directions: reverting a guard must fail the test covering it, and the containment tests carry a positive control so they cannot pass by rejecting everything.

## Status

**Stages 0–3 implemented and merged.** The live envelope index is never opened by SQLite. **Calendar read plus gated `create_event` implemented** (#40). **Messages read-only implemented**, including the `attributedBody` typedstream decoder that makes 96% of the archive searchable at all. **Reminders read plus gated `create_reminder` implemented** (#47, #49). **Mail body search implemented** (#28, #30). **Notes read-only implemented** (#65), including the note-body protobuf decoder. 514 tests passing.

Stage 4 (mail write verbs) and the remaining Stage 5 hardening are open — see the roadmap above and the repo issues.
