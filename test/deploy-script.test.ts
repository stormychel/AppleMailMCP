//
//  deploy-script.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//
//  Regression for #51: the MCP smoke check in deploy.sh is JavaScript inside a
//  single-quoted `node -e '…'`, so one apostrophe in it — a comment was enough —
//  ends the bash string early and every deploy fails with a truncated script.
//  `bash -n` cannot see this and nothing else runs that block before a deploy.
//

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const script = readFileSync(new URL("../scripts/deploy.sh", import.meta.url), "utf8");

function smokeBlock(): string {
  const opener = "node --input-type=module -e '";
  const start = script.indexOf(opener);
  assert.notEqual(start, -1, "smoke-check opener not found in deploy.sh");
  // The block closes at the first line that begins with a quote and `)`.
  const end = script.indexOf("\n' )", start);
  assert.notEqual(end, -1, "smoke-check closer not found in deploy.sh");
  return script.slice(start + opener.length, end);
}

describe("deploy.sh smoke check", () => {
  it("contains no single quote inside its single-quoted JavaScript", () => {
    const lines = smokeBlock()
      .split("\n")
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => line.includes("'"));
    assert.deepEqual(
      lines.map(({ line }) => line.trim()),
      [],
      "a single quote here ends the bash string early; use double quotes or reword",
    );
  });

  it("names every server it ships", () => {
    const block = smokeBlock();
    for (const label of ["applemail", "applecalendar", "applemessages", "applereminders", "applenotes", "applebeeper"]) {
      assert.ok(block.includes(`label: "${label}"`), `${label} missing from the smoke check`);
    }
  });
});
