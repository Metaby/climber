import { test } from "node:test";
import assert from "node:assert/strict";
import { APPROVAL_TTL_MS, isApprovalExpired, type Approval } from "../index.js";

test("approval expires after 5 minutes from creation", () => {
  const approval: Approval = {
    id: "a1", kind: "shell", contentHash: "abc",
    sessionId: "s1" as never, createdAtMs: 1_000_000, decided: false,
  };
  assert.equal(isApprovalExpired(approval, 1_000_000 + APPROVAL_TTL_MS), false);
  assert.equal(isApprovalExpired(approval, 1_000_000 + APPROVAL_TTL_MS + 1), true);
});
