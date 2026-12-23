import { test } from "node:test";
import assert from "node:assert/strict";
import { nextBackoff } from "../dialout.js";

test("dial-out backoff caps at 30 s", () => {
  assert.equal(nextBackoff(0), 1000);
  assert.equal(nextBackoff(5), 30000);
  assert.equal(nextBackoff(10), 30000);
});
