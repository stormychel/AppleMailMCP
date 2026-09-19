//
//  stream-parse.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//
//  #36: get_message streams the .emlx through mailparser instead of buffering
//  the whole message and every decoded attachment. These pin down that the
//  streamed parse still reports what the buffered one did.
//

import assert from "node:assert/strict";
import { rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { buildEmlx, resolveBodyFile } from "../src/emlx.ts";
import { getMessage } from "../src/message.ts";
import { openSession } from "../src/session.ts";
import { createFixtureStore } from "./fixture.ts";

const fixture = createFixtureStore();
const session = openSession({ indexPath: fixture.indexPath, home: fixture.home });

// Message 17 has no body in the fixture; message 10 shows where its file goes.
const ID = 17;
const bodyPath = join(dirname(resolveBodyFile(fixture.store, 10, "imap://AAA-111/INBOX").path!), `${ID}.emlx`);

after(() => {
  session.close();
  rmSync(fixture.home, { recursive: true, force: true });
});

function withEmlx<T>(contents: Buffer, fn: () => Promise<T>): Promise<T> {
  writeFileSync(bodyPath, contents);
  return fn().finally(() => unlinkSync(bodyPath));
}

function mailWithAttachment(bytes: number): string {
  const payload = Buffer.alloc(bytes, 0xab).toString("base64").replace(/.{76}/g, "$&\r\n");
  return [
    "From: a@example.com",
    "Subject: Big one",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "See attached.",
    "--b",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="blob.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    payload,
    "--b--",
    "",
  ].join("\r\n");
}

describe("streamed message parse", () => {
  it("reports a large attachment's exact decoded size alongside the text", async () => {
    const size = 3 * 1024 * 1024 + 7;
    const message = await withEmlx(buildEmlx(mailWithAttachment(size)), () =>
      getMessage(session.index, session.store, ID),
    );
    assert.equal(message.bodyStatus, "full");
    assert.equal(message.body, "See attached.");
    assert.deepEqual(message.attachments, [
      { name: "blob.bin", size, contentType: "application/octet-stream" },
    ]);
  });

  it("sizes several attachments in order, an empty one included", async () => {
    const part = (name: string, bytes: number) =>
      [
        "--b",
        "Content-Type: application/octet-stream",
        `Content-Disposition: attachment; filename="${name}"`,
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.alloc(bytes, 0x5a).toString("base64"),
      ].join("\r\n");
    const mail = [
      "Subject: Several",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "Three files.",
      part("one.bin", 1000),
      part("empty.bin", 0),
      part("three.bin", 250000),
      "--b--",
      "",
    ].join("\r\n");
    const message = await withEmlx(buildEmlx(mail), () => getMessage(session.index, session.store, ID));
    assert.equal(message.body, "Three files.");
    assert.deepEqual(
      message.attachments.map((a) => [a.name, a.size]),
      [
        ["one.bin", 1000],
        ["empty.bin", 0],
        ["three.bin", 250000],
      ],
    );
  });

  it("stops at the declared length, never parsing Mail's plist trailer", async () => {
    const trailer = '<?xml version="1.0"?><plist><dict><key>flags</key><integer>8590195713</integer></dict></plist>';
    const message = await withEmlx(buildEmlx("Subject: x\r\n\r\nJust the body.", trailer), () =>
      getMessage(session.index, session.store, ID),
    );
    assert.equal(message.body, "Just the body.");
  });

  it("reads to the end of the file when the length line overstates it", async () => {
    const body = "Subject: x\r\n\r\nShort body.";
    const message = await withEmlx(Buffer.from(`${String(body.length + 5000).padEnd(10)}\n${body}`), () =>
      getMessage(session.index, session.store, ID),
    );
    assert.equal(message.body, "Short body.");
  });
});
