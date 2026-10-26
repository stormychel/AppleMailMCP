//
//  remote-ratelimit.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";

import { Slots, TokenBucket } from "../src/remote/ratelimit.ts";

test("burst is enforced and refills over time", () => {
  let now = 1_000_000;
  const bucket = new TokenBucket(60, 2, () => now);
  assert.equal(bucket.take().ok, true);
  assert.equal(bucket.take().ok, true);
  const denied = bucket.take();
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.ok(denied.retryAfterSec >= 1);
  now += 60_000;
  assert.equal(bucket.take().ok, true);
});

test("concurrency slots reject when full and release", () => {
  const slots = new Slots(1);
  assert.equal(slots.tryAcquire(), true);
  assert.equal(slots.tryAcquire(), false);
  slots.release();
  assert.equal(slots.tryAcquire(), true);
});
