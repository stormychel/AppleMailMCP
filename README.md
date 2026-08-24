# AppleMailMCP

An MCP server giving Claude Code read — and eventually write — access to Apple Mail on macOS.

Built in stages. **Stage 1 is a local read-only search over Mail's SQLite envelope index**, because that solves the immediate problem (*"did Apple ever reply about X?"*) in milliseconds with no daemon, no Mail.app dependency, and no write risk. Later stages add body retrieval, MCP packaging, and finally send/reply/organise via AppleScript.

The target is a full implementation. Stage 1 is the wedge, not the ceiling.

---

## Why not just use an existing one

Several Apple Mail MCP servers already exist ([macos-mail-mcp](https://github.com/marius-cetanas/macos-mail-mcp), [jayvee6/apple-mail-mcp](https://github.com/jayvee6/apple-mail-mcp), [LionSR/mcp-apple](https://github.com/LionSR/mcp-apple), [sweetrb/apple-mail-mcp](https://github.com/sweetrb/apple-mail-mcp), [falconbradley/claude-connector-apple-mail](https://github.com/falconbradley/claude-connector-apple-mail)). All of them drive Mail.app through AppleScript or JXA.

That's the slow path. Mail's `whose` filters degrade badly on large mailboxes, Mail.app has to be running, and every call eats a TCC Automation round-trip. For *search* — the dominant operation — reading the index directly is orders of magnitude faster and works headless.

None of them have been audited here. This is a category where you hand a server your entire mail archive, so we build it ourselves and keep write access behind an explicit gate.

---

## Verified groundwork

Everything below was confirmed on this machine (macOS 26.6 / Darwin 25.6.0) on 2026-08-13, not assumed from documentation.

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
- [x] Open the index with `immutable=1`
- [x] `search` — filter by sender, recipient, subject substring, date range, mailbox, read/flagged, `deleted = 0` by default
- [x] `list-mailboxes`, `list-accounts` (parse account UUIDs out of `mailboxes.url`)
- [x] Return structured rows: id, date, from, to, subject, mailbox, has-attachments, body-availability
- [x] Output JSON; convert epochs to ISO-8601
- [x] Bound every query with `LIMIT`, default ~50

### Stage 2 — body retrieval

- [x] Implement the ROWID → path derivation above, with the `.partial` fallback
- [x] Parse `.emlx`: strip the length prefix, MIME-parse, prefer `text/plain`, fall back to HTML→text
- [x] Return `bodyStatus: "full" | "partial" | "unavailable"` — never silently truncate
- [x] Handle multipart, quoted-printable, base64, non-UTF-8 charsets
- [x] List attachment names/sizes without extracting by default
- [x] Thread reconstruction via `conversation_id`

### Stage 3 — MCP server

- [x] TypeScript on the official `@modelcontextprotocol/sdk`, stdio transport (Node 26 is present; Python is the fallback if the SQLite/MIME story gets easier there)
- [x] Tools: `search_mail`, `get_message`, `get_thread`, `list_mailboxes`, `list_accounts`
- [x] Every tool read-only; no write verbs exist in this stage
- [x] Token discipline — cap result counts, truncate bodies with an explicit continuation, never return a whole mailbox
- [x] Register in `~/.claude/settings.json`; document the Full Disk Access requirement
- [x] Graceful failure when the index is missing, locked, or a schema version we don't know

### Stage 4 — write operations (gated)

This is where blast radius appears. Nothing here ships until Stages 1–3 are solid.

- [ ] AppleScript/JXA bridge via `osascript` — this half cannot use the SQLite path
- [ ] `send_mail`, `reply`, `create_draft`, `flag`, `mark_read`, `move_to_mailbox`
- [ ] **Draft-first default**: compose creates a draft; actually sending is a separate, explicitly-confirmed call
- [ ] Config switch defaulting to read-only, so the write tools aren't even registered unless enabled
- [ ] Handle Mail.app not running, and the first-run TCC Automation prompt

### Stage 5 — hardening

- [ ] Schema-version detection with a clear error on unknown `V*` (Apple has bumped this before and will again)
- [ ] Test fixtures — a synthetic index + `.emlx` tree, so tests don't depend on real mail
- [ ] Benchmarks: index search vs. the AppleScript equivalent
- [ ] Optional Spotlight (`mdfind`) backend for full-text, which the index doesn't cover
- [ ] Packaging + install docs

---

## Design rules

**Read-only until proven.** Stages 1–3 physically cannot mutate mail. Write verbs arrive in Stage 4 behind a config flag that defaults off.

**Never write to the envelope index.** `immutable=1`, always. Mail.app owns that file; a stray write corrupts the user's mail database. If locking ever becomes a problem, copy the file — don't drop the flag.

**The local store is not the whole mailbox.** It contains what's synced to this Mac. A zero-result search means "not found locally," and the tool must say so in those words — an over-confident "no such email" is exactly the failure that motivated this project.

**Privacy is the point of building it ourselves.** Mail contents stay local; nothing is sent anywhere except into the model context the user already asked for. No telemetry, no cloud, no third-party dependency that reads the store.

**Fail loudly on version drift.** When the schema changes, error out with the detected version. Never guess at column meanings.

---

## Open questions

- Is Spotlight's mail index a better full-text backend than parsing `.emlx` on demand?
- Should Stage 4 use MailKit for real-time new-mail events instead of polling?

---

## CLI

```
node src/cli.ts search --from apple.com --subject entitlement
node src/cli.ts get --id 118989
node src/cli.ts thread --id 118989
node src/cli.ts list-accounts
node src/cli.ts mcp
```

`--index` points at a fixture. Without it the live store is APFS-cloned first; SQLite never opens `~/Library/Mail`.

## Claude Code / MCP

Project registration lives in `.mcp.json`. Claude Code also reads `mcpServers` from `~/.claude.json`. Add:

```json
"applemail": {
  "command": "node",
  "args": ["/Users/michelstorms/Source/AppleMailMCP/src/server.ts"]
}
```

**Full Disk Access is required.** The envelope index and `.emlx` files live under `~/Library/Mail`. Grant FDA to the terminal, Node, or the Claude/Grok host process (System Settings → Privacy & Security → Full Disk Access). Without it, open fails with a permission error rather than an empty mailbox.

Tools are read-only. There are no send/reply/flag/move verbs in this stage.

## Status

Stages 0–3 implemented. Live envelope index is never opened by SQLite — it is cloned to a temp snapshot first. Tests use a synthetic fixture + `.emlx` tree and do not touch `~/Library/Mail`.
