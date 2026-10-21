//
//  html.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { htmlToText } from "../src/html.ts";

/** The regex version htmlToText replaced, kept here as the behaviour to match. */
function reference(html: string): string {
  const entities: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (match, token: string) => {
      const named = entities[token.toLowerCase()];
      if (named !== undefined) return named;
      const code = /^#x/i.test(token) ? parseInt(token.slice(2), 16) : Number(token.slice(1));
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
      return String.fromCodePoint(code);
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

describe("htmlToText", () => {
  it("matches the regex version it replaced on random markup", () => {
    // Small alphabet, so tags, blocks, unclosed brackets and entities collide often.
    const pieces = ["<", ">", "<>", "<b>", "</p>", "<br/>", "<script>", "</script>", "<STYLE>", "</style>",
      "&amp;", "&lt;", "&#65;", "&", " ", "\t", "\n", "a", "x y", "</LI>", "<h2>", "</h3>",
      // Characters whose lowercase is longer or different, so offsets cannot drift.
      "İ", "é", "ß", "Ω"];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
    for (let round = 0; round < 5000; round++) {
      let input = "";
      const length = next() % 24;
      for (let i = 0; i < length; i++) input += pieces[next() % pieces.length];
      assert.equal(htmlToText(input), reference(input), JSON.stringify(input));
    }
  });

  it("keeps text after a block whose content changes length when lowercased", () => {
    assert.equal(htmlToText("<script>İ</script>visible"), "visible");
    assert.equal(htmlToText("İİİ<style>x</style>after"), "İİİafter");
  });

  it("stays fast on input built to make the old regexes backtrack", () => {
    // Each of these took seconds with the regex version (#72 review): a run of
    // unclosed '<', of unclosed <script, and of blanks with no newline after them.
    for (const hostile of ["<".repeat(200_000), "<script ".repeat(40_000), " ".repeat(400_000) + "x", "<a".repeat(100_000)]) {
      const started = performance.now();
      htmlToText(hostile);
      const ms = performance.now() - started;
      assert.ok(ms < 500, `${JSON.stringify(hostile.slice(0, 12))}… took ${ms.toFixed(0)} ms`);
    }
  });
});
