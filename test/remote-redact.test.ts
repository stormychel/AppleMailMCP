//
//  remote-redact.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";

import { redact, redactToolResult } from "../src/remote/redact.ts";

test("masks a code after its keyword", () => {
  const r = redact("Your verification code is 482913.");
  assert.equal(r.text, "Your verification code is [code removed].");
  assert.equal(r.counts.otp, 1);
});

test("masks a code before its keyword", () => {
  const r = redact("G-482913 is your Google verification code");
  assert.ok(!r.text.includes("482913"));
});

test("masks a split code and Dutch wording", () => {
  assert.ok(!redact("Je inlogcode: 482 913").text.includes("482"));
  assert.ok(!redact("Uw verificatiecode is 7731").text.includes("7731"));
});

test("leaves ordinary numbers alone", () => {
  const s = "Invoice for €420, due 2026-09-26, 3 items, order 88213 shipped.";
  assert.equal(redact(s).text, s);
});

test("masks credential links and keeps plain ones", () => {
  const r = redact(
    "Reset here https://example.com/reset?t=abc and read https://example.com/blog/post",
  );
  assert.ok(r.text.includes("[link removed]"));
  assert.ok(r.text.includes("https://example.com/blog/post"));
  assert.equal(r.counts.link, 1);
});

test("masks links carrying an opaque token", () => {
  const r = redact("https://x.io/l/Zk3q9v0aLmP2rT8sW1yB6nC4dE7f");
  assert.equal(r.text, "[link removed]");
});

test("masks IBANs that pass the country length and mod-97", () => {
  const r = redact("Pay to BE68 5390 0754 7034 please");
  assert.equal(r.text, "Pay to [IBAN removed] please");
  assert.equal(r.counts.iban, 1);
  assert.equal(redact("NL91 ABNA 0417 1643 00").text, "[IBAN removed]");
  assert.equal(redact("BE68539007547034").text, "[IBAN removed]");
});

test("does not mask a bad IBAN checksum or a short lookalike", () => {
  const bad = "Pay to BE00 5390 0754 7034 please";
  assert.equal(redact(bad).text, bad);
  assert.equal(redact(bad).counts.iban, 0);
  const short = "ref BE68B6B191C8";
  assert.equal(redact(short).text, short);
});

test("does not redact inside UUID-shaped strings", () => {
  const id = "D058B6B1-B778-48BD-91C8-BE68B6B191C8";
  assert.equal(redact(id).text, id);
  assert.equal(redact(id).counts.iban, 0);
  const mixed = `Pay to BE68 5390 0754 7034 id ${id}`;
  const r = redact(mixed);
  assert.equal(r.text, `Pay to [IBAN removed] id ${id}`);
  assert.equal(r.counts.iban, 1);
  const lower = "d058b6b1-b778-48bd-91c8-be68b6b191c8";
  assert.equal(redact(lower).text, lower);
});

test("masks Luhn-valid card numbers only", () => {
  assert.equal(redact("card 4111 1111 1111 1111").text, "card [card number removed]");
  const notCard = "tracking 1234 5678 9012 3456";
  assert.equal(redact(notCard).text, notCard);
});

test("redacts text inside a tool result and leaves blobs alone", () => {
  const blob = "4111111111111111-not-a-text-field";
  const filtered = redactToolResult({
    content: [
      { type: "text", text: "Your verification code is 482913." },
      { type: "image", data: blob, mimeType: "image/png" },
      { type: "resource", resource: { text: "IBAN BE68 5390 0754 7034", blob } },
    ],
    structuredContent: { note: "code 110294 is the login code" },
  });
  const text = JSON.stringify(filtered.result);
  assert.equal(text.includes("482913"), false);
  assert.equal(text.includes("BE68"), false);
  assert.equal(text.includes(blob), true);
  assert.ok(filtered.counts.otp >= 1);
  assert.equal(filtered.counts.iban, 1);
});
