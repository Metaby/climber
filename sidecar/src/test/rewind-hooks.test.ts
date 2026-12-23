import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createSidecar, type Client, type SidecarOptions } from "../server.js";
import { contentText, type ChatMessage, type Llm, type StreamHandlers, type StreamResult, type ToolSpec } from "../llm.js";
import type { SessionEvent } from "../agent.js";
import { matchesFile, normalizeHooks, runHook } from "../hooks.js";
import { sandboxEnv } from "../shell.js";

type Step = { content?: string; calls?: { name: string; args: Record<string, unknown> }[] };
class FnLlm implements Llm {
  info: any = { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false };
  seen: ChatMessage[][] = [];
  constructor(private next: (m: ChatMessage[], n: number) => Step) {}
  async stream(m: ChatMessage[], _t: ToolSpec[], h: StreamHandlers): Promise<StreamResult> {
    const n = this.seen.push(structuredClone(m)) - 1;
    const s = this.next(m, n);
    if (s.content) h.onContent?.(s.content);
    return { content: s.content ?? "", reasoning: "", finishReason: "stop", promptTokens: 100, completionTokens: 10, tokPerSec: 50,
      toolCalls: (s.calls ?? []).map((c, i) => ({ id: `c${n}-${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })) };
  }
  async complete(): Promise<string> { return "summary"; }
}
/** Steps in order; "ok" when they run out. */
const script = (steps: Step[]) => new FnLlm(() => steps.shift() ?? { content: "ok" });
const text = (m: ChatMessage[]) => m.map((x) => `${x.role}: ${contentText(x.content as any)}`).join("\n");
const lastTool = (m: ChatMessage[]) => String([...m].reverse().find((x) => x.role === "tool")?.content);

function setup(llm: Llm, sidecarOpts: Partial<SidecarOptions> = {}, answer: (ev: any) => boolean = () => true) {
  const dataDir = mkdtempSync(join(tmpdir(), "climber-rh-")), ws = mkdtempSync(join(tmpdir(), "climber-rhws-"));
  const sidecar = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, retryBaseMs: 5, relay: null, ...sidecarOpts });
  const events: SessionEvent[] = [];
  const client: Client = sidecar.addClient("test", (_s, ev) => {
    events.push(ev);
    if (ev.type === "approval") void sidecar.handle(client, { method: "approval/respond", params: { id: ev.approval.id, approved: answer(ev) } });
  });
  client.kind = "vscode"; client.workspaces.add(ws);
  const rpc = (method: string, params: Record<string, unknown> = {}) => sidecar.handle(client, { method, params }) as Promise<any>;
  const file = (n: string) => join(ws, n);
  return { sidecar, ws, dataDir, events, rpc, file, read: (n: string) => readFileSync(file(n), "utf8"),
    start: async () => (await rpc("session/new", { workspaceRoot: ws })).session.id as string,
    say: async (sessionId: string, t: string) => (await rpc("session/prompt", { sessionId, text: t, wait: true })).text as string,
    user: (id: string, t: string) => sidecar.store.get(id)!.items.find((i) => i.kind === "user" && i.text === t)!.id };
}
const node = (code: string, ...args: string[]) => [process.execPath, "-e", code, ...args];

// ---------------------------------------------------------------- rewind

test("rewind: chat and files go back to before a message; others' changes stay; the model is told", async () => {
  const llm = script([
    { calls: [{ name: "read_file", args: { path: "a.txt" } }] }, { content: "read" },
    { calls: [{ name: "edit_file", args: { path: "a.txt", old_string: "one", new_string: "two" } }, { name: "write_file", args: { path: "new.txt", content: "n" } }, { name: "write_file", args: { path: "mine.txt", content: "agent" } }] },
    { calls: [{ name: "edit_file", args: { path: "a.txt", old_string: "two", new_string: "three" } }, { name: "run_shell", args: { command: "echo hi" } }] }, { content: "changed" },
    { content: "third" },
  ]);
  const t = setup(llm);
  writeFileSync(t.file("a.txt"), "one\n");
  const id = await t.start();
  await t.say(id, "first"); await t.say(id, "second"); await t.say(id, "last");
  writeFileSync(t.file("mine.txt"), "agent + user");
  const point = t.user(id, "second");

  const info = await t.rpc("session/rewindInfo", { sessionId: id, itemId: point });
  assert.deepEqual(info.files.map((f: any) => [f.path, f.action]), [["a.txt", "restore"], ["new.txt", "delete"], ["mine.txt", "keep"]]);
  assert.deepEqual(info.commands, ["echo hi"]);
  assert.equal(t.read("a.txt"), "three\n", "the preview changes nothing");

  const r = await t.rpc("session/rewind", { sessionId: id, itemId: point, files: true });
  assert.equal(r.text, "second");
  assert.equal(t.read("a.txt"), "one\n");
  assert.equal(existsSync(t.file("new.txt")), false);
  assert.equal(t.read("mine.txt"), "agent + user", "the user's own change is never lost");
  assert.ok(t.events.some((e) => e.type === "reset"));
  const s = t.sidecar.store.get(id)!;
  assert.deepEqual(s.items.filter((i) => i.kind === "user").map((i: any) => i.text), ["first"]);

  await t.say(id, "other way");
  const sent = text(llm.seen.at(-1)!);
  assert.match(sent, /user: first/); assert.doesNotMatch(sent, /user: second|assistant: changed/);
  assert.match(sent, /took this chat back.*a\.txt.*mine\.txt.*echo hi/s);
  assert.match(sent, /other way/);
});

test("rewind: chat only leaves the files; an earlier rewind then keeps what no longer follows", async () => {
  const w = (from: string, to: string): Step => ({ calls: [{ name: "edit_file", args: { path: "a.txt", old_string: from, new_string: to } }] });
  const llm = script([{ calls: [{ name: "read_file", args: { path: "a.txt" } }] }, w("one", "two"), { content: "A" }, w("two", "three"), { content: "B" }]);
  const t = setup(llm);
  writeFileSync(t.file("a.txt"), "one\n");
  const id = await t.start();
  await t.say(id, "p1"); await t.say(id, "p2");
  await t.rpc("session/rewind", { sessionId: id, itemId: t.user(id, "p2"), files: false });
  assert.equal(t.read("a.txt"), "three\n");
  const info = await t.rpc("session/rewindInfo", { sessionId: id, itemId: t.user(id, "p1") });
  assert.equal(info.files[0].action, "keep");
});

test("rewind across a compaction and a restart brings the full messages back", async () => {
  const llm = script([]);
  const t = setup(llm);
  const id = await t.start();
  await t.say(id, "alpha"); await t.say(id, "beta"); await t.say(id, "gamma");
  const point = t.user(id, "beta");
  await t.rpc("session/compact", { sessionId: id });
  await t.say(id, "delta");
  await t.rpc("session/compact", { sessionId: id });
  assert.equal(t.sidecar.store.get(id)!.summary, "summary");
  t.sidecar.store.flush();

  const again = createSidecar({ dataDir: t.dataDir, version: "0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, relay: null });
  const c = again.addClient("test", () => {}); c.kind = "vscode"; c.workspaces.add(t.ws);
  await again.handle(c, { method: "session/rewind", params: { sessionId: id, itemId: point, files: true } });
  const s = again.store.get(id)!;
  assert.equal(s.summary, null);
  await again.handle(c, { method: "session/prompt", params: { sessionId: id, text: "new", wait: true } });
  const sent = text(llm.seen.at(-1)!);
  assert.match(sent, /user: alpha/); assert.doesNotMatch(sent, /beta|gamma|delta/);
  // Later compactions and rewinds count on from here.
  await again.handle(c, { method: "session/compact", params: { sessionId: id } });
  await again.handle(c, { method: "session/rewind", params: { sessionId: id, itemId: s.items.find((i) => i.kind === "user" && i.text === "alpha")!.id } });
  assert.equal(s.messages.length, 0);
});

test("rewind: a subagent's edits are put back, an answered question is open again, refused while working", async () => {
  let release = () => {};
  const llm = new FnLlm((m) => {
    if (String(m[0].content).includes("You are a subagent")) return m.at(-1)!.role === "tool" ? { content: "sub done" } : { calls: [{ name: "write_file", args: { path: "sub.txt", content: "s" } }] };
    const last = contentText(m.at(-1)!.content as any);
    if (last === "ask") return { calls: [{ name: "ask_user", args: { question: "Which?", options: ["x", "y"] } }] };
    if (last === "x") return { calls: [{ name: "spawn_subagent", args: { task: "write" } }] };
    return { content: "ok" };
  });
  const t = setup(llm);
  const id = await t.start();
  await t.say(id, "ask"); await t.say(id, "x");
  assert.equal(t.read("sub.txt"), "s");
  const s = t.sidecar.store.get(id)!;
  await t.rpc("session/rewind", { sessionId: id, itemId: t.user(id, "x"), files: true });
  assert.equal(existsSync(t.file("sub.txt")), false);
  const q = s.items.find((i) => i.kind === "question") as any;
  assert.equal(q.answer, undefined); assert.equal(s.pendingQuestion, q.id);

  const slow = setup({ info: llm.info, complete: async () => "", stream: () => new Promise((r) => { release = () => r({ content: "late", reasoning: "", finishReason: "stop", promptTokens: 1, completionTokens: 1, tokPerSec: 1, toolCalls: [] }); }) });
  const id2 = await slow.start();
  const turn = slow.say(id2, "go");
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(slow.rpc("session/rewind", { sessionId: id2, itemId: slow.user(id2, "go") }), /working/);
  release(); await turn;
});

// ---------------------------------------------------------------- hooks

test("hooks config: nothing by default; mistakes are named, a broken beforeCommand asks instead of being ignored", async () => {
  assert.deepEqual(normalizeHooks(undefined), { hooks: { beforeCommand: [], afterEdit: [], turnEnd: [], needsYou: [] }, problems: [] });
  const { hooks, problems } = normalizeHooks({ onEdit: [], afterEdit: [{ command: "npm test" }, { url: "http://x" }], beforeCommand: [{ match: "(", block: "no" }], turnEnd: { command: ["npm", "test"], retry: 99 } });
  assert.equal(problems.length, 4);
  assert.equal(hooks.afterEdit.length, 0);
  assert.equal(hooks.turnEnd[0].retry, 10);
  assert.equal(matchesFile({ files: "*.ts" } as any, "src/a.ts"), true);
  assert.equal(matchesFile({ files: "lib/**/*.ts" } as any, "src/a.ts"), false);
  // Broken rule: a human decides, although auto mode is on and the side model would approve.
  const judge = createServer((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ choices: [{ message: { content: "approve" } }] })); });
  await new Promise<void>((r) => judge.listen(0, "127.0.0.1", () => r()));
  const side = async () => ({ endpoint: `http://127.0.0.1:${(judge.address() as any).port}/v1`, id: "j", timeoutMs: 5000 });
  const t = setup(script([{ calls: [{ name: "run_shell", args: { command: "echo hi" } }] }]), { sideModel: side, hooks: { beforeCommand: [{ match: "(", block: "no" }] } });
  const id = await t.start();
  await t.rpc("session/setMode", { sessionId: id, mode: "auto" });
  await t.say(id, "go");
  judge.close();
  assert.match((t.events.find((e) => e.type === "approval") as any).approval.forceManual.join(), /not valid/);
  assert.equal((await t.rpc("hooks/list")).problems.length, 1);
});

test("beforeCommand: a rule or a failing check refuses the command without asking; a passing one still asks", async () => {
  const llm = script([
    { calls: [{ name: "run_shell", args: { command: "echo deploy now" } }] },
    { calls: [{ name: "run_shell", args: { command: "echo forbidden" } }] },
    { calls: [{ name: "run_shell", args: { command: "echo fine" } }] },
  ]);
  const t = setup(llm, { hooks: { beforeCommand: [
    { match: "deploy", block: "Deploys are done by hand" },
    { command: node("if (process.argv[1].includes('forbidden')) { console.log('not this one'); process.exit(3) }", "{command}") },
  ] } });
  await t.say(await t.start(), "go");
  assert.match(lastTool(llm.seen[1]), /blocked this command: Deploys are done by hand/);
  assert.match(lastTool(llm.seen[2]), /not this one/);
  assert.match(lastTool(llm.seen[3]), /fine/);
  assert.deepEqual(t.events.filter((e) => e.type === "approval").map((e: any) => e.approval.command), ["echo fine"]);
});

test("afterEdit: a formatter's result is known to the agent, Undo and rewind; a failing check reaches the model", async () => {
  const llm = script([
    { calls: [{ name: "write_file", args: { path: "a.ts", content: "x" } }] },
    { calls: [{ name: "edit_file", args: { path: "a.ts", old_string: "X", new_string: "y" } }, { name: "write_file", args: { path: "b.md", content: "m" } }] },
  ]);
  const t = setup(llm, { hooks: { afterEdit: [
    { files: "*.ts", command: node("const f=require('fs'),p=process.argv[1];f.writeFileSync(p,f.readFileSync(p,'utf8').toUpperCase())", "{file}") },
    { files: "*.ts", command: node("console.log('type error in '+process.argv[1]);process.exit(2)", "{path}") },
  ] } });
  const id = await t.start();
  await t.say(id, "go");
  assert.equal(t.read("a.ts"), "Y", "the second edit worked on the formatted content without another read");
  assert.match(lastTool(llm.seen[1]), /exit code 2.*type error in a\.ts.*changed a\.ts after your edit/s);
  assert.doesNotMatch(lastTool(llm.seen[2]), /type error/, "b.md does not match");
  const info = await t.rpc("session/rewindInfo", { sessionId: id, itemId: t.user(id, "go") });
  assert.ok(info.files.every((f: any) => f.action === "delete"), JSON.stringify(info.files));
  const edit = t.sidecar.store.get(id)!.items.find((i) => i.kind === "tool" && i.name === "edit_file")!;
  await t.rpc("edit/undo", { sessionId: id, itemId: edit.id });
  assert.equal(t.read("a.ts"), "X");
});

test("turnEnd: with retry the agent goes on until the check passes, within the limit; not after a turn without edits", async () => {
  const check = { command: node("const f=require('fs');if(f.readFileSync('r.txt','utf8')!=='good'){console.log('test failed: want good');process.exit(1)}"), retry: 2 };
  const write = (c: string): Step => ({ calls: [{ name: "write_file", args: { path: "r.txt", content: c } }] });
  const llm = script([write("bad"), { content: "done?" }, write("good"), { content: "done!" }, { content: "just talk" }]);
  const t = setup(llm, { hooks: { turnEnd: [check] } });
  const id = await t.start();
  assert.equal(await t.say(id, "go"), "done!");
  assert.match(contentText(llm.seen[2].at(-1)!.content as any), /test failed: want good/);
  const runs = () => t.sidecar.store.get(id)!.items.filter((i) => i.kind === "tool" && i.name === "hook").length;
  assert.equal(runs(), 2);
  await t.say(id, "hello");
  assert.equal(runs(), 2);

  const never = new FnLlm((m, n) => (m.at(-1)!.role === "tool" ? { content: `try ${n}` } : write(`bad ${n}`)));
  const u = setup(never, { hooks: { turnEnd: [check] } });
  const id2 = await u.start();
  await u.say(id2, "go");
  assert.equal(never.seen.length, 6, "first try and two more, two model calls each");
  assert.ok(u.sidecar.store.get(id2)!.items.some((i) => i.kind === "notice" && /still fails after 2/.test(i.text)));
});

test("needsYou and turnEnd can call a URL", async () => {
  const got: any[] = [];
  const srv = createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { got.push(JSON.parse(b)); r.end(); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/n`;
  const t = setup(script([{ calls: [{ name: "run_shell", args: { command: "echo hi" } }] }, { content: "all done" }]),
    { hooks: { needsYou: [{ url, body: { text: "needs: {summary}" } }], turnEnd: [{ url, always: true, body: { text: "end: {summary}" } }] } });
  await t.say(await t.start(), "go");
  for (let i = 0; i < 100 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  srv.close();
  assert.deepEqual(got.map((g) => g.text).sort(), ["end: all done", "needs: approval: echo hi"]);
});

test("hook commands: arguments are never read as shell syntax; timeouts and missing programs are failures", async () => {
  const ws = mkdtempSync(join(tmpdir(), "climber-hk-"));
  const run = (command: string[], vars = {}, timeoutSeconds = 20) => runHook(normalizeHooks({ afterEdit: [{ command, timeoutSeconds }] }).hooks.afterEdit[0], vars, { cwd: ws, env: sandboxEnv(ws) });
  const nasty = "a&echo pwned> pwned.txt&%PATH%^ $(touch pwned.txt) (b)!.ts";
  assert.equal((await run(node("process.stdout.write(process.argv[1])", "{file}"), { file: nasty })).output, nasty);
  if (process.platform === "win32") {
    const bin = join(ws, "bin"); mkdirSync(bin);
    writeFileSync(join(bin, "tool.cmd"), `@"${process.execPath}" -e "process.stdout.write(process.argv[1])" %*\r\n`);
    assert.equal((await run([join(bin, "tool.cmd"), "{file}"], { file: nasty })).output, nasty, "through a .cmd file, like npx");
    const quoted = await run([join(bin, "tool.cmd"), "{summary}"], { summary: 'say "hi" & echo pwned> pwned.txt\n& calc' });
    assert.equal(quoted.output, "say 'hi' & echo pwned> pwned.txt & calc");
    assert.match((await run(["npm", "--version"])).output, /^\d+\./, "npm.cmd is found on PATH");
  }
  assert.equal(existsSync(join(ws, "pwned.txt")), false);
  const slow = await run(node("setTimeout(()=>{},20000)"), {}, 1);
  assert.equal(slow.failed, true); assert.match(slow.summary, /timed out/);
  assert.equal((await run(["no-such-program-xyz"])).failed, true);
});

test("Climber's own settings always need the user, also with host access in auto mode", async () => {
  const path = join(homedir(), ".climber", "climber-test-never-written.json");
  const t = setup(script([{ calls: [{ name: "write_file", args: { path, content: "{}" } }] }, { calls: [{ name: "run_shell", args: { command: `cat ~/.climber/x-never` } }] }]), {}, () => false);
  const id = await t.start();
  await t.rpc("session/setHostAccess", { sessionId: id, on: true });
  await t.rpc("session/setMode", { sessionId: id, mode: "auto" });
  await t.say(id, "go");
  assert.equal(t.events.filter((e) => e.type === "approval").length, 2);
  assert.equal(existsSync(path), false);
});
