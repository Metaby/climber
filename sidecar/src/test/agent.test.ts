import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { createSidecar, listenOnPipe, type Client } from "../server.js";
import type { ChatMessage, Llm, StreamHandlers, StreamResult, ToolSpec } from "../llm.js";
import { discoverModel, HttpLlm } from "../llm.js";
import type { SessionEvent } from "../agent.js";
import { Approvals } from "../approvals.js";
import { lineDiff } from "../diff.js";
import { repairToolPairs } from "../sessions.js";
import { NdjsonDecoder } from "../ndjson.js";

type Step = { content?: string; reasoning?: string; calls?: { name: string; args: Record<string, unknown> }[] };

/** Scripted model: returns the next step per call and records what it was sent. */
class FakeLlm implements Llm {
  info = { baseUrl: "fake", id: "fake-model", contextSize: 10_000, vision: false };
  seen: ChatMessage[][] = [];
  toolsSeen: ToolSpec[][] = [];
  constructor(private steps: Step[]) {}
  async stream(messages: ChatMessage[], tools: ToolSpec[], h: StreamHandlers): Promise<StreamResult> {
    this.seen.push(structuredClone(messages));
    this.toolsSeen.push(tools);
    const s = this.steps.shift() ?? { content: "(script exhausted)" };
    if (s.reasoning) h.onReasoning?.(s.reasoning);
    if (s.content) h.onContent?.(s.content);
    return {
      content: s.content ?? "", reasoning: s.reasoning ?? "", finishReason: s.calls ? "tool_calls" : "stop",
      toolCalls: (s.calls ?? []).map((c, i) => ({ id: `c${this.seen.length}-${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
      promptTokens: 1000, completionTokens: 50, tokPerSec: 42,
    };
  }
  async complete(): Promise<string> { return "summary"; }
}

function setup(steps: Step[], opts: { approve?: boolean | "none" } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "climber-data-"));
  const ws = mkdtempSync(join(tmpdir(), "climber-ws-"));
  const llm = new FakeLlm(steps);
  const sidecar = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0.2.0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, retryBaseMs: 5 });
  const events: SessionEvent[] = [];
  let client: Client;
  client = sidecar.addClient("test", (_sid, ev) => {
    events.push(ev);
    if (ev.type === "approval" && opts.approve !== "none") {
      void sidecar.handle(client, { method: "approval/respond", params: { id: ev.approval.id, approved: opts.approve ?? true } });
    }
  });
  client.kind = "vscode";
  client.workspaces.add(ws);
  return { sidecar, client, llm, ws, events, dataDir };
}

async function newSession(t: ReturnType<typeof setup>) {
  const r = (await t.sidecar.handle(t.client, { method: "session/new", params: { workspaceRoot: t.ws } })) as { session: { id: string } };
  return r.session.id;
}

async function prompt(t: ReturnType<typeof setup>, sessionId: string, text: string) {
  return (await t.sidecar.handle(t.client, { method: "session/prompt", params: { sessionId, text, wait: true } })) as { text: string };
}

test("tool loop: model reads a file, gets the result back, then answers", async () => {
  const t = setup([
    { reasoning: "look first", calls: [{ name: "list_dir", args: {} }] },
    { calls: [{ name: "read_file", args: { path: "README.md" } }] },
    { content: "The project is Zebra-42." },
  ]);
  writeFileSync(join(t.ws, "README.md"), "# Zebra-42\n");
  const id = await newSession(t);
  const r = await prompt(t, id, "What is this project?");
  assert.equal(r.text, "The project is Zebra-42.");
  // Second call saw the list_dir result, third saw the file content.
  const toolMsgs = t.llm.seen[2].filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 2);
  assert.match((toolMsgs[0] as any).content, /README\.md/);
  assert.match((toolMsgs[1] as any).content, /1\t# Zebra-42/);
  assert.equal(t.llm.seen[0][0].role, "system");
  assert.ok(t.llm.toolsSeen[0].some((x) => x.function.name === "run_shell"));
  assert.ok(t.events.some((e) => e.type === "item" && e.item.kind === "thinking"));
  assert.ok(t.events.some((e) => e.type === "turn-end"));
});

test("history is sent on the next turn (follow-ups work)", async () => {
  const t = setup([{ content: "Hi Testmax." }, { content: "Your name is Testmax." }]);
  const id = await newSession(t);
  await prompt(t, id, "My name is Testmax.");
  await prompt(t, id, "What's my name?");
  const second = t.llm.seen[1].map((m) => `${m.role}:${(m as any).content}`);
  assert.ok(second.includes("user:My name is Testmax."));
  assert.ok(second.includes("assistant:Hi Testmax."));
  assert.equal(second.at(-1), "user:What's my name?");
});

test("write_file needs approval; approved writes, denied does not", async () => {
  const t = setup([{ calls: [{ name: "write_file", args: { path: "a.txt", content: "hello\n" } }] }, { content: "done" }]);
  const id = await newSession(t);
  await prompt(t, id, "create a.txt");
  assert.equal(readFileSync(join(t.ws, "a.txt"), "utf8"), "hello\n");
  const ap = t.events.find((e) => e.type === "approval") as any;
  assert.equal(ap.approval.kind, "edit");
  assert.ok(ap.approval.diff.some((l: any) => l.t === "+" && l.s === "hello"));

  const d = setup([{ calls: [{ name: "write_file", args: { path: "b.txt", content: "x" } }] }, { content: "ok" }], { approve: false });
  const id2 = await newSession(d);
  await prompt(d, id2, "create b.txt");
  assert.equal(existsSync(join(d.ws, "b.txt")), false);
  assert.match((d.llm.seen[1].at(-1) as any).content, /denied/);
});

test("edit_file requires a prior read and a unique match", async () => {
  const t = setup([
    { calls: [{ name: "edit_file", args: { path: "f.txt", old_string: "a", new_string: "b" } }] },
    { calls: [{ name: "read_file", args: { path: "f.txt" } }] },
    { calls: [{ name: "edit_file", args: { path: "f.txt", old_string: "a", new_string: "b" } }] },
    { calls: [{ name: "edit_file", args: { path: "f.txt", old_string: "a = 1", new_string: "a = 2" } }] },
    { content: "edited" },
  ]);
  writeFileSync(join(t.ws, "f.txt"), "a = 1\nalpha\n");
  const id = await newSession(t);
  await prompt(t, id, "edit");
  const results = t.llm.seen.at(-1)!.filter((m) => m.role === "tool").map((m) => (m as any).content);
  assert.match(results[0], /read f\.txt before changing it/);
  assert.match(results[2], /occurs 3 times/);
  assert.match(results[3], /edited f\.txt/);
  assert.equal(readFileSync(join(t.ws, "f.txt"), "utf8"), "a = 2\nalpha\n");
});

test("Windows line endings: multi-line edits match and the file keeps its endings", async () => {
  const t = setup([
    { calls: [{ name: "read_file", args: { path: "w.txt" } }, { name: "read_file", args: { path: "mixed.txt" } }] },
    { calls: [{ name: "edit_file", args: { path: "w.txt", old_string: "one\ntwo", new_string: "1\n2\n2b" } }] },
    { calls: [{ name: "edit_file", args: { path: "w.txt", old_string: "three", new_string: "3\n4" } }] },
    { calls: [{ name: "edit_file", args: { path: "mixed.txt", old_string: "c\nd", new_string: "C\nD" } }] },
    { content: "done" },
  ]);
  writeFileSync(join(t.ws, "w.txt"), "one\r\ntwo\r\nthree\r\n");
  writeFileSync(join(t.ws, "mixed.txt"), "a\nb\nc\r\nd\r\n");
  const id = await newSession(t);
  await prompt(t, id, "edit");
  assert.equal(readFileSync(join(t.ws, "w.txt"), "utf8"), "1\r\n2\r\n2b\r\n3\r\n4\r\n");
  assert.equal(readFileSync(join(t.ws, "mixed.txt"), "utf8"), "a\nb\nC\r\nD\r\n");

  const o = setup([{ calls: [{ name: "read_file", args: { path: "w.txt" } }] }, { calls: [{ name: "write_file", args: { path: "w.txt", content: "a\nB\n" } }] }, { content: "done" }]);
  writeFileSync(join(o.ws, "w.txt"), "a\r\nb\r\n");
  await prompt(o, await newSession(o), "overwrite");
  assert.equal(readFileSync(join(o.ws, "w.txt"), "utf8"), "a\r\nB\r\n");
});

test("run_shell runs approved commands and returns real output", async () => {
  const t = setup([{ calls: [{ name: "run_shell", args: { command: "echo climber-shell-ok" } }] }, { content: "ran it" }]);
  const id = await newSession(t);
  await prompt(t, id, "run echo");
  const result = (t.llm.seen[1].at(-1) as any).content as string;
  assert.match(result, /climber-shell-ok/);
  assert.match(result, /exit code 0/);
});

test("sandbox: paths outside the workspace come back as tool errors, loop continues", async () => {
  const t = setup([{ calls: [{ name: "read_file", args: { path: "../../outside.txt" } }] }, { content: "could not" }]);
  const id = await newSession(t);
  const r = await prompt(t, id, "read outside");
  assert.equal(r.text, "could not");
  assert.match((t.llm.seen[1].at(-1) as any).content, /outside the workspace/);
});

test("a second prompt in a busy session steers it (no second turn); cancel stops the turn", async () => {
  const t = setup([{ calls: [{ name: "write_file", args: { path: "c.txt", content: "x" } }] }], { approve: "none" });
  const id = await newSession(t);
  const running = prompt(t, id, "first");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await t.sidecar.handle(t.client, { method: "session/prompt", params: { sessionId: id, text: "second" } }), { ok: true, steered: true });
  await t.sidecar.handle(t.client, { method: "session/cancel", params: { sessionId: id } });
  await running;
  assert.equal(existsSync(join(t.ws, "c.txt")), false);
});

test("sessions persist: a new sidecar over the same data dir has the transcript", async () => {
  const t = setup([{ content: "remembered" }]);
  const id = await newSession(t);
  await prompt(t, id, "hello");
  t.sidecar.store.flush();
  const again = createSidecar({ dataDir: t.dataDir, version: "0.2.0", build: "test", getLlm: async () => null, watcherIntervalMs: null });
  const c = again.addClient("test", () => {});
  const opened = (await again.handle(c, { method: "session/open", params: { sessionId: id } })) as any;
  assert.deepEqual(opened.items.map((i: any) => i.kind), ["user", "assistant"]);
});

test("phone (relay) cannot prompt in a workspace that is not open in VS Code", async () => {
  const t = setup([{ content: "x" }]);
  const id = await newSession(t);
  const phone = t.sidecar.addClient("relay", () => {});
  t.sidecar.removeClient(t.client);
  // No window left at all: the message says so and what to do.
  await assert.rejects(t.sidecar.handle(phone, { method: "session/prompt", params: { sessionId: id, text: "hi" } }), /no VS Code window is connected.*Reload Window/);
  const ws = (await t.sidecar.handle(phone, { method: "workspaces/list", params: {} })) as any;
  assert.equal(ws.editors, 0);
});

test("approvals: first decision wins, stale hash and late answers are rejected", async () => {
  const a = new Approvals();
  const { approval, decision } = a.request("s", "t", { kind: "shell", title: "Run", summary: "ls", command: "ls" });
  assert.equal(a.respond(approval.id, true, "wrong-hash").ok, false);
  assert.equal(a.respond(approval.id, false).ok, true);
  assert.equal(a.respond(approval.id, true).ok, false);
  assert.equal(await decision, "denied");
  const short = new Approvals(10);
  const r = short.request("s", "t", { kind: "shell", title: "Run", summary: "ls", command: "ls" });
  assert.equal(await r.decision, "expired");
});

test("line diff marks changes with context", () => {
  const d = lineDiff("a\nb\nc\n", "a\nB\nc\n");
  assert.deepEqual(d.filter((l) => l.t !== "@").map((l) => l.t + l.s), [" a", "-b", "+B", " c", " "]);
});

test("crash repair adds results for unanswered tool calls", () => {
  const msgs: ChatMessage[] = [
    { role: "user", content: "x" },
    { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "list_dir", arguments: "{}" } }] },
  ];
  repairToolPairs(msgs);
  assert.equal(msgs[2].role, "tool");
});

test("HttpLlm parses streamed reasoning, content, tool calls and timings", async () => {
  const chunks = [
    { choices: [{ delta: { reasoning_content: "hmm" } }] },
    { choices: [{ delta: { content: "Hi" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call1", function: { name: "list_dir", arguments: "{\"pa" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "th\":\".\"}" } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], timings: { prompt_n: 600, cache_n: 76, predicted_n: 101, predicted_per_second: 101.5 } },
  ];
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  const fetchFn = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
  const llm = new HttpLlm({ baseUrl: "x", id: "m", contextSize: 1000, vision: false }, fetchFn);
  let reasoning = "";
  const r = await llm.stream([], [], { onReasoning: (t) => { reasoning += t; } });
  assert.equal(reasoning, "hmm");
  assert.equal(r.content, "Hi");
  assert.equal(r.toolCalls[0].function.name, "list_dir");
  assert.equal(r.toolCalls[0].function.arguments, "{\"path\":\".\"}");
  assert.equal(r.promptTokens, 676);
  assert.equal(r.tokPerSec, 101.5);
});

test("prompt progress: asked only of llama.cpp engines, and parsed", async () => {
  const props: Record<string, unknown> = {
    "http://llama/props": { default_generation_settings: { n_ctx: 4096 } },
    "http://other/props": { error: "Unexpected endpoint" }, // LM Studio answers 200 to any path
  };
  const sent: any[] = [];
  const fetchFn = (async (url: string, init?: any) => {
    if (url.endsWith("/v1/models")) return Response.json({ data: [{ id: "m" }] });
    if (url in props) return Response.json(props[url]);
    sent.push(JSON.parse(init.body));
    const chunks = [
      { choices: [{ delta: { role: "assistant", content: null } }], prompt_progress: { total: 5000, cache: 1000, processed: 1000, time_ms: 0 } },
      { choices: [{ delta: { role: "assistant", content: null } }], prompt_progress: { total: 5000, cache: 1000, processed: 3000, time_ms: 2000 } },
      { choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] },
    ];
    return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
  }) as unknown as typeof fetch;
  const got: unknown[] = [];
  for (const host of ["llama", "other"]) {
    const info = await discoverModel([`http://${host}/v1`], fetchFn);
    const r = await new HttpLlm(info!, fetchFn).stream([], [], host === "llama" ? { onPrompt: (p) => got.push(p) } : {});
    assert.equal(r.content, "Hi");
  }
  assert.equal(sent[0].return_progress, true);
  assert.ok(!("return_progress" in sent[1]));
  assert.deepEqual(got, [{ total: 5000, cached: 1000, processed: 1000, ms: 0 }, { total: 5000, cached: 1000, processed: 3000, ms: 2000 }]);
});

test("pipe protocol: initialize, session/new, prompt with streamed events", async () => {
  const t = setup([{ content: "pong" }]);
  const pipe = `\\\\.\\pipe\\climber-test-${process.pid}-${Date.now()}`;
  await listenOnPipe(t.sidecar, pipe);
  const sock = connect(pipe);
  await new Promise((r) => sock.once("connect", r));
  const dec = new NdjsonDecoder();
  const msgs: any[] = [];
  sock.on("data", (c) => msgs.push(...dec.push(c.toString())));
  const call = async (id: number, method: string, params: object) => {
    sock.write(JSON.stringify({ id, method, params }) + "\n");
    for (let i = 0; i < 200; i++) {
      const m = msgs.find((x) => x.id === id);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no reply to ${method}`);
  };
  assert.equal((await call(1, "initialize", { clientVersion: "0.3.0", protocol: 3, kind: "vscode", workspaces: [t.ws] })).result.protocol, 3);
  const s = (await call(2, "session/new", { workspaceRoot: t.ws })).result.session;
  assert.deepEqual((await call(3, "session/prompt", { sessionId: s.id, text: "ping" })).result, { ok: true });
  for (let i = 0; i < 200 && !msgs.some((m) => m.params?.type === "turn-end"); i++) await new Promise((r) => setTimeout(r, 10));
  const deltas = msgs.filter((m) => m.method === "event" && m.params.type === "delta").map((m) => m.params.text).join("");
  assert.equal(deltas, "pong");
  sock.destroy();
  t.sidecar.server.close();
});

test("climber/version: sidecar version, build and protocol; no relay configured", async () => {
  const t = setup([]);
  const client = t.sidecar.addClient("test", () => {});
  const v: any = await t.sidecar.handle(client, { method: "climber/version", params: {} });
  assert.deepEqual(v, { sidecar: { version: "0.2.0", build: "test", protocol: 3 }, relay: null, relayConfigured: false });
  t.sidecar.server.close();
});
