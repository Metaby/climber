import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSidecar } from "../server.js";
import type { SessionEvent } from "../agent.js";
import type { ChatMessage, Llm, StreamHandlers } from "../llm.js";
import { MARK, readingWhat } from "../reading.js";

const text = (tokens: number) => "x".repeat(Math.round(tokens * 3.5));
const progress = (toRead: number, cached = 20_000) => ({ total: cached + toRead, cached, processed: cached, ms: 0 });

/** A conversation whose last reply made these calls, with results of so many tokens. */
function after(...calls: [name: string, args: object, tokens: number][]): ChatMessage[] {
  return [
    { role: "system", content: text(5000) }, { role: "user", content: text(15_000) },
    { role: "assistant", content: null, tool_calls: calls.map(([name, args], i) => ({ id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) },
    ...calls.map(([, , tokens], i): ChatMessage => ({ role: "tool", tool_call_id: `c${i}`, content: text(tokens) })),
  ];
}
const user = (content: string): ChatMessage[] => [...after(), { role: "user", content }];

test("reading: names the new part of the request", () => {
  assert.equal(readingWhat(after(["read_file", { path: "sidecar/src/agent.ts" }, 8000]), progress(8100)), "agent.ts");
  assert.equal(readingWhat(after(["read_file", { path: "C:\\work\\a.ts" }, 8000]), progress(8100)), "a.ts");
  assert.equal(readingWhat(after(["read_file", { path: "a.ts" }, 3000], ["read_file", { path: "b.ts" }, 3000]), progress(6200)), "2 files");
  assert.equal(readingWhat(after(["read_file", { path: "a.ts" }, 3000], ["read_file", { path: "a.ts", offset: 2001 }, 3000]), progress(6200)), "a.ts", "two parts of one file");
  assert.equal(readingWhat(after(["run_shell", { command: "npm test" }, 4000]), progress(4100)), "the command output");
  assert.equal(readingWhat(after(["mcp_thing", {}, 4000]), progress(4100)), "the tool result");
  assert.equal(readingWhat(user(text(3000)), progress(3100)), "your message");
});

test("reading: tokens are estimates, so a dense file is still named", () => {
  assert.equal(readingWhat(after(["read_file", { path: "data.json" }, 5000]), progress(9000)), "data.json");
});

test("reading: small results next to a big one don't hide it; an even mix has no name", () => {
  assert.equal(readingWhat(after(["read_file", { path: "a.ts" }, 8000], ["list_dir", {}, 100]), progress(8200)), "a.ts");
  assert.equal(readingWhat(after(["read_file", { path: "a.ts" }, 4000], ["run_shell", { command: "ls" }, 4000]), progress(8200)), null);
});

test("reading: much more than the new part is the conversation", () => {
  assert.equal(readingWhat(after(["read_file", { path: "a.ts" }, 500]), progress(60_000, 0)), "the conversation");
});

test("reading: unclear cases have no name", () => {
  // The model's own long write_file call is read again, not the short result.
  assert.equal(readingWhat(after(["write_file", { path: "a.ts", content: text(6000) }, 20]), progress(6100)), null);
  assert.equal(readingWhat([{ role: "system", content: text(5000) }, { role: "user", content: "hi" }], progress(9000, 0)), null, "first request: mostly instructions and tools");
  assert.equal(readingWhat(user("hi"), progress(0)), null);
  assert.equal(readingWhat(after(["read_file", { path: "a.ts" }, 0]).slice(0, 2), progress(0)), null);
});

test("reading: Climber's own messages are not \"your message\"", () => {
  assert.equal(readingWhat(user(`${MARK.wake}\n${text(3000)}`), progress(3100)), "the notification");
  assert.equal(readingWhat(user(`[a note]\n\n${MARK.wake}\n${text(3000)}`), progress(3100)), "the notification");
  assert.equal(readingWhat(user(`${MARK.check}\n${text(3000)}`), progress(3100)), "the check's output");
  assert.equal(readingWhat(user(MARK.resume), progress(20)), null);
  assert.equal(readingWhat(user(text(3000)), progress(3100), true), "the task", "a subagent's");
  const shot: ChatMessage[] = [...after(["screenshot", {}, 10]), { role: "user", content: [{ type: "text", text: MARK.image }, { type: "image_url", image_url: { url: "data:" } }] }];
  assert.equal(readingWhat(shot, progress(1200)), "the image");
});

test("reading: the status line names the file the agent just read", async () => {
  const pause = () => new Promise((r) => setTimeout(r, 150)); // let the status flush
  let round = 0;
  const llm = {
    info: { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false },
    async stream(_m: ChatMessage[], _t: unknown, h: StreamHandlers) {
      const first = round++ === 0;
      if (!first) { h.onPrompt?.({ total: 14_000, cached: 10_000, processed: 12_000, ms: 1000 }); await pause(); }
      return { content: first ? "" : "done", reasoning: "", finishReason: "stop", promptTokens: 14_000, completionTokens: 5, tokPerSec: 50,
        toolCalls: first ? [{ id: "r1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "big.txt" }) } }] : [] };
    },
    async complete() { return "summary"; },
  } as unknown as Llm;
  const dataDir = mkdtempSync(join(tmpdir(), "climber-r-")), ws = mkdtempSync(join(tmpdir(), "climber-rws-"));
  writeFileSync(join(ws, "big.txt"), "some words on a line\n".repeat(700));
  const sidecar = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0.2.0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, retryBaseMs: 5, resumeDelayMs: 0, relay: null });
  const events: SessionEvent[] = [];
  const client = sidecar.addClient("test", (_sid, ev) => { events.push(ev); });
  client.kind = "vscode"; client.workspaces.add(ws);
  const { session } = await sidecar.handle(client, { method: "session/new", params: { workspaceRoot: ws } }) as any;
  await sidecar.handle(client, { method: "session/prompt", params: { sessionId: session.id, text: "read it", wait: true } });
  const lines = events.flatMap((e) => (e.type === "status" ? [e.status.line] : []));
  assert.ok(lines.includes("reading big.txt… 50% · 2,000 tokens/s · 2.0k of 4.0k tokens"), JSON.stringify(lines));
});
