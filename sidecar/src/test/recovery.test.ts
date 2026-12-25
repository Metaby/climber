import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSidecar, type Client, type SidecarOptions } from "../server.js";
import type { ChatMessage, Llm, StreamHandlers, StreamResult } from "../llm.js";
import type { SessionEvent, SideModel } from "../agent.js";
import { LoopCheck, judgeLoop } from "../loops.js";
import { withRetry } from "../retry.js";

type Step = { content?: string; calls?: { name: string; args: Record<string, unknown> }[]; throw?: string };

class FnLlm implements Llm {
  info = { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false };
  calls = 0;
  completes = 0;
  constructor(private readonly next: (msgs: ChatMessage[], n: number) => Step, private readonly complete_: (n: number) => string = () => "summary") {}
  async stream(messages: ChatMessage[], _t: unknown, h: StreamHandlers): Promise<StreamResult> {
    const s = this.next(messages, this.calls++);
    if (s.throw) throw new Error(s.throw);
    if (s.content) h.onContent?.(s.content);
    return {
      content: s.content ?? "", reasoning: "", finishReason: s.calls ? "tool_calls" : "stop", promptTokens: 100, completionTokens: 10, tokPerSec: 50,
      toolCalls: (s.calls ?? []).map((c, i) => ({ id: `c${this.calls}-${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    };
  }
  async complete(): Promise<string> { return this.complete_(this.completes++); }
}

function setup(llm: Llm, sidecar: Partial<SidecarOptions> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "climber-r-"));
  const ws = mkdtempSync(join(tmpdir(), "climber-rws-"));
  const sc = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, retryBaseMs: 5, resumeDelayMs: 0, relay: null, recoverDelaysMs: [5, 5, 5], ...sidecar });
  const events: SessionEvent[] = [];
  const client: Client = sc.addClient("test", (_sid, ev) => {
    events.push(ev);
    if (ev.type === "approval") void sc.handle(client, { method: "approval/respond", params: { id: ev.approval.id, approved: true } });
  });
  client.kind = "vscode";
  client.workspaces.add(ws);
  const call = (method: string, params: Record<string, unknown>) => sc.handle(client, { method, params }) as Promise<any>;
  const newSession = async () => (await call("session/new", { workspaceRoot: ws })).session.id as string;
  const prompt = async (id: string, text: string) => (await call("session/prompt", { sessionId: id, text, wait: true })).text as string;
  const notices = (id: string) => sc.store.get(id)!.items.filter((i) => i.kind === "notice") as { text: string; level?: string; action?: string }[];
  return { sc, ws, dataDir, events, call, newSession, prompt, notices };
}

/** A side model on a local port that answers with `reply` (and counts the requests). */
async function sideModel(reply: string): Promise<{ side: SideModel; asked: () => number; close: () => void }> {
  let n = 0;
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (body.includes("PROGRESS, or STUCK")) n++; // loop checks only (titles use the side model too)
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  return { side: { endpoint: `http://127.0.0.1:${port}/v1`, id: "side", timeoutMs: 5000 }, asked: () => n, close: () => srv.close() };
}

test("retry: network failures wait and try again, other errors are thrown at once", async () => {
  let n = 0;
  assert.equal(await withRetry(async () => { if (n++ < 2) throw new Error("fetch failed"); return "ok"; }, { baseMs: 1 }), "ok");
  await assert.rejects(withRetry(async () => { throw new Error("model 400"); }, { baseMs: 1 }), /model 400/);
  n = 0;
  await assert.rejects(withRetry(async () => { n++; throw new Error("fetch failed"); }, { baseMs: 1, attempts: 3 }), /fetch failed/);
  assert.equal(n, 3);
});

test("compaction waits out a network drop instead of ending the turn", async () => {
  // The first request reports a full context, so the second round starts with compaction, whose
  // first request fails like the real incident did.
  const llm = new FnLlm((_m, n) => n === 0 ? { calls: [{ name: "list_dir", args: { path: "." } }] } : { content: "done after compaction" },
    (n) => { if (n === 0) throw new Error("fetch failed"); return "the summary"; });
  llm.info.contextSize = 100; // 110 tokens used ≥ 80 %
  const t = setup(llm);
  const id = await t.newSession();
  assert.equal(await t.prompt(id, "go"), "done after compaction");
  const texts = t.notices(id).map((n) => n.text);
  assert.ok(texts.some((x) => /while compacting/.test(x)), texts.join(" | "));
  assert.ok(texts.some((x) => /Context compacted/.test(x)));
  assert.ok(!texts.some((x) => /Model request failed/.test(x)));
});

test("a failed model request is tried again; after three tries the chat offers Resume, which goes on without a new message", async () => {
  let failing = 1;
  const llm = new FnLlm((_m, n) => {
    if (n === 0) return { calls: [{ name: "list_dir", args: { path: "." } }] };
    if (failing-- > 0) return { throw: "model 500" };
    return { content: "recovered" };
  });
  const t = setup(llm);
  const id = await t.newSession();
  assert.equal(await t.prompt(id, "go"), "recovered");
  assert.ok(t.notices(id).some((n) => /Trying again in/.test(n.text)));

  // Now it keeps failing: three more tries, then an error with Resume.
  failing = 4;
  const before = llm.calls;
  await t.prompt(id, "again");
  assert.equal(llm.calls - before, 4, "the first try and three more");
  const last = t.notices(id).at(-1)!;
  assert.match(last.text, /Model request failed: model 500/);
  assert.equal(last.action, "resume");

  // Resume: no new user message; the Resume offer is gone.
  const users = () => t.sc.store.get(id)!.messages.filter((m) => m.role === "user").length;
  const u = users();
  const r = await t.call("session/resume", { sessionId: id, wait: true });
  assert.equal(r.text, "recovered");
  assert.equal(users(), u, "no message was added");
  assert.ok(!t.notices(id).some((n) => n.action), "the Resume offer is gone");
});

test("a request too long for the engine is compacted and tried again; another bad request is not retried", async () => {
  let long = true;
  const llm = new FnLlm((_m, n) => {
    if (n === 0) return { calls: [{ name: "list_dir", args: { path: "." } }] };
    if (long) { long = false; return { throw: "model 400: the request exceeds the available context size, try increasing it" }; }
    return { content: "fits now" };
  });
  const t = setup(llm);
  const id = await t.newSession();
  assert.equal(await t.prompt(id, "go"), "fits now");
  assert.equal(llm.completes, 1, "compacted before trying again");

  const bad = new FnLlm(() => ({ throw: "model 400: invalid tool schema" }));
  const t2 = setup(bad);
  const id2 = await t2.newSession();
  await t2.prompt(id2, "go");
  assert.equal(bad.calls, 1);
});

test("a wrong key or model is not retried", async () => {
  const llm = new FnLlm(() => ({ throw: "model 401" }));
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "go");
  assert.equal(llm.calls, 1);
  assert.equal(t.notices(id).at(-1)!.action, "resume");
});

test("no fixed limit of rounds: 100 rounds of real work run through", async () => {
  const llm = new FnLlm((_m, n) => n < 100 ? { calls: [{ name: "write_file", args: { path: `f${n}.txt`, content: String(n) } }] } : { content: "all written" });
  const t = setup(llm);
  const id = await t.newSession();
  await t.call("session/setMode", { sessionId: id, mode: "all" });
  assert.equal(await t.prompt(id, "write many files"), "all written");
  assert.ok(existsSync(join(t.ws, "f99.txt")));
});

test("maxToolRounds still works when set, and offers Resume", async () => {
  const llm = new FnLlm((_m, n) => ({ calls: [{ name: "write_file", args: { path: `f${n}.txt`, content: "x" } }] }));
  const t = setup(llm, { maxToolRounds: 5 });
  const id = await t.newSession();
  await t.call("session/setMode", { sessionId: id, mode: "all" });
  await t.prompt(id, "go");
  assert.equal(llm.calls, 5);
  const last = t.notices(id).at(-1)!;
  assert.match(last.text, /Stopped after 5 tool rounds/);
  assert.equal(last.action, "resume");
});

test("loop check without a side model: the same call again and again stops the turn", async () => {
  const llm = new FnLlm((m) => m.some((x) => typeof x.content === "string" && x.content.includes("Climber stopped your previous turn")) ? { content: "trying something else" }
    : { calls: [{ name: "read_file", args: { path: "a.txt" } }] });
  const t = setup(llm);
  writeFileSync(join(t.ws, "a.txt"), "a");
  const id = await t.newSession();
  await t.prompt(id, "go");
  assert.equal(llm.calls, 3);
  const last = t.notices(id).at(-1)!;
  assert.match(last.text, /Stopped: the agent seems to be stuck \(Read a\.txt: 3× with the same arguments/);
  assert.equal(last.action, "resume");
  // Resume: the model is told why it was stopped.
  const r = await t.call("session/resume", { sessionId: id, wait: true });
  assert.equal(r.text, "trying something else");
});

test("loop check with the side model: PROGRESS lets the agent go on, STUCK stops it with the reason", async () => {
  const ok = await sideModel("PROGRESS");
  try {
    // Polling the same command (waiting is the point): the judge says progress, so it goes on.
    const llm = new FnLlm((_m, n) => n < 6 ? { calls: [{ name: "list_dir", args: { path: "." } }] } : { content: "server is up" });
    const t = setup(llm, { sideModel: async () => ok.side });
    const id = await t.newSession();
    assert.equal(await t.prompt(id, "wait for the server"), "server is up");
    assert.equal(ok.asked(), 2, "asked at the 3rd and the 6th repeat");
  } finally { ok.close(); }

  const stuck = await sideModel("STUCK: reads the same directory again and again");
  try {
    const llm = new FnLlm(() => ({ calls: [{ name: "list_dir", args: { path: "." } }] }));
    const t = setup(llm, { sideModel: async () => stuck.side });
    const id = await t.newSession();
    await t.prompt(id, "go");
    assert.equal(llm.calls, 3);
    assert.match(t.notices(id).at(-1)!.text, /stuck \(reads the same directory again and again\)/);
  } finally { stuck.close(); }
});

test("LoopCheck: an edit in between resets the count; errors and quiet rounds are signs", () => {
  const read = { name: "read_file", args: `{"path":"a"}`, line: "Read a" };
  const edit = { name: "edit_file", args: `{"path":"a"}`, line: "Edit a" };
  let c = new LoopCheck();
  assert.equal(c.round([read], 0, false), null);
  assert.equal(c.round([read], 0, false), null);
  assert.equal(c.round([edit], 1, false), null);
  assert.equal(c.round([read], 1, false), null, "changed in between");
  assert.equal(c.round([read], 1, false), null);
  assert.equal(c.round([read], 1, false)?.kind, "repeat");
  // Argument order does not matter.
  c = new LoopCheck();
  c.round([{ name: "search", args: `{"a":1,"b":2}`, line: "s" }], 0, false);
  c.round([{ name: "search", args: `{"b":2,"a":1}`, line: "s" }], 0, false);
  assert.equal(c.round([{ name: "search", args: `{ "a": 1, "b": 2 }`, line: "s" }], 0, false)?.kind, "repeat");

  c = new LoopCheck();
  const fail = (path: string) => ({ name: "run_shell", args: `{"command":"${path}"}`, line: path, error: "exit 1: not found" });
  c.round([fail("x")], 0, false); c.round([fail("y")], 0, false);
  const e = c.round([fail("z")], 0, false);
  assert.equal(e?.kind, "errors");
  assert.match(e!.reason, /same error 3× in a row: exit 1: not found/);

  c = new LoopCheck({ quietRounds: 4 });
  for (let i = 0; i < 3; i++) assert.equal(c.round([{ name: "read_file", args: `{"path":"f${i}"}`, line: "r" }], 0, false), null);
  const q = c.round([{ name: "read_file", args: `{"path":"g"}`, line: "r" }], 0, false);
  assert.equal(q?.kind, "quiet");
  c.clear(q!);
  assert.equal(c.round([{ name: "read_file", args: `{"path":"h"}`, line: "r" }], 0, true), null, "the user sent something");
});

test("judgeLoop: parses the verdict; anything else or no answer is no verdict", async () => {
  const side = { endpoint: "http://x/v1", id: "s", timeoutMs: 1000 };
  const answer = (content: string) => (async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }))) as unknown as typeof fetch;
  const sign = { kind: "repeat" as const, reason: "r" };
  assert.deepEqual(await judgeLoop(side, "t", sign, [], 1, answer("STUCK: same file again.")), { stuck: true, reason: "same file again" });
  assert.deepEqual(await judgeLoop(side, "t", sign, [], 1, answer("**PROGRESS**")), { stuck: false, reason: "" });
  assert.equal(await judgeLoop(side, "t", sign, [], 1, answer("maybe")), null);
  assert.equal(await judgeLoop(side, "t", sign, [], 1, (async () => { throw new Error("down"); }) as unknown as typeof fetch), null);
});

test("BELAY.md migration: asked once per workspace, a decline holds until the files change, the proposal is written outside any chat", async () => {
  let release: (s: string) => void = () => {};
  const llm = new FnLlm(() => ({ content: "hi" }));
  llm.complete = (async (msgs: ChatMessage[]) => {
    assert.match(String(msgs[0].content), /BELAY\.md/);
    assert.match(String(msgs[1].content), /=== AGENTS\.md ===\nUse tabs\./);
    return new Promise<string>((r) => { release = r; });
  }) as any;
  const t = setup(llm);
  writeFileSync(join(t.ws, "AGENTS.md"), "Use tabs.");
  const id = await t.newSession();
  const messages = () => t.sc.store.get(id)!.messages.length;
  const m0 = messages();

  let o = await t.call("belay/offer", { sessionId: id });
  assert.equal(o.offer, true);
  assert.deepEqual(o.files, ["AGENTS.md"]);

  // Declined: not asked again, until AGENTS.md changes; /belay (force) asks anyway.
  await t.call("belay/decline", { sessionId: id });
  assert.equal((await t.call("belay/offer", { sessionId: id })).offer, false);
  assert.equal((await t.call("belay/offer", { sessionId: id, force: true })).offer, true);
  writeFileSync(join(t.ws, "AGENTS.md"), "Use tabs. Always.");
  assert.equal((await t.call("belay/offer", { sessionId: id })).offer, true, "the file changed");

  // The proposal: started once, polled, done.
  assert.equal((await t.call("belay/draft", { sessionId: id, start: true })).state, "running");
  assert.equal((await t.call("belay/draft", { sessionId: id, start: true })).state, "running", "not started twice");
  release("```markdown\n# Project rules\n\n- Use tabs.\n```");
  await new Promise((r) => setTimeout(r, 10));
  const d = await t.call("belay/draft", { sessionId: id });
  assert.equal(d.state, "done");
  assert.equal(d.text, "# Project rules\n\n- Use tabs.\n");
  assert.equal(messages(), m0, "no chat got a message");
  assert.ok(!existsSync(join(t.ws, "BELAY.md")), "nothing written before Save");

  // Saved (edited by the user): BELAY.md exists, AGENTS.md stays, no more offers, no overwrite.
  await t.call("belay/save", { sessionId: id, text: "# Project rules\n\n- Use tabs, width 4.\n" });
  assert.equal(readFileSync(join(t.ws, "BELAY.md"), "utf8"), "# Project rules\n\n- Use tabs, width 4.\n");
  assert.ok(existsSync(join(t.ws, "AGENTS.md")));
  assert.equal((await t.call("belay/offer", { sessionId: id, force: true })).offer, false);
  await assert.rejects(t.call("belay/save", { sessionId: id, text: "x" }), /exists already/);
  o = await t.call("session/context", { sessionId: id });
  assert.ok(o.files.includes("BELAY.md") && !o.files.some((f: string) => f.includes("legacy")), "BELAY.md replaces AGENTS.md");
});
