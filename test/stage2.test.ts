//
//  stage2.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, describe, it } from "node:test";
import { rowIdDataSubpath } from "../src/emlx.ts";
import { htmlToText } from "../src/html.ts";
import { getMessage, getThread } from "../src/message.ts";
import { search } from "../src/search.ts";
import { openSession } from "../src/session.ts";
import { createFixtureStore } from "./fixture.ts";

const fixture = createFixtureStore();
const session = openSession({ indexPath: fixture.indexPath, home: fixture.home });

after(() => {
  session.close();
  rmSync(fixture.home, { recursive: true, force: true });
});

describe("ROWID path derivation", () => {
  it("drops the last 3 digits and reverses the rest, including an empty stem", () => {
    assert.equal(rowIdDataSubpath(121906).replaceAll("\\", "/"), "Data/1/2/1/Messages");
    assert.equal(rowIdDataSubpath(78279).replaceAll("\\", "/"), "Data/8/7/Messages");
    assert.equal(rowIdDataSubpath(62).replaceAll("\\", "/"), "Data/Messages");
    assert.equal(rowIdDataSubpath(10).replaceAll("\\", "/"), "Data/Messages");
  });
});

describe("body retrieval", () => {
  it("prefers .emlx and reports full", async () => {
    const message = await getMessage(session.index, session.store, 10);
    assert.equal(message.bodyStatus, "full");
    assert.match(message.body ?? "", /Critical Alerts entitlement/);
    assert.equal(message.bodyTruncated, false);
  });

  it("falls back to .partial.emlx and never calls it full", async () => {
    const message = await getMessage(session.index, session.store, 11);
    assert.equal(message.bodyStatus, "partial");
    assert.match(message.body ?? "", /See you at noon/);
    assert.equal(message["body-availability"], "partial");
  });

  it("returns unavailable when no emlx exists", async () => {
    const message = await getMessage(session.index, session.store, 17);
    assert.equal(message.bodyStatus, "unavailable");
    assert.equal(message.body, null);
  });

  it("prefers text/plain in multipart and lists attachments without extracting files", async () => {
    const message = await getMessage(session.index, session.store, 14);
    assert.equal(message.bodyStatus, "full");
    assert.match(message.body ?? "", /Invoice attached/);
    assert.equal((message.body ?? "").includes("<p>"), false);
    assert.equal(message.attachments.length, 1);
    assert.equal(message.attachments[0].name, "form.pdf");
    assert.ok((message.attachments[0].size ?? 0) > 0);
    assert.match(message.attachments[0].contentType ?? "", /pdf/);
  });

  it("decodes quoted-printable iso-8859-1 and base64 utf-8", async () => {
    const cafe = await getMessage(session.index, session.store, 15);
    assert.match(cafe.body ?? "", /café au lait/i);
    const hello = await getMessage(session.index, session.store, 16);
    assert.equal((hello.body ?? "").trim(), "こんにちは");
  });

  it("truncates bodies with an explicit continuation", async () => {
    const message = await getMessage(session.index, session.store, 10, { maxBodyChars: 12 });
    assert.equal(message.bodyTruncated, true);
    assert.equal(message.nextOffset, 12);
    assert.equal((message.body ?? "").length, 12);
    const rest = await getMessage(session.index, session.store, 10, { offset: 12, maxBodyChars: 1000 });
    assert.equal((message.body ?? "") + (rest.body ?? ""), (await getMessage(session.index, session.store, 10)).body);
  });
});

describe("threads", () => {
  it("reconstructs a conversation via conversation_id", () => {
    const thread = getThread(session.index, session.store, 10);
    assert.equal(thread.conversationId, 99);
    assert.equal(thread.count, 2);
    assert.deepEqual(thread.messages.map((row) => row.id).sort((a, b) => a - b), [10, 13]);
  });
});

describe("search body-availability", () => {
  it("stats .emlx vs .partial without opening the live Mail store", () => {
    const full = search(session.index, { id: 10 }, { store: session.store });
    assert.equal(full.messages[0]["body-availability"], "full");
    const partial = search(session.index, { id: 11 }, { store: session.store });
    assert.equal(partial.messages[0]["body-availability"], "partial");
    const missing = search(session.index, { id: 17 }, { store: session.store });
    assert.equal(missing.messages[0]["body-availability"], "unavailable");
  });
});

describe("html to text", () => {
  it("strips tags and keeps text", () => {
    assert.equal(htmlToText("<p>See you at <b>noon</b>.</p>"), "See you at noon.");
  });
});
