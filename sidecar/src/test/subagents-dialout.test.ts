import { test } from "node:test";
import assert from "node:assert/strict";
import { SubagentManager } from "../subagents.js";
import { nextBackoff } from "../dialout.js";

test("subagents respect parallel limit and attribution", () => {
  const m = new SubagentManager({ maxParallel: 1, pauseMainAgent: false });
  const sub = m.spawn("s1", "do work");
  assert.ok(sub);
  assert.equal(m.spawn("s1", "second"), null);
  assert.match(m.attribute(sub!), /subagent/);
  m.complete(sub!.id, true);
  assert.ok(m.spawn("s1", "after complete"));
});

test("dial-out backoff caps at 30 s", () => {
  assert.equal(nextBackoff(0), 1000);
  assert.equal(nextBackoff(5), 30000);
  assert.equal(nextBackoff(10), 30000);
});
