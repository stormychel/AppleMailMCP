//
//  node-check.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 22/11/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeSupported } from "../src/node-check.ts";

test("nodeSupported matches the engines range", () => {
  for (const v of ["22.23.5", "24.11.0", "25.0.0", "20.0.0", "garbage"]) assert.equal(nodeSupported(v), false, v);
  for (const v of ["24.12.0", "v24.13.1", "25.1.0", "26.0.0"]) assert.equal(nodeSupported(v), true, v);
});
