import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSidecar, type Client, type SidecarOptions } from "../server.js";
import { contentText, type ChatMessage, type Llm, type StreamHandlers, type StreamResult } from "../llm.js";
import type { SessionEvent } from "../agent.js";
import { computeHunks, applyHunks } from "../diff.js";
import { RelayClient } from "../relayClient.js";

type Step = { content?: string; calls?: { name: string; args: Record<string, unknown> }[]; throw?: string };

/** Model driven by a function of the conversation (deterministic under parallel subagents). */
class FnLlm implements Llm {
  info = { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false };
  calls = 0;
  constructor(private readonly next: (msgs: ChatMessage[], n: number) => Step) {}
  async stream(messages: ChatMessage[], _t: unknown, h: StreamHandlers): Promise<StreamResult> {
    const s = this.next(messages, this.calls++);
    if (s.throw) throw new Error(s.throw);
    if (s.content) h.onContent?.(s.content);
    return {
      content: s.content ?? "", reasoning: "", finishReason: s.calls ? "tool_calls" : "stop", promptTokens: 100, completionTokens: 10, tokPerSec: 50,
      toolCalls: (s.calls ?? []).map((c, i) => ({ id: `c${this.calls}-${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    };
  }
  async complete(): Promise<string> { return "summary"; }
}

const lastTool = (m: ChatMessage[]) => [...m].reverse().find((x) => x.role === "tool") as { content: string } | undefined;
const lastUser = (m: ChatMessage[]) => contentText(([...m].reverse().find((x) => x.role === "user") as any)?.content);
const isSub = (m: ChatMessage[]) => String(m[0].content).includes("You are a subagent");

function setup(llm: Llm, opts: { relay?: RelayClient; answer?: (ev: any) => Record<string, unknown> | null; sidecar?: Partial<SidecarOptions> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "climber-f-"));
  const ws = mkdtempSync(join(tmpdir(), "climber-fws-"));
  const sidecar = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0.2.0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, retryBaseMs: 5, resumeDelayMs: 0, relay: opts.relay ?? null, ...opts.sidecar });
  const events: SessionEvent[] = [];
  let client: Client;
  client = sidecar.addClient("test", (_sid, ev) => {
    events.push(ev);
    if (ev.type === "approval") {
      const extra = opts.answer ? opts.answer(ev) : {};
      if (extra === null) return;
      void sidecar.handle(client, { method: "approval/respond", params: { id: ev.approval.id, approved: true, ...extra } });
    }
  });
  client.kind = "vscode";
  client.workspaces.add(ws);
  const newSession = async () => ((await sidecar.handle(client, { method: "session/new", params: { workspaceRoot: ws } })) as any).session.id as string;
  const prompt = async (id: string, text: string) => ((await sidecar.handle(client, { method: "session/prompt", params: { sessionId: id, text, wait: true } })) as any).text as string;
  return { sidecar, client, ws, dataDir, events, newSession, prompt };
}

test("hunks: compute and apply a subset", () => {
  const old = "a\nb\nc\nd\ne\nf\n";
  const neu = "a\nB\nc\nd\ne\nF\n";
  const hunks = computeHunks(old, neu);
  assert.equal(hunks.length, 2);
  assert.equal(applyHunks(old, hunks, [true, true]), neu);
  assert.equal(applyHunks(old, hunks, [true, false]), "a\nB\nc\nd\ne\nf\n");
  assert.equal(applyHunks(old, hunks, [false, true]), "a\nb\nc\nd\ne\nF\n");
});

test("per-hunk approval: only accepted hunks are written, the model is told", async () => {
  const llm = new FnLlm((m, n) => n === 0 ? { calls: [{ name: "read_file", args: { path: "f.txt" } }] }
    : n === 1 ? { calls: [{ name: "write_file", args: { path: "f.txt", content: "a\nB\nc\nd\ne\nF\n" } }] }
    : { content: lastTool(m)!.content });
  const t = setup(llm, { answer: (ev) => ({ hunks: ev.approval.hunks.map((_: unknown, i: number) => i === 0) }) });
  writeFileSync(join(t.ws, "f.txt"), "a\nb\nc\nd\ne\nf\n");
  const id = await t.newSession();
  const text = await t.prompt(id, "edit");
  assert.equal(readFileSync(join(t.ws, "f.txt"), "utf8"), "a\nB\nc\nd\ne\nf\n");
  assert.match(text, /partially/);
  assert.match(text, /rejected #2/);
});

test("workstation outage: the turn waits and retries, then completes", async () => {
  const llm = new FnLlm((_m, n) => (n < 2 ? { throw: "fetch failed" } : { content: "back online" }));
  const t = setup(llm);
  const id = await t.newSession();
  assert.equal(await t.prompt(id, "hi"), "back online");
  assert.ok(t.events.some((e) => e.type === "item" && e.item.kind === "notice" && /Lost the connection/.test(e.item.text)));
  assert.ok(t.events.some((e) => e.type === "status" && /retrying/.test(e.status.line)));
});

test("closing VS Code pauses the turn; reopening resumes it", async () => {
  let gate: () => void = () => {};
  const llm = new FnLlm((m, n) => {
    if (n === 0) return { calls: [{ name: "run_shell", args: { command: "echo first" } }] };
    return { content: `resumed: ${lastUser(m).slice(0, 90)}` };
  });
  const t = setup(llm, { answer: () => null });  // never answers: the turn waits on the approval
  const id = await t.newSession();
  const running = t.prompt(id, "long task");
  await new Promise((r) => setTimeout(r, 50));
  t.sidecar.removeClient(t.client);              // VS Code closed
  await running;
  const s = t.sidecar.store.get(id)!;
  assert.equal(s.running?.paused, "VS Code was closed");
  const editor = t.sidecar.addClient("test", (_sid, ev) => t.events.push(ev));
  await t.sidecar.handle(editor, { method: "session/open", params: { sessionId: id } });
  await t.sidecar.handle(editor, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws] } });
  for (let i = 0; i < 100 && !t.events.some((e) => e.type === "turn-end" && /resumed/.test(e.text)); i++) await new Promise((r) => setTimeout(r, 10));
  const end = t.events.filter((e) => e.type === "turn-end").pop() as any;
  assert.match(end.text, /resumed: \[Climber: your previous task was interrupted \(VS Code was closed\)/);
  void gate;
});

test("crash recovery: an interrupted turn resumes and the partial tool is named", async () => {
  const llm = new FnLlm((m) => ({ content: lastUser(m) }));
  const t = setup(llm);
  const id = await t.newSession();
  const s = t.sidecar.store.get(id)!;
  s.running = { startedAt: Date.now(), prompt: "x" };        // as if the sidecar died mid-turn
  t.sidecar.store.saveNow(s);
  writeFileSync(join(t.dataDir, "journal.jsonl"), JSON.stringify({ type: "checkpoint", sessionId: id, beforeTool: "run_shell", atMs: 1 }) + "\n");
  const again = createSidecar({ dataDir: t.dataDir, version: "0.2.0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, resumeDelayMs: 0 });
  const evs: SessionEvent[] = [];
  const c = again.addClient("test", (_sid, ev) => evs.push(ev));
  await again.handle(c, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws] } });
  await again.handle(c, { method: "session/open", params: { sessionId: id } });
  for (let i = 0; i < 100 && !evs.some((e) => e.type === "turn-end"); i++) await new Promise((r) => setTimeout(r, 10));
  const end = evs.find((e) => e.type === "turn-end") as any;
  assert.match(end.text, /sidecar stopped unexpectedly/);
  assert.match(end.text, /run_shell/);
});

test("subagents: two run in parallel and report back; nested on the parent's row", async () => {
  const llm = new FnLlm((m, n) => {
    if (isSub(m)) return { content: `report for ${lastUser(m)}` };
    if (!m.some((x) => x.role === "tool")) return { calls: [{ name: "spawn_subagent", args: { task: "task A" } }, { name: "spawn_subagent", args: { task: "task B" } }] };
    return { content: m.filter((x) => x.role === "tool").map((x: any) => x.content).join(" | ") };
  });
  const t = setup(llm);
  const id = await t.newSession();
  const text = await t.prompt(id, "split it");
  assert.match(text, /report for task A/);
  assert.match(text, /report for task B/);
  const rows = t.sidecar.store.get(id)!.items.filter((i) => i.kind === "tool" && i.name === "spawn_subagent") as any[];
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === "ok" && r.subagent?.id));
  const list = (await t.sidecar.handle(t.client, { method: "session/list", params: {} })) as any;
  assert.equal(list.sessions.length, 1, "subagent sessions are not listed");
});

test("timers wake the session as a new turn; status panel is separate from the transcript", async () => {
  const llm = new FnLlm((m, n) => {
    const u = lastUser(m);
    if (/Notification from your timers/.test(u)) return { content: "timer handled" };
    if (n === 0) return { calls: [{ name: "set_timer", args: { minutes: 1, note: "check the build" } }, { name: "update_status", args: { phase: "building", text: "compiling 3/8" } }] };
    return { content: "ok" };
  });
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "start");
  const open = (await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any;
  assert.equal(open.panel[0].phase, "building");
  assert.equal(open.watchers.length, 1);
  assert.ok(t.events.some((e) => e.type === "panel"));
  await t.sidecar.watchers.tick(Date.now() + 61_000);
  for (let i = 0; i < 100 && !t.events.some((e) => e.type === "turn-end" && e.text === "timer handled"); i++) await new Promise((r) => setTimeout(r, 10));
  const items = t.sidecar.store.get(id)!.items;
  assert.ok(items.some((i) => i.kind === "user" && i.text.startsWith("⏰") && /check the build/.test(i.text)));
});

test("the system prompt stays the same during a turn (status panel, memory), so the engine can reuse its cache", async () => {
  const systems: string[] = [];
  const llm = new FnLlm((m, n) => {
    systems.push(String(m[0].content));
    if (n === 0) return { calls: [{ name: "update_status", args: { phase: "phase-one", text: "started" } }, { name: "remember", args: { note: "likes tabs" } }] };
    if (n === 1) return { calls: [{ name: "update_status", args: { phase: "phase-two", text: "halfway" } }] };
    return { content: "ok" };
  });
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "go");
  assert.equal(systems.length, 3);
  assert.equal(new Set(systems).size, 1);
  await t.prompt(id, "next");
  assert.match(systems[3], /likes tabs/, "the next turn sees the new memory");
  await t.sidecar.handle(t.client, { method: "session/compact", params: { sessionId: id } });
  assert.match(t.sidecar.store.get(id)!.summary ?? "", /phase-two — halfway/, "the panel survives compaction");
});

test("periodic updates are status timers only: the old interval tool and RPC are gone", async () => {
  let names: string[] = [];
  const llm: Llm = {
    info: { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false },
    async stream(_m: ChatMessage[], tools: any[]) { names = tools.map((x) => x.function.name); return { content: "ok", reasoning: "", finishReason: "stop", promptTokens: 1, completionTokens: 1, tokPerSec: 1, toolCalls: [] }; },
  } as any;
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "keep me posted");
  assert.ok(names.includes("status_timer") && !names.includes("schedule_status_updates"));
  await assert.rejects(t.sidecar.handle(t.client, { method: "session/setStatusInterval", params: { sessionId: id, minutes: 5 } }), /\/timer/);
});

test("gateway MCP tools: listed for the model and called through the relay", async () => {
  const relay = new RelayClient(null);
  const calls: any[] = [];
  relay.call = (async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "mcp/tools") return { tools: [{ server: "web", tool: "web_search", name: "web_search", description: "search", inputSchema: { type: "object", properties: { query: { type: "string" } } }, readOnly: true }], instructions: ["use the web"] };
    if (method === "mcp/call") return { text: `1. Result for ${params.args.query}` };
    return {};
  }) as any;
  const llm = new FnLlm((m, n) => (n === 0 ? { calls: [{ name: "web_search", args: { query: "llama.cpp jinja" } }] } : { content: lastTool(m)!.content }));
  const t = setup(llm, { relay });
  const id = await t.newSession();
  assert.equal(await t.prompt(id, "search"), "1. Result for llama.cpp jinja");
  assert.ok(calls.some((c) => c.method === "mcp/call" && c.params.server === "web"));
});

test("screenshots are blocked for models without vision", async () => {
  const llm = new FnLlm((m, n) => (n === 0 ? { calls: [{ name: "screenshot", args: {} }] } : { content: lastTool(m)!.content }));
  const t = setup(llm);
  const id = await t.newSession();
  assert.match(await t.prompt(id, "look"), /no vision/);
});

test("model switch: refused while busy; afterwards a quick test runs outside every session", async () => {
  const llm = new FnLlm(() => ({ content: "ok" }));
  (llm as any).complete = async () => "OK";
  const dataDir = mkdtempSync(join(tmpdir(), "climber-sw-"));
  const switched: string[] = [];
  const sidecar = createSidecar({
    dataDir, version: "0.3.0", build: "test", getLlm: async () => llm, watcherIntervalMs: null,
    models: { list: async () => ({ engines: [] }), switchTo: async (name) => { switched.push(name); return { ok: true }; } },
  });
  const c = sidecar.addClient("test", () => {});
  const r = (await sidecar.handle(c, { method: "model/switch", params: { name: "b" } })) as any;
  assert.deepEqual(switched, ["b"]);
  assert.equal(r.ok, true);
  assert.equal(r.test.ok, true);
  assert.equal(r.test.reply, "OK");
  assert.equal(sidecar.store.all().length, 0, "the test creates no session");
});

test("a model change is announced to every connected window", async () => {
  let current = new FnLlm(() => ({ content: "x" }));
  const dataDir = mkdtempSync(join(tmpdir(), "climber-mc-"));
  const sidecar = createSidecar({ dataDir, version: "0.3.0", build: "test", getLlm: async () => current, watcherIntervalMs: null, modelCheckMs: 20 });
  const seen: any[] = [];
  const a = sidecar.addClient("test", () => {}); a.notify = (m, p) => seen.push(["a", m, p]);
  const b = sidecar.addClient("test", () => {}); b.notify = (m, p) => seen.push(["b", m, p]);
  await new Promise((r) => setTimeout(r, 60));
  const next = new FnLlm(() => ({ content: "y" }));
  next.info = { ...next.info, id: "other-model" };
  current = next;
  await new Promise((r) => setTimeout(r, 80));
  const changes = seen.filter(([, m, p]) => m === "model" && p.model?.id === "other-model");
  assert.deepEqual(changes.map(([who]) => who).sort(), ["a", "b"]);
  sidecar.shutdown();
});

test("/clear archives the chat and opens a fresh one in the same workspace; delete removes it for good", async () => {
  const t = setup(new FnLlm(() => ({ content: "hi" })));
  const id = await t.newSession();
  await t.prompt(id, "hello");
  const r = (await t.sidecar.handle(t.client, { method: "session/clear", params: { sessionId: id } })) as any;
  assert.notEqual(r.session.id, id);
  assert.equal(r.session.workspaceRoot.toLowerCase(), t.sidecar.store.get(id)!.workspaceRoot.toLowerCase());
  assert.equal(t.sidecar.store.get(id)!.archived, true);
  const list = (await t.sidecar.handle(t.client, { method: "session/list", params: {} })) as any;
  assert.deepEqual(list.sessions.map((s: any) => s.id), [r.session.id]);
  await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } });
  await t.sidecar.handle(t.client, { method: "session/delete", params: { sessionId: id } });
  assert.equal(t.sidecar.store.get(id), undefined);
  assert.ok(t.events.some((e: any) => e.type === "meta" && e.session.deleted));
  const again = createSidecar({ dataDir: t.dataDir, version: "0.3.0", build: "test", getLlm: async () => null, watcherIntervalMs: null });
  assert.equal(again.store.get(id), undefined, "gone from disk too");
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a chat started on the phone shows up in every VS Code window's session list at once", async () => {
  const t = setup(new FnLlm(() => ({ content: "hi" })));
  const phone = t.sidecar.addClient("relay", () => {});
  const r = (await t.sidecar.handle(phone, { method: "session/new", params: { workspaceRoot: t.ws } })) as any;
  assert.ok(t.events.some((e) => e.type === "meta" && e.session.id === r.session.id), "VS Code got the new session without subscribing to it");
  const before = t.events.length;
  await t.sidecar.handle(phone, { method: "session/rename", params: { sessionId: r.session.id, title: "from phone" } });
  assert.ok(t.events.slice(before).some((e) => e.type === "meta" && e.session.title === "from phone"));
  // Only list changes are broadcast; the chat itself stays with the clients that opened it.
  await t.sidecar.handle(phone, { method: "session/prompt", params: { sessionId: r.session.id, text: "hello", wait: true } });
  assert.ok(!t.events.slice(before).some((e) => e.type === "item"));
});

test("two windows: closing one pauses only its chats, the sidecar exits after the last", async () => {
  let idle = 0;
  const t = setup(new FnLlm(() => ({ content: "hi" })), { sidecar: { onIdle: () => { idle++; }, idleGraceMs: 30 } });
  await t.sidecar.handle(t.client, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws] } });
  const other = mkdtempSync(join(tmpdir(), "climber-fws2-"));
  const win2 = t.sidecar.addClient("test", () => {});
  await t.sidecar.handle(win2, { method: "initialize", params: { kind: "vscode", workspaces: [other] } });
  const a = await t.newSession();
  const b = ((await t.sidecar.handle(win2, { method: "session/new", params: { workspaceRoot: other } })) as any).session.id as string;
  const phone = t.sidecar.addClient("relay", () => {});
  t.sidecar.removeClient(win2);
  await wait(60);
  assert.equal(idle, 0, "one window is still open");
  await assert.rejects(t.sidecar.handle(phone, { method: "session/prompt", params: { sessionId: b, text: "x" } }), /not open in VS Code/);
  await t.sidecar.handle(phone, { method: "session/prompt", params: { sessionId: a, text: "x", wait: true } });
  t.sidecar.removeClient(t.client);
  await wait(60);
  assert.equal(idle, 1, "exits after the last window");
});

test("runWithoutVsCode: no window needed, known folders stay usable from the phone", async () => {
  let idle = 0;
  const t = setup(new FnLlm(() => ({ content: "done" })), { sidecar: { onIdle: () => { idle++; }, idleGraceMs: 10, runWithoutEditor: true } });
  await t.sidecar.handle(t.client, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws] } });
  t.sidecar.removeClient(t.client);
  await wait(40);
  assert.equal(idle, 0, "keeps running");
  const phone = t.sidecar.addClient("relay", () => {});
  const ws = (await t.sidecar.handle(phone, { method: "workspaces/list", params: {} })) as any;
  assert.deepEqual(ws.workspaces.map((w: string) => w.toLowerCase()), [t.ws.toLowerCase()]);
  const r = (await t.sidecar.handle(phone, { method: "session/new", params: { workspaceRoot: t.ws } })) as any;
  const out = (await t.sidecar.handle(phone, { method: "session/prompt", params: { sessionId: r.session.id, text: "go", wait: true } })) as any;
  assert.equal(out.text, "done");
  await assert.rejects(t.sidecar.handle(phone, { method: "session/new", params: { workspaceRoot: join(tmpdir(), "never-opened") } }), /not available/);
  // Remembered across restarts, plus folders from the config.
  const extra = mkdtempSync(join(tmpdir(), "climber-fws3-"));
  const again = createSidecar({ dataDir: t.dataDir, version: "0.3.0", build: "test", getLlm: async () => null, watcherIntervalMs: null, runWithoutEditor: true, workspaces: [extra] });
  const p2 = again.addClient("relay", () => {});
  const ws2 = (await again.handle(p2, { method: "workspaces/list", params: {} })) as any;
  assert.deepEqual(ws2.workspaces.map((w: string) => w.toLowerCase()).sort(), [t.ws, extra].map((w) => w.toLowerCase()).sort());
  // Off by default: the same data without the option only allows open windows.
  const off = createSidecar({ dataDir: t.dataDir, version: "0.3.0", build: "test", getLlm: async () => null, watcherIntervalMs: null });
  const p3 = off.addClient("relay", () => {});
  assert.deepEqual(((await off.handle(p3, { method: "workspaces/list", params: {} })) as any).workspaces, []);
});

test("auto mode: the side model may approve ordinary commands, but never git commit/push", async () => {
  const { createServer } = await import("node:http");
  const judge = createServer((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ choices: [{ message: { content: "approve" } }] })); });
  await new Promise<void>((r) => judge.listen(0, "127.0.0.1", () => r()));
  const port = (judge.address() as any).port;
  const llm = new FnLlm((_m, n) => (n === 0 ? { calls: [{ name: "run_shell", args: { command: "echo ok" } }] }
    : n === 1 ? { calls: [{ name: "run_shell", args: { command: "git push origin main" } }] } : { content: "done" }));
  const t = setup(llm, { answer: () => ({ approved: false }), sidecar: { sideModel: async () => ({ endpoint: `http://127.0.0.1:${port}/v1`, id: "judge", timeoutMs: 5000 }) } });
  const id = await t.newSession();
  await t.sidecar.handle(t.client, { method: "session/setMode", params: { sessionId: id, mode: "auto" } });
  await t.prompt(id, "push it");
  judge.close();
  const asked = t.events.filter((e) => e.type === "approval").map((e: any) => e.approval.command);
  assert.deepEqual(asked, ["git push origin main"], "only the push asked a human");
  const ap = t.events.find((e) => e.type === "approval") as any;
  assert.match(ap.approval.forceManual.join(" "), /git/);
});

test("tool rows record who approved them: auto mode, side model or the user", async () => {
  const { createServer } = await import("node:http");
  const judge = createServer((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ choices: [{ message: { content: "approve" } }] })); });
  await new Promise<void>((r) => judge.listen(0, "127.0.0.1", () => r()));
  const port = (judge.address() as any).port;
  const llm = new FnLlm((_m, n) => (n === 0 ? { calls: [{ name: "write_file", args: { path: "a.txt", content: "x" } }] }
    : n === 1 ? { calls: [{ name: "run_shell", args: { command: "echo ok" } }] }
    : n === 2 ? { calls: [{ name: "run_shell", args: { command: "git push origin main" } }] }
    : n === 3 ? { calls: [{ name: "list_dir", args: { path: "." } }] } : { content: "done" }));
  const t = setup(llm, { answer: () => ({ approved: true }), sidecar: { sideModel: async () => ({ endpoint: `http://127.0.0.1:${port}/v1`, id: "judge", timeoutMs: 5000 }) } });
  const id = await t.newSession();
  await t.sidecar.handle(t.client, { method: "session/setMode", params: { sessionId: id, mode: "auto" } });
  await t.prompt(id, "go");
  judge.close();
  const r = (await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any;
  const tools = r.items.filter((i: any) => i.kind === "tool").map((i: any) => [i.name, i.approvedBy ?? null]);
  assert.deepEqual(tools, [["write_file", "auto"], ["run_shell", "side-model"], ["run_shell", "user"], ["list_dir", null]]);
});

test("read_chat: chats of the same project freely; another project's chat only with approval (also in auto mode)", async () => {
  let same = "", other = "", self = "";
  const seen: string[] = [];
  const toolText = (m: ChatMessage[]) => { const t = m[m.length - 1]; return t.role === "tool" ? String(t.content) : ""; };
  const ids = () => [same, other, other, self, "s-nothere-abc123"];
  const llm = new FnLlm((m, n) => {
    if (n < 2) return { content: "noted" };
    const k = n - 2;
    if (k % 2 === 0) return { calls: [{ name: "read_chat", args: { id: ids()[k / 2] } }] };
    seen.push(toolText(m));
    return { content: "ok" };
  });
  let approvals = 0;
  const t = setup(llm, { answer: () => ({ approved: ++approvals === 1 }) });
  same = await t.newSession();
  await t.prompt(same, "My numbers are 4, 8 and 15");
  const elsewhere = mkdtempSync(join(tmpdir(), "climber-fws-other-"));
  await t.sidecar.handle(t.client, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws, elsewhere] } });
  other = ((await t.sidecar.handle(t.client, { method: "session/new", params: { workspaceRoot: elsewhere } })) as any).session.id;
  await t.prompt(other, "Secret plan: 16, 23, 42");
  self = await t.newSession();
  await t.sidecar.handle(t.client, { method: "session/setMode", params: { sessionId: self, mode: "auto" } });
  for (const text of ["read the same-project chat", "read the other project's chat", "again", "read this chat", "read a missing chat"]) await t.prompt(self, text);
  assert.equal(approvals, 2, "only the two reads of the other project's chat asked, also in auto mode");
  assert.match(seen[0], /User: My numbers are 4, 8 and 15/);
  assert.match(seen[0], /Assistant: noted/);
  assert.match(seen[1], /User: Secret plan: 16, 23, 42/);
  assert.match(seen[2], /denied/i);
  assert.doesNotMatch(seen[2], /16, 23, 42/);
  assert.match(seen[3], /User: read the same-project chat/);
  assert.match(seen[4], /no chat with the ID s-nothere-abc123/);
  const ap = t.events.find((e) => e.type === "approval") as any;
  assert.equal(ap.approval.kind, "read");
  assert.deepEqual(ap.approval.forceManual, ["reads a chat from another project"]);
});

test("steering: a message sent while the agent works reaches it before its next step; nothing is cancelled", async () => {
  let id = "";
  const seen: string[] = [];
  const lastText = (m: ChatMessage[]) => contentText(m[m.length - 1].content as any);
  const steer = (text: string) => { void t.sidecar.handle(t.client, { method: "session/prompt", params: { sessionId: id, text } }); };
  const llm = new FnLlm((m, n) => {
    if (n === 0) { steer("also add a README"); return { calls: [{ name: "list_dir", args: { path: "." } }] }; }
    if (n === 1) { seen.push(lastText(m)); return { content: "listed" }; }
    if (n === 2) { steer("and say hello"); return { content: "first answer" }; } // during the final answer
    if (n === 3) { seen.push(lastText(m)); return { content: "hello" }; }
    return { content: `notes: ${lastText(m)}` };
  });
  const t = setup(llm);
  id = await t.newSession();
  await t.prompt(id, "list the files");
  await t.prompt(id, "summarize");
  assert.match(seen[0], /while you were working[\s\S]*also add a README/);
  assert.match(seen[1], /while you were working[\s\S]*and say hello/);
  const r = (await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any;
  const users = r.items.filter((i: any) => i.kind === "user").map((i: any) => i.text);
  assert.deepEqual(users, ["list the files", "also add a README", "summarize", "and say hello"], "each message shown once, when it was sent");
  assert.ok(!r.items.some((i: any) => i.kind === "notice" && /Cancelled/.test(i.text)), "nothing was cancelled");
});

test("steering then Stop: the unsent message reaches the model with the next prompt", async () => {
  let id = "";
  let release: () => void = () => {};
  const llm: Llm = {
    info: { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false },
    calls: 0,
    async stream(messages: ChatMessage[], _t: unknown, h: StreamHandlers) {
      const n = (this as any).calls++;
      if (n === 0) {
        void t.sidecar.handle(t.client, { method: "session/prompt", params: { sessionId: id, text: "use tabs, not spaces" } });
        await new Promise<void>((r) => { release = r; });
        throw new Error("aborted");
      }
      const text = contentText(messages[messages.length - 1].content as any);
      h.onContent?.(text);
      return { content: text, reasoning: "", finishReason: "stop", promptTokens: 1, completionTokens: 1, tokPerSec: 1, toolCalls: [] };
    },
  } as any;
  const t = setup(llm);
  id = await t.newSession();
  const first = t.prompt(id, "start");
  for (let i = 0; i < 100 && !(t.events.some((e) => e.type === "item" && (e as any).item.text === "use tabs, not spaces")); i++) await new Promise((r) => setTimeout(r, 10));
  await t.sidecar.handle(t.client, { method: "session/cancel", params: { sessionId: id } });
  release();
  await first;
  const out = await t.prompt(id, "go on");
  assert.match(out, /before they stopped you:[\s\S]*use tabs, not spaces[\s\S]*go on/);
});

test("context usage is updated while the model is still generating", async () => {
  const llm: Llm = {
    info: { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false },
    async stream(_m: ChatMessage[], _t: unknown, h: StreamHandlers) {
      h.onProgress?.(5000, 50);
      await new Promise((r) => setTimeout(r, 150)); // let the status flush
      return { content: "done", reasoning: "", finishReason: "stop", promptTokens: 900, completionTokens: 5001, tokPerSec: 50, toolCalls: [] };
    },
  } as any;
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "x".repeat(7000));
  const used = t.events.filter((e) => e.type === "status" && (e as any).status.busy).map((e: any) => e.status.ctx?.used ?? 0);
  const estimate = used.find((u) => u > 0) ?? 0;
  assert.ok(estimate >= 2000, `estimate of the prompt (7000 characters + system prompt) before any output (${used})`);
  assert.ok(used.includes(estimate + 5000), `estimate + generated tokens while generating (${used})`);
});

test("status: waiting for the model, reading the prompt with its progress, then thinking", async () => {
  const pause = () => new Promise((r) => setTimeout(r, 150)); // let the status flush
  const llm: Llm = {
    info: { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false },
    async stream(_m: ChatMessage[], _t: unknown, h: StreamHandlers) {
      h.onPrompt?.({ total: 50_000, cached: 10_000, processed: 10_000, ms: 0 }); await pause();
      h.onPrompt?.({ total: 50_000, cached: 10_000, processed: 20_000, ms: 8000 }); await pause();
      h.onReasoning?.("let me see"); await pause();
      h.onContent?.("done"); await pause();
      return { content: "done", reasoning: "let me see", finishReason: "stop", promptTokens: 50_000, completionTokens: 5, tokPerSec: 50, toolCalls: [] };
    },
  } as any;
  const t = setup(llm);
  await t.prompt(await t.newSession(), "hi");
  const seen = t.events.filter((e) => e.type === "status").map((e: any) => e.status);
  const lines = seen.map((s) => s.line).filter((l, i, a) => l && l !== a[i - 1]);
  assert.deepEqual(lines, ["starting…", "waiting for the model…", "reading the prompt… 0% · 0 of 40k tokens",
    "reading the prompt… 25% · 1,250 tokens/s · 10k of 40k tokens", "let me see", "writing…"]);
  const at = (re: RegExp) => seen.find((s) => re.test(s.line));
  assert.deepEqual(at(/25%/).reading, { done: 10_000, total: 40_000, cached: 10_000, pct: 25, tokPerSec: 1250 });
  assert.equal(at(/25%/).phase, "reading");
  assert.equal(at(/25%/).ctx.used, 50_000, "the exact size of the prompt");
  assert.equal(at(/let me see/).phase, "thinking");
  assert.ok(!at(/let me see/).reading && !at(/writing/).reading, "gone once the model answers");
});

test("session list: waiting for approval / question, last model; search finds titles and text", async () => {
  const llm = new FnLlm((_m, n) => n === 0 ? { calls: [{ name: "ask_user", args: { question: "Tabs or spaces?" } }] }
    : n === 1 ? { calls: [{ name: "run_shell", args: { command: "echo hi" } }] } : { content: "done" });
  const t = setup(llm, { answer: () => null }); // approvals stay open
  const q = await t.newSession();
  await t.prompt(q, "Format the dungeon crawler");
  const a = await t.newSession();
  void t.sidecar.handle(t.client, { method: "session/prompt", params: { sessionId: a, text: "run something" } });
  for (let i = 0; i < 100 && !t.events.some((e) => e.type === "approval"); i++) await new Promise((r) => setTimeout(r, 10));
  const list = ((await t.sidecar.handle(t.client, { method: "session/list", params: {} })) as any).sessions;
  const by = (id: string) => list.find((x: any) => x.id === id);
  assert.equal(by(q).waiting, "question");
  assert.equal(by(a).waiting, "approval");
  assert.equal(by(q).model, "fake");
  const found = ((await t.sidecar.handle(t.client, { method: "session/search", params: { query: "DUNGEON" } })) as any).sessions;
  assert.deepEqual(found.map((x: any) => x.id), [q]);
  assert.match(found[0].snippet, /dungeon crawler/);
  assert.deepEqual(((await t.sidecar.handle(t.client, { method: "session/search", params: { query: "nothing like this" } })) as any).sessions, []);
  await t.sidecar.handle(t.client, { method: "session/cancel", params: { sessionId: a } });
});

test("a device can archive and restore a chat", async () => {
  const t = setup(new FnLlm(() => ({ content: "hi" })));
  await t.sidecar.handle(t.client, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws] } });
  const id = await t.newSession();
  const device = t.sidecar.addClient("relay", () => {});
  await t.sidecar.handle(device, { method: "session/archive", params: { sessionId: id } });
  assert.equal(((await t.sidecar.handle(device, { method: "session/open", params: { sessionId: id } })) as any).session.archived, true);
  const r = (await t.sidecar.handle(device, { method: "session/restore", params: { sessionId: id } })) as any;
  assert.equal(r.session.archived, false);
  assert.equal(await t.prompt(id, "hello again"), "hi");
});

test("thinking level per chat: offered levels only, sent with every model call, inherited by subagents", async () => {
  const sent: (string | undefined)[] = [];
  const llm: Llm = {
    info: { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false, thinking: { levels: ["low", "high", "xhigh"], default: "xhigh" } },
    async stream(_m: ChatMessage[], _t: unknown, _h: StreamHandlers, _s?: AbortSignal, opts?: { thinking?: string }) {
      sent.push(opts?.thinking);
      return { content: "ok", reasoning: "", finishReason: "stop", promptTokens: 1, completionTokens: 1, tokPerSec: 1, toolCalls: [] };
    },
  } as any;
  const t = setup(llm);
  const id = await t.newSession();
  const before = (await t.sidecar.handle(t.client, { method: "session/thinking", params: { sessionId: id } })) as any;
  assert.deepEqual(before, { level: "xhigh", levels: ["low", "high", "xhigh"], default: "xhigh", chosen: null });
  await assert.rejects(t.sidecar.handle(t.client, { method: "session/setThinking", params: { sessionId: id, level: "max" } }), /offers low, high, xhigh/);
  const set = (await t.sidecar.handle(t.client, { method: "session/setThinking", params: { sessionId: id, level: "low" } })) as any;
  assert.equal(set.level, "low");
  await t.prompt(id, "hi");
  await t.sidecar.handle(t.client, { method: "session/setThinking", params: { sessionId: id, level: "default" } });
  await t.prompt(id, "again");
  assert.deepEqual(sent, ["low", undefined], "the chosen level, then none (the relay applies the default)");
});

test("allow all: nothing asks, except Climber's own settings and failed hooks", async () => {
  const llm = new FnLlm((_m, n) => (n === 0 ? { calls: [
      { name: "run_shell", args: { command: "git push origin main" } },
      { name: "run_shell", args: { command: "ls .." } },             // outside the project
      { name: "write_file", args: { path: "a.txt", content: "x" } },
      { name: "run_shell", args: { command: "echo x >> ~/.climber/config.json" } },
    ] } : { content: "done" }));
  const t = setup(llm, { answer: () => ({ approved: false }) });
  const id = await t.newSession();
  await t.sidecar.handle(t.client, { method: "session/setMode", params: { sessionId: id, mode: "all" } });
  await t.prompt(id, "go");
  const asked = t.events.filter((e) => e.type === "approval").map((e: any) => e.approval.command ?? e.approval.path);
  assert.deepEqual(asked, ["echo x >> ~/.climber/config.json"], "only the change to Climber's own settings asked");
  const r = (await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any;
  assert.equal(r.session.approvalMode, "all");
  assert.deepEqual(r.items.filter((i: any) => i.kind === "tool").map((i: any) => i.approvedBy ?? i.status), ["all", "all", "all", "denied"]);
});

test("status timer: checks go to the status panel, approvals are remembered, skipped while busy, DONE ends it", async () => {
  let checks = 0;
  const llm = new FnLlm((m) => {
    const last = contentText(m[m.length - 1].content as any);
    if (/Status check from your timer/.test(last)) { checks++; return { calls: [{ name: "run_shell", args: { command: "echo 62" } }] }; }
    if (m[m.length - 1].role === "tool" && m.some((x) => /Status check from your timer/.test(contentText(x.content as any)))) {
      // The first check gives no PROGRESS line, so its "62 %" must not become a bar; the last one gives one first.
      return { content: checks >= 2 ? "PROGRESS: 100 %\nDONE: download finished, 29.7 GB" : "62 % · 18.4/29.7 GB" };
    }
    return { content: "ok, downloading qwen5.gguf" };
  });
  let asked = 0;
  const t = setup(llm, { answer: () => { asked++; return { approved: true }; } });
  const id = await t.newSession();
  await t.prompt(id, "download the model");
  const before = ((await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any).session;
  const { timer } = (await t.sidecar.handle(t.client, { method: "timer/create", params: { sessionId: id, everyMinutes: 0.1, forMinutes: 30, task: "check the download" } })) as any;
  assert.equal(timer.everyMs, 60_000, "at least one minute");
  const settle = async () => { for (let i = 0; i < 200 && (t.sidecar.agent as any).statusRuns.size; i++) await new Promise((r) => setTimeout(r, 10)); };
  await t.sidecar.watchers.tick(Date.now() + 61_000); await settle();
  let r = (await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any;
  assert.equal(r.panel.at(-1).text, "62 % · 18.4/29.7 GB");
  assert.equal(r.panel.at(-1).progress, undefined, "no bar guessed from a timer's line");
  assert.equal(r.panel.at(-1).phase, "⏰ Download", "short name from the task");
  const row = r.items.find((i: any) => i.name === "status_timer");
  assert.equal(row.title, "⏰ Download");
  assert.match(row.summary, /62 %.*1 check/);
  assert.equal(r.items.filter((i: any) => i.kind === "user").length, 1, "nothing added to the chat but the row");
  assert.equal(asked, 1, "the first check's command asked");
  // Busy chat: the tick is skipped, not queued.
  (t.sidecar.agent as any).runs.set(id, { abort: new AbortController(), status: {} });
  await t.sidecar.watchers.tick(Date.now() + 122_000); await settle();
  (t.sidecar.agent as any).runs.delete(id);
  assert.equal(t.sidecar.watchers.get(timer.id)!.skipped, 1);
  // Next check: the same command runs without asking (remembered); DONE ends the timer.
  await t.sidecar.watchers.tick(Date.now() + 183_000); await settle();
  assert.equal(asked, 1, "approved before: not asked again");
  r = (await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any;
  assert.equal(r.panel.at(-1).text, "download finished, 29.7 GB");
  assert.equal(r.panel.at(-1).progress, 100, "the check's own PROGRESS line is the bar, wherever it stands");
  assert.equal(t.sidecar.watchers.get(timer.id), undefined, "DONE stopped the timer");
  assert.equal(r.items.find((i: any) => i.name === "status_timer").timer.ended, "finished");
  const ov = (await t.sidecar.handle(t.client, { method: "status/overview", params: {} })) as any;
  assert.equal(ov.sessions[0].id, id);
  assert.equal(ov.sessions[0].entries.at(-1).text, "download finished, 29.7 GB");
  assert.equal(t.sidecar.store.all().filter((x) => x.parentId === id).length, 0, "check sessions are removed");
  assert.equal(before.approvalMode, "manual");
});

test("status/dismiss removes one status entry or all of a chat's", async () => {
  const llm = new FnLlm((_m, n) => (n === 0 ? { calls: [{ name: "update_status", args: { phase: "a", text: "80 % first" } }, { name: "update_status", args: { phase: "b", text: "second", progress: 40 } }] } : { content: "ok" }));
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "go");
  let r = (await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any;
  assert.equal(r.panel.length, 2);
  assert.equal(r.panel[0].progress, undefined, "no bar guessed from the text");
  assert.equal(r.panel[1].progress, 40, "explicit progress");
  assert.deepEqual(await t.sidecar.handle(t.client, { method: "status/dismiss", params: { sessionId: id, at: r.panel[0].at, text: "80 % first" } }), { removed: 1 });
  r = (await t.sidecar.handle(t.client, { method: "session/open", params: { sessionId: id } })) as any;
  assert.deepEqual(r.panel.map((e: any) => e.text), ["second"]);
  await t.sidecar.handle(t.client, { method: "status/dismiss", params: { sessionId: id } });
  assert.equal(((await t.sidecar.handle(t.client, { method: "status/overview", params: {} })) as any).sessions.length, 0, "no card left");
});

test("timer bars guessed by older versions are removed once; deliberate bars stay", async () => {
  const t = setup(new FnLlm(() => ({ content: "ok" })));
  const id = await t.newSession();
  const s = t.sidecar.store.get(id)!;
  s.panel = [{ at: 1, phase: "⏰ Download", text: "62 % · 18/29 GB", progress: 62 }, { at: 2, phase: "benchmarking", text: "3 of 8", progress: 37.5 }];
  t.sidecar.store.saveNow(s);
  const marker = join(t.dataDir, "status-bars-deliberate");
  assert.ok(existsSync(marker), "a new data folder needs no cleanup later");
  rmSync(marker); // as on a laptop that ran an older version
  const again = createSidecar({ dataDir: t.dataDir, version: "0.3.0", build: "test", getLlm: async () => null, watcherIntervalMs: null });
  assert.deepEqual(again.store.get(id)!.panel!.map((e) => e.progress), [undefined, 37.5], "the timer's guessed bar is gone, the agent's stays");
  const later = again.store.get(id)!;
  later.panel = [...later.panel!, { at: 3, phase: "⏰ Download", text: "20/29 GB", progress: 69 }];
  again.store.saveNow(later);
  const third = createSidecar({ dataDir: t.dataDir, version: "0.3.0", build: "test", getLlm: async () => null, watcherIntervalMs: null });
  assert.equal(third.store.get(id)!.panel!.at(-1)!.progress, 69, "a deliberate timer bar survives the next start");
});

test("a folder removed from a VS Code window is no longer open for the phone", async () => {
  const t = setup(new FnLlm(() => ({ content: "hi" })));
  const second = mkdtempSync(join(tmpdir(), "climber-fws4-"));
  await t.sidecar.handle(t.client, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws, second] } });
  const phone = t.sidecar.addClient("relay", () => {});
  await t.sidecar.handle(phone, { method: "session/new", params: { workspaceRoot: second } });
  await t.sidecar.handle(t.client, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws] } });
  const ws = (await t.sidecar.handle(phone, { method: "workspaces/list", params: {} })) as any;
  assert.deepEqual(ws.workspaces.map((w: string) => w.toLowerCase()), [t.ws.toLowerCase()]);
  await assert.rejects(t.sidecar.handle(phone, { method: "session/new", params: { workspaceRoot: second } }), /not open in VS Code/);
});

test("ask_user: the turn ends with the question, the next message answers it", async () => {
  const llm = new FnLlm((m, n) => {
    if (n === 0) return { calls: [{ name: "ask_user", args: { question: "Which database?", options: ["SQLite", "Postgres"] } }] };
    return { content: `ok, using ${lastUser(m)}` };
  });
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "set up storage");
  const s = t.sidecar.store.get(id)!;
  const q = s.items.find((i) => i.kind === "question") as any;
  assert.equal(q.text, "Which database?");
  assert.deepEqual(q.options, ["SQLite", "Postgres"]);
  assert.equal(s.pendingQuestion, q.id);
  assert.equal(llm.calls, 1, "no further model call after the question");
  assert.equal(t.sidecar.agent.isBusy(id), false);
  assert.equal(await t.prompt(id, "Postgres"), "ok, using Postgres");
  assert.equal((s.items.find((i) => i.id === q.id) as any).answer, "Postgres");
  assert.equal(s.pendingQuestion, undefined);
  // The tool call got its result (history stays valid for the next request).
  assert.ok(s.messages.some((m: any) => m.role === "tool" && /answer arrives/.test(String(m.content))));
});

test("undo: an applied edit is restored from its snapshot; later changes block the undo", async () => {
  const llm = new FnLlm((m, n) => {
    if (n === 0) return { calls: [{ name: "read_file", args: { path: "a.txt" } }] };
    if (n === 1) return { calls: [{ name: "edit_file", args: { path: "a.txt", old_string: "one", new_string: "ONE" } }] };
    if (n === 2) return { content: "edited" };
    if (n === 3) return { calls: [{ name: "write_file", args: { path: "new.txt", content: "fresh\n" } }] };
    if (n === 4) return { content: "created" };
    return { content: `notes: ${lastUser(m).slice(0, 60)}` };
  });
  const t = setup(llm);
  writeFileSync(join(t.ws, "a.txt"), "one\ntwo\n");
  const id = await t.newSession();
  await t.prompt(id, "edit a");
  const s = t.sidecar.store.get(id)!;
  const edit = s.items.find((i) => i.kind === "tool" && i.name === "edit_file") as any;
  assert.ok(edit.undo, "the applied edit has a snapshot");
  await t.sidecar.handle(t.client, { method: "edit/undo", params: { sessionId: id, itemId: edit.id } });
  assert.equal(readFileSync(join(t.ws, "a.txt"), "utf8"), "one\ntwo\n");
  assert.equal((s.items.find((i) => i.id === edit.id) as any).undone, true);
  await assert.rejects(t.sidecar.handle(t.client, { method: "edit/undo", params: { sessionId: id, itemId: edit.id } }), /already undone/);

  await t.prompt(id, "create one");
  const created = [...s.items].reverse().find((i) => i.kind === "tool" && i.name === "write_file") as any;
  writeFileSync(join(t.ws, "new.txt"), "changed by me\n");
  await assert.rejects(t.sidecar.handle(t.client, { method: "edit/undo", params: { sessionId: id, itemId: created.id } }), /changed since/);
  writeFileSync(join(t.ws, "new.txt"), "fresh\n");
  await t.sidecar.handle(t.client, { method: "edit/undo", params: { sessionId: id, itemId: created.id } });
  assert.equal(existsSync(join(t.ws, "new.txt")), false, "a created file is removed again");
  // The model hears about the undo with the next message.
  assert.match(await t.prompt(id, "next"), /notes: \[Climber: the user undid your change to new\.txt/);
});

test("git commit approval lists the staged files and is void if they change before it runs", async () => {
  const { execFileSync } = await import("node:child_process");
  const cmd = "git -c user.name=t -c user.email=t@example.com commit -m first";
  const llm = new FnLlm((_m, n) => (n % 2 === 0 ? { calls: [{ name: "run_shell", args: { command: cmd } }] } : { content: "done" }));
  let sneak = false;
  const t = setup(llm, { answer: () => {
    if (sneak) { writeFileSync(join(t.ws, "b.txt"), "b"); execFileSync("git", ["add", "b.txt"], { cwd: t.ws }); }
    return {};
  } });
  execFileSync("git", ["init", "-q"], { cwd: t.ws });
  writeFileSync(join(t.ws, "a.txt"), "a");
  execFileSync("git", ["add", "a.txt"], { cwd: t.ws });
  const id = await t.newSession();
  sneak = true;
  await t.prompt(id, "commit");
  const ap = t.events.find((e) => e.type === "approval") as any;
  assert.match(ap.approval.detail, /Files in this commit \(1\):\nA\s+a\.txt/);
  const row = t.sidecar.store.get(id)!.items.find((i) => i.kind === "tool" && i.name === "run_shell") as any;
  assert.equal(row.status, "error");
  assert.match(row.summary, /staged files or the push target changed/);
  sneak = false;
  await t.prompt(id, "commit again");
  assert.match(execFileSync("git", ["log", "--oneline"], { cwd: t.ws, encoding: "utf8" }), /first/);
});

test("host access: off by default, per-session opt-in lifts the workspace boundary", async () => {
  const outside = mkdtempSync(join(tmpdir(), "climber-out-"));
  writeFileSync(join(outside, "secret.txt"), "outside content");
  const target = join(outside, "secret.txt").replace(/\\/g, "/");
  const llm = new FnLlm((m, n) => (n % 2 === 0 ? { calls: [{ name: "read_file", args: { path: target } }] } : { content: String(lastTool(m)?.content ?? "").slice(0, 60) }));
  const t = setup(llm);
  const id = await t.newSession();
  assert.match(await t.prompt(id, "read it"), /outside the workspace/);
  const r = (await t.sidecar.handle(t.client, { method: "session/setHostAccess", params: { sessionId: id, on: true } })) as any;
  assert.equal(r.session.hostAccess, true);
  assert.match(await t.prompt(id, "read it now"), /outside content/);
  await t.sidecar.handle(t.client, { method: "session/setHostAccess", params: { sessionId: id, on: false } });
  assert.equal(t.sidecar.store.get(id)!.hostAccess, undefined);
  assert.match(await t.prompt(id, "and again"), /outside the workspace/);
});

test("subagentMode continue: the main agent goes on, the report arrives later as a wake-up", async () => {
  const llm = new FnLlm((m) => {
    if (isSub(m)) return { content: "sub report: found 3 files" };
    const u = lastUser(m);
    if (/Background subagent finished/.test(u)) return { content: `main got: ${/found \d files/.exec(u)?.[0]}` };
    if (lastTool(m)) return { content: "main continues" };
    return { calls: [{ name: "spawn_subagent", args: { task: "count files" } }] };
  });
  (llm.info as any).subagentMode = "continue";
  const t = setup(llm);
  const id = await t.newSession();
  assert.equal(await t.prompt(id, "research"), "main continues");
  for (let i = 0; i < 200 && !t.events.some((e) => e.type === "turn-end" && /main got/.test(e.text)); i++) await wait(10);
  const end = t.events.filter((e) => e.type === "turn-end").pop() as any;
  assert.equal(end.text, "main got: found 3 files");
  const row = t.sidecar.store.get(id)!.items.find((i) => i.kind === "tool" && i.name === "spawn_subagent") as any;
  assert.equal(row.status, "ok");
  assert.match(row.summary, /sub report/);
});

test("subagentMode wait (default): the main agent gets the report as the tool result", async () => {
  const llm = new FnLlm((m) => (isSub(m) ? { content: "sub report" } : lastTool(m) ? { content: `main: ${String(lastTool(m)!.content).slice(0, 40)}` } : { calls: [{ name: "spawn_subagent", args: { task: "x" } }] }));
  const t = setup(llm);
  const id = await t.newSession();
  assert.equal(await t.prompt(id, "go"), "main: Subagent report:\nsub report");
});

test("protocol: a client older than the previous protocol is refused with an update hint", async () => {
  const t = setup(new FnLlm(() => ({ content: "hi" })));
  const c = t.sidecar.addClient("test", () => {});
  await assert.rejects(t.sidecar.handle(c, { method: "initialize", params: { kind: "vscode", protocol: 1 } }), /update the Climber extension/);
  const ok = (await t.sidecar.handle(c, { method: "initialize", params: { kind: "vscode" } })) as any; // no number = protocol 2
  assert.equal(typeof ok.protocol, "number");
  await assert.rejects(t.sidecar.handle(c, { method: "no/such" }), /may be older than this client/);
});

test("attach_image: a workspace image is shown in the chat and to a vision model", async () => {
  let sawImage = false;
  const llm = new FnLlm((m, n) => {
    if (n === 0) return { calls: [{ name: "attach_image", args: { path: "shots/start.png", caption: "Start screen" } }] };
    if (n === 1) { sawImage = m.some((x: any) => Array.isArray(x.content) && x.content.some((p: any) => p.type === "image_url")); return { calls: [{ name: "attach_image", args: { path: "notes.txt" } }] }; }
    if (n === 2) return { calls: [{ name: "attach_image", args: { path: "../outside.png" } }] };
    return { content: "done" };
  });
  (llm.info as any).vision = true;
  const t = setup(llm);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(t.ws, "shots"));
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201f5a6b3f60000000049454e44ae426082", "hex");
  writeFileSync(join(t.ws, "shots", "start.png"), png);
  writeFileSync(join(t.ws, "notes.txt"), "x");
  const id = await t.newSession();
  await t.prompt(id, "show me");
  const rows = t.sidecar.store.get(id)!.items.filter((i) => i.kind === "tool" && i.name === "attach_image") as any[];
  // The picture is a blob the row refers to; clients fetch it when they show the row.
  assert.equal(rows[0].image, undefined);
  assert.deepEqual({ mime: rows[0].imageRef.mime, bytes: rows[0].imageRef.bytes }, { mime: "image/png", bytes: png.length });
  assert.ok(t.sidecar.blobs.get(rows[0].imageRef.hash)!.equals(png));
  const shown = await t.sidecar.handle(t.client, { method: "session/image", params: { sessionId: id, itemId: rows[0].id } }) as any;
  assert.equal(shown.dataUrl, `data:image/png;base64,${png.toString("base64")}`);
  assert.match(rows[0].summary, /Start screen/);
  assert.ok(sawImage, "the vision model got the image");
  assert.equal(rows[1].status, "error"); assert.match(rows[1].summary, /PNG, JPEG/);
  assert.equal(rows[2].status, "error"); assert.match(rows[2].summary, /outside the workspace/);
});

test("system prompt: ask_user on ambiguity, attach_image, Windows path hint", async () => {
  const { buildSystemPrompt } = await import("../prompt.js");
  const p = buildSystemPrompt({ workspaceRoot: mkdtempSync(join(tmpdir(), "climber-p-")), modelId: "m", skills: [], memory: "", summary: null } as any);
  assert.match(p, /ask with ask_user/);
  assert.match(p, /attach_image/);
  if (process.platform === "win32") assert.match(p, /Windows programs you start from it/);
});

test("auto-compaction: at the model's threshold older messages become a summary; the chat goes on", async () => {
  const llm = new FnLlm((m) => ({ content: `answer ${m.filter((x) => x.role === "user").length}` }));
  llm.info = { ...llm.info, contextSize: 120, compactionPct: 80 } as any; // each turn reports 110 tokens -> over 96
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "first request");
  const s = t.sidecar.store.get(id)!;
  assert.equal(s.summary, null, "below the threshold before the first answer");
  await t.prompt(id, "second request");
  assert.equal(s.summary, "summary", "the model's summary replaced the older messages");
  assert.ok(!s.messages.some((m) => m.role === "user" && /first request/.test(String(m.content))));
  assert.ok(s.items.some((i) => i.kind === "notice" && /Context compacted/.test(i.text)));
  assert.match(await t.prompt(id, "third request"), /^answer/);
});

test("write guard survives a sidecar restart: files read before it can be written after it", async () => {
  const llm = new FnLlm((m, n) => {
    if (n === 0) return { calls: [{ name: "read_file", args: { path: "game.html" } }] };
    if (n === 1) return { content: "read it" };
    if (n === 2) return { calls: [{ name: "write_file", args: { path: "game.html", content: "<p>3D</p>\n" } }] };
    return { content: String(lastTool(m)?.content ?? "").slice(0, 60) };
  });
  const t = setup(llm);
  writeFileSync(join(t.ws, "game.html"), "<p>2D</p>\n");
  const id = await t.newSession();
  await t.prompt(id, "look at it");
  t.sidecar.store.flush();
  // A new sidecar on the same data (a restart) continues the chat.
  const again = createSidecar({ dataDir: t.dataDir, version: "0.3.0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, resumeDelayMs: 0 });
  const c = again.addClient("test", (_sid, ev) => { if (ev.type === "approval") void again.handle(c, { method: "approval/respond", params: { id: ev.approval.id, approved: true } }); });
  c.kind = "vscode"; c.workspaces.add(t.ws);
  const r = (await again.handle(c, { method: "session/prompt", params: { sessionId: id, text: "now make it 3D", wait: true } })) as any;
  assert.doesNotMatch(r.text, /read .* before changing it/);
  assert.equal(readFileSync(join(t.ws, "game.html"), "utf8"), "<p>3D</p>\n");
});

test("screenshots: auto mode needs no approval; asking for an image file's window attaches the file", async () => {
  let n = 0;
  const llm = new FnLlm(() => (n++ === 0 ? { calls: [{ name: "screenshot", args: { window: "shot_game.png", store: true } }] } : { content: "done" }));
  const t = setup(llm, { answer: () => null }); // nobody answers: an approval would hang the turn
  writeFileSync(join(t.ws, "shot_game.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  const id = await t.newSession();
  await t.prompt(id, "show me the game");
  const row = t.sidecar.store.get(id)!.items.find((i) => i.kind === "tool" && i.name === "screenshot") as any;
  assert.equal(row.status, "ok");
  assert.equal(row.imageRef.mime, "image/png");
  assert.ok(t.sidecar.blobs.has(row.imageRef.hash));
  assert.ok(!t.events.some((e) => e.type === "approval"), "no approval for a workspace image");
});

test("background subagents cut off by a restart: the row says so and the agent is told", async () => {
  const llm = new FnLlm((m) => (/Background subagent interrupted/.test(lastUser(m)) ? { content: "will restart it" } : { content: "ok" }));
  const t = setup(llm);
  const id = await t.newSession();
  const s = t.sidecar.store.get(id)!;
  // As left behind by a sidecar that stopped while a background subagent ran.
  s.items.push({ id: "t-spawn", kind: "tool", at: Date.now(), name: "spawn_subagent", title: "Subagent", status: "ok", summary: "running in the background" });
  s.backgroundTasks = [{ itemId: "t-spawn", task: "count the files", startedAt: Date.now() }];
  t.sidecar.store.saveNow(s); t.sidecar.store.flush();
  const again = createSidecar({ dataDir: t.dataDir, version: "0.3.0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, resumeDelayMs: 0 });
  const s2 = again.store.get(id)!;
  assert.equal(s2.backgroundTasks, undefined);
  assert.match((s2.items.find((i) => i.id === "t-spawn") as any).summary, /interrupted/);
  assert.match(String(s2.wakes?.[0]), /count the files/);
  const evs: any[] = [];
  const c = again.addClient("test", (_sid, ev) => evs.push(ev));
  await again.handle(c, { method: "session/open", params: { sessionId: id } });
  await again.handle(c, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws] } });
  for (let i = 0; i < 100 && !evs.some((e) => e.type === "turn-end"); i++) await wait(10);
  assert.equal(evs.find((e) => e.type === "turn-end")?.text, "will restart it");
});

test("undo a subagent's edit from the parent's row; the main agent is told", async () => {
  const llm = new FnLlm((m) => {
    if (isSub(m)) {
      if (!lastTool(m)) return { calls: [{ name: "write_file", args: { path: "notes.md", content: "by the subagent\n" } }] };
      return { content: "wrote notes.md" };
    }
    if (/undid a subagent's change/.test(lastUser(m))) return { content: "noted the undo" };
    if (!m.some((x) => x.role === "tool")) return { calls: [{ name: "spawn_subagent", args: { task: "write notes" } }] };
    return { content: "done" };
  });
  const t = setup(llm);
  const id = await t.newSession();
  await t.prompt(id, "delegate it");
  assert.equal(readFileSync(join(t.ws, "notes.md"), "utf8"), "by the subagent\n");
  const row = t.sidecar.store.get(id)!.items.find((i) => i.kind === "tool" && i.name === "spawn_subagent") as any;
  assert.equal(row.subEdits?.length, 1);
  const e = row.subEdits[0];
  const phone = t.sidecar.addClient("relay", () => {});
  await t.sidecar.handle(phone, { method: "edit/undo", params: { sessionId: e.sessionId, itemId: e.itemId } });
  assert.equal(existsSync(join(t.ws, "notes.md")), false, "the created file is removed again");
  assert.equal((t.sidecar.store.get(id)!.items.find((i) => i.id === row.id) as any).subEdits[0].undone, true);
  assert.equal(await t.prompt(id, "anything else?"), "noted the undo");
});

test("diagnostics: clients/list shows each connection and its folders; devices learn the window count", async () => {
  const lines: string[] = [];
  const t = setup(new FnLlm(() => ({ content: "hi" })), { sidecar: { log: (...a: unknown[]) => lines.push(a.join(" ")) } });
  await t.sidecar.handle(t.client, { method: "initialize", params: { kind: "vscode", workspaces: [t.ws] } });
  const fileOnly = t.sidecar.addClient("test", () => {});
  await t.sidecar.handle(fileOnly, { method: "initialize", params: { kind: "vscode", workspaces: [] } });
  const r = (await t.sidecar.handle(fileOnly, { method: "clients/list", params: {} })) as any;
  assert.deepEqual(r.clients.filter((c: any) => c.kind === "vscode").map((c: any) => c.folders.length).sort(), [0, 1]);
  assert.ok(lines.some((l) => /connected with 0 folder\(s\) \(a window without a folder/.test(l)));
  t.sidecar.removeClient(t.client);
  assert.ok(lines.some((l) => /disconnected \(1 folder\(s\)\); now 1 VS Code window\(s\), folders: none/.test(l)));
  const ws = (await t.sidecar.handle(t.sidecar.addClient("relay", () => {}), { method: "workspaces/list", params: {} })) as any;
  assert.equal(ws.editors, 1); assert.deepEqual(ws.workspaces, []);
});
