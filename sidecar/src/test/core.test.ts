import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NdjsonDecoder, encodeMessage } from "../ndjson.js";
import { FileTools, FileConflictError, SandboxError } from "../tools.js";
import { loadContext } from "../context.js";
import { Journal } from "../journal.js";
import { TimersAndStatus } from "../timers.js";

test("NDJSON decoder splits frames across chunks", () => {
  const d = new NdjsonDecoder();
  assert.deepEqual(d.push('{"a":1}\n{"b":'), [{ a: 1 }]);
  assert.deepEqual(d.push('2}\n'), [{ b: 2 }]);
  assert.equal(encodeMessage({ x: 1 }), '{"x":1}\n');
});

test("write guard rejects edits after external change", () => {
  const dir = mkdtempSync(join(tmpdir(), "climber-wg-"));
  writeFileSync(join(dir, "a.txt"), "hello");
  const tools = new FileTools(dir);
  tools.read("a.txt");
  writeFileSync(join(dir, "a.txt"), "changed externally");
  assert.throws(() => tools.applyEdit("a.txt", "hello", "bye"), FileConflictError);
  // Re-read + retry succeeds.
  tools.read("a.txt");
  tools.applyEdit("a.txt", "changed externally", "bye");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "bye");
});

test("sandbox blocks absolute paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "climber-sb-"));
  const tools = new FileTools(dir);
  assert.throws(() => tools.read("C:\\Windows\\win.ini"), SandboxError);
});

test("context: workspace BELAY overrides user, legacy detected", () => {
  const ws = mkdtempSync(join(tmpdir(), "climber-ctx-"));
  const home = mkdtempSync(join(tmpdir(), "climber-home-"));
  mkdirSync(join(home, ".climber"), { recursive: true });
  mkdirSync(join(ws, ".climber"), { recursive: true });
  writeFileSync(join(home, ".climber", "BELAY.md"), "user rules");
  writeFileSync(join(ws, "BELAY.md"), "workspace rules");
  writeFileSync(join(ws, ".climber", "notes.md"), "extra");
  writeFileSync(join(ws, "AGENTS.md"), "legacy");
  const ctx = loadContext(ws, home);
  assert.equal(ctx.user, "user rules");
  assert.equal(ctx.workspace, "workspace rules");
  assert.equal(ctx.climberFiles[0]?.name, "notes.md");
  assert.deepEqual(ctx.legacyFiles, ["AGENTS.md"]);
});

test("journal checkpoint is the resume point", () => {
  const dir = mkdtempSync(join(tmpdir(), "climber-j-"));
  const j = new Journal(join(dir, "journal.jsonl"));
  j.checkpoint("s1", "read");
  j.checkpoint("s1", "edit");
  assert.equal(j.lastCheckpoint("s1")?.beforeTool, "edit");
  assert.equal(j.lastCheckpoint("other"), null);
});

test("timers queue while paused and deliver on resume", () => {
  const t = new TimersAndStatus();
  const w = t.createWatcher("s1", "timer", "5m");
  t.pause("s1");
  assert.equal(t.fire(w.id), null);
  assert.equal(t.resume("s1").length, 1);
});
