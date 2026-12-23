import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../journal.js";
import { FileTools, SandboxError } from "../tools.js";

test("negative: journal resume survives a fresh Journal instance (crash)", () => {
  const dir = mkdtempSync(join(tmpdir(), "climber-neg-"));
  const file = join(dir, "journal.jsonl");
  new Journal(file).checkpoint("s1", "edit");
  // Simulate restart: new instance over the same file.
  assert.equal(new Journal(file).lastCheckpoint("s1")?.beforeTool, "edit");
});

test("negative: workspace escape via .. is blocked", () => {
  const dir = mkdtempSync(join(tmpdir(), "climber-neg2-"));
  const tools = new FileTools(dir);
  assert.throws(() => tools.read("../outside.txt"), SandboxError);
});
