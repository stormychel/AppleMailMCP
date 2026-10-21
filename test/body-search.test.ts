//
//  body-search.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 15/10/2026.
//
//  #28, #30: search_mail's `body` parameter. Spotlight cannot see Mail's
//  index, so bodies are read from the .emlx files after the envelope index has
//  narrowed the candidates — a bounded scan that must say how far it got.
//

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BODY_SCAN_MAX_BYTES, fold, searchBodies, searchMail, type BodySearchQuery, type BodySearchResult } from "../src/body-search.ts";
import { buildEmlx, resolveBodyFile } from "../src/emlx.ts";
import { NOT_FOUND_LOCALLY } from "../src/format.ts";
import { createMailServer } from "../src/server.ts";
import { openSession } from "../src/session.ts";
import { createFixtureStore } from "./fixture.ts";

const fixture = createFixtureStore();
const session = openSession({ indexPath: fixture.indexPath, home: fixture.home });
const store = session.store;

// Message 17 is indexed but has no body file; message 10 shows where one goes.
const GHOST = 17;
const ghostPath = join(dirname(resolveBodyFile(fixture.store, 10, "imap://AAA-111/INBOX").path!), `${GHOST}.emlx`);

// Live, newest first: 17 (no body), 16 base64, 15 QP, 14 multipart,
// 11 HTML-only partial, 13 plain, 10 plain. 12 is deleted and has no body.
const LIVE = 7;

after(() => {
  session.close();
  rmSync(fixture.home, { recursive: true, force: true });
});

function find(body: string, extra: BodySearchQuery = {}, options: { maxScan?: number; timeBudgetMs?: number } = {}) {
  return searchBodies(session.index, { body, ...extra }, { store, ...options });
}

function ids(result: BodySearchResult): number[] {
  return result.messages.map((message) => message.id);
}

async function withGhostBody<T>(contents: Buffer, fn: () => Promise<T>): Promise<T> {
  writeFileSync(ghostPath, contents);
  try {
    return await fn();
  } finally {
    unlinkSync(ghostPath);
  }
}

describe("body search: matching", () => {
  it("finds a phrase across a hard line wrap, tab or non-breaking space", () => {
    assert.ok(fold("your tracking\r\nnumber is 123").includes(fold("Tracking number")));
    assert.ok(fold("tracking\t\u00a0 number").includes(fold("tracking number")));
  });

  it("lowercases before normalising, so the result is NFC", () => {
    const folded = fold("\u0130stanbul");
    assert.equal(folded, folded.normalize("NFC"));
    assert.equal(fold("Cafe\u0301"), fold("caf\u00e9"));
  });
});

describe("body search: decoded text", () => {
  it("matches a plain-text body, case-insensitively", async () => {
    const result = await find("CRITICAL alerts");
    assert.deepEqual(ids(result), [10]);
    assert.equal(result.messages[0]["body-availability"], "full");
  });

  it("matches an HTML-only body as text, not as markup", async () => {
    const result = await find("at noon");
    assert.deepEqual(ids(result), [11]);
    assert.equal(result.messages[0]["body-availability"], "partial");
    assert.equal((await find("<b>")).count, 0);
  });

  it("matches a quoted-printable body after decoding, in either Unicode form", async () => {
    assert.deepEqual(ids(await find("café au")), [15]);
    assert.deepEqual(ids(await find("café au")), [15]);
    // The raw transfer encoding is not what is searched.
    assert.equal((await find("caf=E9")).count, 0);
  });

  it("matches a base64 body after decoding", async () => {
    assert.deepEqual(ids(await find("こんにちは")), [16]);
  });

  it("matches the text part of a multipart message", async () => {
    assert.deepEqual(ids(await find("invoice attached")), [14]);
  });
});

describe("body search: with the polling cursor", () => {
  it("refuses body together with afterId instead of returning no cursor", async () => {
    await assert.rejects(
      () => searchMail(session.index, { body: "entitlement", afterId: 1 }, { store }),
      /body and afterId cannot be combined/,
    );
    // afterId alone is the plain index search, cursor and all.
    const polled = await searchMail(session.index, { afterId: 1 }, { store });
    assert.ok("nextAfterId" in polled);
  });
});

describe("body search: honest accounting", () => {
  it("examines every candidate and says so when nothing stopped it", async () => {
    const result = await find("critical alerts");
    assert.equal(result.scanned, LIVE);
    assert.equal(result.exhausted, true);
    assert.equal(result.scanTruncated, false);
    assert.equal(result.truncatedBy, null);
  });

  it("counts a message with no local body as unavailable, not as a non-match", async () => {
    const result = await find("critical alerts");
    assert.equal(result.bodyUnavailable, 1);
    assert.match(result.note, /1 had no readable body on this Mac/);
  });

  it("searches a .partial.emlx's text and counts it as partial", async () => {
    const result = await find("critical alerts");
    assert.equal(result.bodyPartial, 1);
    assert.match(result.note, /1 were partial downloads, text without attachments; their text was searched/);
  });

  it("counts a deleted candidate with no body when deleted mail is included", async () => {
    const result = await find("critical alerts", { includeDeleted: true });
    assert.equal(result.scanned, LIVE + 1);
    assert.equal(result.bodyUnavailable, 2);
  });

  it("counts every candidate as unavailable when there is no store to read", async () => {
    const result = await searchBodies(session.index, { body: "critical" }, { store: null });
    assert.equal(result.count, 0);
    assert.equal(result.bodyUnavailable, LIVE);
    assert.match(result.note, /^not found locally\. .*7 had no readable body/);
  });

  it("reads the body only through the containment-checked path", async () => {
    // A body file symlinked out of the account directory is unavailable to
    // get_message, and must be just as unavailable to a scan.
    const outside = mkdtempSync(join(tmpdir(), "applemailmcp-outside-"));
    const target = join(outside, "planted.emlx");
    writeFileSync(target, buildEmlx("From: x@example.com\r\nSubject: x\r\n\r\nplanted secret phrase\r\n"));
    symlinkSync(target, ghostPath);
    try {
      const result = await find("planted secret");
      assert.equal(result.count, 0);
      assert.equal(result.bodyUnavailable, 1);
    } finally {
      unlinkSync(ghostPath);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("fails on a permission error rather than folding it into the count", async () => {
    await withGhostBody(buildEmlx("From: x@example.com\r\n\r\nlocked\r\n"), async () => {
      chmodSync(ghostPath, 0o000);
      try {
        await assert.rejects(find("locked"), /EACCES/);
      } finally {
        chmodSync(ghostPath, 0o644);
      }
    });
  });

  it("searches only the first part of a very large message and says so", async () => {
    const text = "Contract signed, see attached.";
    const payload = Buffer.alloc(BODY_SCAN_MAX_BYTES, 0xab).toString("base64").replace(/.{76}/g, "$&\r\n");
    const mail = [
      "From: a@example.com",
      "Subject: Big one",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain; charset=utf-8",
      "",
      text,
      "--b",
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="blob.bin"',
      "Content-Transfer-Encoding: base64",
      "",
      payload,
      "--b--",
      "",
    ].join("\r\n");
    await withGhostBody(buildEmlx(mail), async () => {
      const result = await find("contract signed");
      assert.deepEqual(ids(result), [GHOST]);
      assert.equal(result.bodyClipped, 1);
      assert.match(result.note, /1 were larger than 2 MB and were searched in their first 2 MB only/);
    });
  });
});

describe("body search: bounds", () => {
  it("stops at the limit, newest first, and does not claim to be exhaustive", async () => {
    // "e" is in 14, 11, 13 and 10; the two newest are wanted.
    const result = await find("e", { limit: 2 });
    assert.deepEqual(ids(result), [14, 11]);
    assert.equal(result.scanned, 5);
    assert.equal(result.exhausted, false);
    assert.equal(result.scanTruncated, false);
    assert.match(result.note, /stopped at the limit/);
  });

  it("reports a capped scan, so an empty answer is not mistaken for a complete one", async () => {
    // Message 10 is the oldest, past a cap of three.
    const result = await find("critical alerts", {}, { maxScan: 3 });
    assert.equal(result.count, 0);
    assert.equal(result.scanned, 3);
    assert.equal(result.scanTruncated, true);
    assert.equal(result.truncatedBy, "maxScan");
    assert.equal(result.exhausted, false);
    assert.ok(result.note.startsWith(`${NOT_FOUND_LOCALLY}.`));
    assert.match(result.note, /Scanned only the newest 3 messages: the scan stops at 3/);
  });

  it("is exhaustive when the candidates run out exactly at the cap", async () => {
    const result = await find("critical alerts", {}, { maxScan: LIVE });
    assert.deepEqual(ids(result), [10]);
    assert.equal(result.scanTruncated, false);
    assert.equal(result.exhausted, true);
  });

  it("stops at the time budget and says which bound it hit", async () => {
    const result = await find("critical alerts", {}, { timeBudgetMs: 0 });
    assert.ok(result.scanned >= 1 && result.scanned < LIVE);
    assert.equal(result.truncatedBy, "timeBudget");
    assert.equal(result.exhausted, false);
    assert.match(result.note, /time budget ran out/);
  });

  it("keeps the not-found wording on an exhaustive zero-result scan, with the count", async () => {
    const result = await find("nothing like this anywhere");
    assert.equal(result.count, 0);
    assert.equal(result.exhausted, true);
    assert.equal(result.note.split(".")[0], NOT_FOUND_LOCALLY);
    assert.match(result.note, /Scanned the bodies of all 7 messages/);
  });
});

describe("body search: index filters narrow the candidates", () => {
  it("combines with a sender filter", async () => {
    assert.deepEqual(ids(await find("noon", { sender: "friend@" })), [11]);
    const none = await find("noon", { sender: "developer@" });
    assert.equal(none.count, 0);
    // Only the developer's two live messages were read.
    assert.equal(none.scanned, 2);
    assert.equal(none.exhausted, true);
  });

  it("combines with subject and date filters", async () => {
    assert.deepEqual(ids(await find("confirmed", { subject: "Re:" })), [13]);
    assert.equal((await find("confirmed", { after: 1700001000 })).count, 0);
    const before = await find("e", { before: 1700000300 });
    assert.deepEqual(ids(before), [13, 10]);
    assert.equal(before.scanned, 2);
  });

  it("combines with read and flag filters", async () => {
    assert.deepEqual(ids(await find("critical", { flagged: true })), [10]);
    assert.deepEqual(ids(await find("noon", { read: false })), []);
    assert.deepEqual(ids(await find("granted", { read: false })), [10]);
  });
});

describe("searchMail and search_mail", () => {
  it("leaves a search without body as the plain index search", async () => {
    const result = await searchMail(session.index, { sender: "friend@" }, { store });
    assert.equal("scanned" in result, false);
    assert.equal(result.count, 4);
  });

  it("treats an empty body as no body filter", async () => {
    const result = await searchMail(session.index, { body: "  ", sender: "friend@" }, { store });
    assert.equal("scanned" in result, false);
  });

  it("takes body through the MCP tool", async () => {
    const server = createMailServer(() => openSession({ indexPath: fixture.indexPath, home: fixture.home }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "body-search-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const result = (await client.callTool({
        name: "search_mail",
        arguments: { body: "こんにちは", from: "friend" },
      })) as { isError?: boolean; content: { text: string }[] };
      assert.notEqual(result.isError, true);
      const payload = JSON.parse(result.content[0].text);
      assert.deepEqual(payload.messages.map((m: { id: number }) => m.id), [16]);
      assert.equal(payload.exhausted, true);
      assert.equal(typeof payload.scanned, "number");
    } finally {
      await client.close();
    }
  });
});
