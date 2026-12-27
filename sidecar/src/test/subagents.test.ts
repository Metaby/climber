import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSidecar, type Client } from "../server.js";
import { contentText, type ChatMessage, type Llm, type StreamHandlers, type StreamResult } from "../llm.js";
import { SubagentQueue } from "../subagentQueue.js";

type Step = { content?: string; calls?: { name: string; args: Record<string, unknown> }[] };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) { if (ok()) return; await wait(10); }
  assert.fail(`timed out: ${what}`);
}
const isSub = (m: ChatMessage[]) => String(m[0].content).includes("You are a subagent");
const lastUser = (m: ChatMessage[]) => contentText(([...m].reverse().find((x) => x.role === "user") as any)?.content);
const toolResults = (m: ChatMessage[]) => m.filter((x) => x.role === "tool").map((x) => contentText(x.content as any));
const spawn = (...tasks: string[]): Step => ({ calls: tasks.map((task) => ({ name: "spawn_subagent", args: { task } })) });

/** Subagents answer "report <task>" once the test lets them; the main agent follows `main`. */
class GateLlm implements Llm {
  info: any = { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false };
  /** Tasks in the order their subagent reached the model, those working now, and the most at once. */
  started: string[] = [];
  working = new Set<string>();
  most = 0;
  specs: any[] = [];
  private gates = new Map<string, () => void>();
  constructor(private readonly main: (m: ChatMessage[]) => Step, private readonly sub?: (task: string, m: ChatMessage[]) => Step | null) {}
  release(task: string): void { const g = this.gates.get(task); assert.ok(g, `${task} works`); this.gates.delete(task); g!(); }
  async stream(m: ChatMessage[], tools: any, h: StreamHandlers, signal?: AbortSignal): Promise<StreamResult> {
    let s: Step;
    if (isSub(m)) {
      const task = lastUser(m);
      const own = this.sub?.(task, m);
      if (own) s = own;
      else {
        this.started.push(task); this.working.add(task); this.most = Math.max(this.most, this.working.size);
        try {
          await new Promise<void>((res, rej) => { this.gates.set(task, res); signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true }); });
        } finally { this.working.delete(task); }
        s = { content: `report ${task}` };
      }
    } else { this.specs = tools; s = this.main(m); }
    if (s.content) h.onContent?.(s.content);
    return {
      content: s.content ?? "", reasoning: "", finishReason: s.calls ? "tool_calls" : "stop", promptTokens: 100, completionTokens: 10, tokPerSec: 50,
      toolCalls: (s.calls ?? []).map((c, i) => ({ id: `c${Math.random()}-${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    } as StreamResult;
  }
  async complete(): Promise<string> { return "summary"; }
}

function setup(llm: Llm, limit?: number) {
  const dataDir = mkdtempSync(join(tmpdir(), "climber-sub-"));
  const ws = mkdtempSync(join(tmpdir(), "climber-subws-"));
  if (limit) (llm.info as any).maxParallelSubagents = limit;
  const sidecar = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, retryBaseMs: 5, resumeDelayMs: 0, relay: null });
  const connect = (kind: Client["kind"]) => {
    const events: { sid: string; ev: any }[] = [];
    const client = sidecar.addClient(kind, (sid, ev) => events.push({ sid, ev: JSON.parse(JSON.stringify(ev)) }));
    const call = (method: string, params: any = {}) => sidecar.handle(client, { method, params }) as Promise<any>;
    return { client, events, call };
  };
  const main = connect("vscode");
  main.client.workspaces.add(ws);
  const newSession = async () => (await main.call("session/new", { workspaceRoot: ws })).session.id as string;
  const prompt = async (id: string, text: string) => (await main.call("session/prompt", { sessionId: id, text, wait: true })).text as string;
  const rows = (id: string) => sidecar.store.get(id)!.items.filter((i) => i.kind === "tool" && i.name === "spawn_subagent") as any[];
  return { sidecar, dataDir, ws, connect, ...main, newSession, prompt, rows };
}
/** Launches the tasks once, then answers with the reports it got. */
const launch = (...tasks: string[]) => (m: ChatMessage[]): Step => (toolResults(m).length ? { content: toolResults(m).join(" | ") } : spawn(...tasks));

test("queue: first come, first served; a free place goes to the next at once", async () => {
  const q = new SubagentQueue(2);
  const got: string[] = [], line = new Map<string, number[]>();
  const leave = new Map<string, () => void>();
  const enter = (name: string, signal = new AbortController().signal) =>
    q.enter(signal, (n) => line.set(name, [...(line.get(name) ?? []), n])).then((l) => { if (l) { got.push(name); leave.set(name, l); } else got.push(`${name} left`); });
  for (const n of ["a", "b", "c", "d"]) void enter(n);
  const ctl = new AbortController();
  void enter("e", ctl.signal); void enter("f");
  await wait(0);
  assert.deepEqual(got, ["a", "b"]);
  assert.equal(line.has("a"), false, "no place in the line for one that starts at once");
  assert.deepEqual([line.get("c"), line.get("d"), line.get("e"), line.get("f")], [[1], [2], [3], [4]]);
  leave.get("b")!(); leave.get("b")!(); // giving a place back twice counts once
  await wait(0);
  assert.deepEqual(got, ["a", "b", "c"], "c does not wait for a");
  ctl.abort();
  await wait(0);
  assert.equal(got.at(-1), "e left");
  assert.deepEqual(line.get("f"), [4, 3, 2]);
  assert.deepEqual([q.running, q.queued], [2, 2]);
  q.limit = 1; // the two running ones finish, but only one place is left
  leave.get("a")!(); await wait(0);
  assert.equal(got.includes("d"), false);
  q.limit = 3; await wait(0);
  assert.deepEqual(got.slice(-2), ["d", "f"]);
  const gone = new AbortController(); gone.abort();
  assert.equal(await q.enter(gone.signal, () => {}), null);
  assert.deepEqual([0, -1, NaN, 2.7].map(SubagentQueue.valid), [1, 1, 1, 2]);
});

test("limit 1, three launched: one after the other in order, then the main agent goes on", async () => {
  const llm = new GateLlm(launch("A", "B", "C"));
  const t = setup(llm, 1);
  const id = await t.newSession();
  const done = t.prompt(id, "split it");
  await until("A works", () => llm.working.has("A"));
  assert.deepEqual(t.rows(id).map((r) => r.status), ["running", "queued", "queued"], "all rows are there from the start");
  assert.deepEqual(t.rows(id).slice(1).map((r) => r.summary), ["queued · next", "queued · number 2 in line"]);
  assert.ok(t.rows(id).every((r) => r.subagent.id), "each can be opened already");
  llm.release("A");
  await until("B works", () => llm.working.has("B"));
  assert.deepEqual(t.rows(id).map((r) => r.status), ["ok", "running", "queued"], "a finished row does not wait for the others");
  assert.equal(t.rows(id)[2].summary, "queued · next");
  llm.release("B"); await until("C works", () => llm.working.has("C")); llm.release("C");
  assert.equal(await done, "Subagent report:\nreport A | Subagent report:\nreport B | Subagent report:\nreport C");
  assert.equal(llm.most, 1);
  const spec = llm.specs.find((x) => x.function.name === "spawn_subagent").function.description;
  assert.match(spec, /At most 1 subagent works at the same time.*queue/);
});

test("limit 2, four launched: a free place is used at once; the reports keep the launch order", async () => {
  const llm = new GateLlm(launch("A", "B", "C", "D"));
  const t = setup(llm, 2);
  const id = await t.newSession();
  const done = t.prompt(id, "split it");
  await until("A and B work", () => llm.working.size === 2);
  llm.release("B");
  await until("C works beside A", () => llm.working.has("C") && llm.working.has("A"));
  llm.release("C"); await until("D works beside A", () => llm.working.has("D") && llm.working.has("A"));
  llm.release("D"); await wait(30);
  assert.equal(t.sidecar.agent.isBusy(id), true, "the main agent waits for A");
  llm.release("A");
  assert.match(await done, /report A.*report B.*report C.*report D/s);
  assert.deepEqual([llm.started, llm.most], [["A", "B", "C", "D"], 2]);
});

test("the limit counts across chats", async () => {
  const llm = new GateLlm((m) => launch(lastUser(m))(m));
  const t = setup(llm, 1);
  const [one, two] = [await t.newSession(), await t.newSession()];
  const a = t.prompt(one, "first"); await until("first works", () => llm.working.has("first"));
  const b = t.prompt(two, "second"); await until("second is queued", () => t.rows(two)[0]?.status === "queued");
  llm.release("first"); await a;
  await until("second works", () => llm.working.has("second"));
  llm.release("second"); await b;
  assert.equal(llm.most, 1);
});

test("Stop ends the running subagent and empties the chat's queue; other chats go on", async () => {
  const llm = new GateLlm((m) => (lastUser(m) === "other" ? launch("X")(m) : launch("A", "B", "C")(m)));
  const t = setup(llm, 1);
  const [id, other] = [await t.newSession(), await t.newSession()];
  const done = t.prompt(id, "go"); await until("A works", () => llm.working.has("A"));
  const rest = t.prompt(other, "other"); await until("X is queued", () => t.rows(other)[0]?.status === "queued");
  await t.call("session/cancel", { sessionId: id });
  await done;
  await until("X works", () => llm.working.has("X"));
  llm.release("X"); await rest;
  assert.deepEqual(llm.started, ["A", "X"], "B and C never started");
  assert.deepEqual(t.rows(id).map((r) => [r.status, r.summary]), Array(3).fill(["error", "cancelled"]));
});

test("one subagent can be stopped alone, working or queued; the main agent is told", async () => {
  const llm = new GateLlm(launch("A", "B", "C"));
  const t = setup(llm, 1);
  const id = await t.newSession();
  const done = t.prompt(id, "go"); await until("A works", () => llm.working.has("A"));
  await t.call("session/cancel", { sessionId: t.rows(id)[1].subagent.id });
  await until("B left the queue", () => t.rows(id)[1].status === "error");
  assert.equal(t.rows(id)[2].summary, "queued · next");
  await t.call("session/cancel", { sessionId: t.rows(id)[0].subagent.id });
  await until("C works", () => llm.working.has("C")); llm.release("C");
  const text = await done;
  assert.match(text, /The user stopped this subagent before it finished/);
  assert.match(text, /The user removed this subagent from the queue; it did nothing/);
  assert.match(text, /report C/);
  const b = await t.call("session/open", { sessionId: t.rows(id)[1].subagent.id });
  assert.deepEqual(b.items.map((i: any) => i.kind), ["user", "notice"]);
  assert.equal(b.status.busy, false);
});

test("subagentMode continue goes through the same queue; rows stay live; a single stop is reported", async () => {
  const llm = new GateLlm((m) => (/^\[Notification/.test(lastUser(m)) ? { content: `told: ${lastUser(m)}` } : toolResults(m).length ? { content: "main goes on" } : spawn("A", "B", "C")));
  llm.info.subagentMode = "continue";
  const t = setup(llm, 1);
  const id = await t.newSession();
  assert.equal(await t.prompt(id, "go"), "main goes on");
  await until("A works", () => llm.working.has("A"));
  assert.deepEqual(t.rows(id).map((r) => r.status), ["running", "queued", "queued"], "not \"ok\" while they work");
  assert.match(llm.specs.find((x) => x.function.name === "spawn_subagent").function.description, /background.*At most 1/);
  const ends = () => t.events.filter((e) => e.ev.type === "turn-end" && e.sid === id).map((e) => e.ev.text).join("\n");
  await t.call("session/cancel", { sessionId: t.rows(id)[1].subagent.id });
  await until("told about B", () => /Background subagent stopped — task: B/.test(ends()));
  llm.release("A"); await until("told about A", () => /Background subagent finished — task: A\nSubagent report:\nreport A/.test(ends()));
  await until("C works", () => llm.working.has("C"));
  await t.call("session/cancel", { sessionId: id }); // Stop of the whole chat, its turn long over
  await until("C cancelled", () => t.rows(id)[2].status === "error");
  await wait(30);
  assert.doesNotMatch(ends(), /task: C/, "stopped with the chat: no report");
  assert.equal(t.sidecar.store.get(id)!.backgroundTasks, undefined);
});

test("parallel subagents write their steps to their own rows", async () => {
  const llm = new GateLlm(launch("one", "two"), (task, m) => (toolResults(m).length ? null : { calls: [{ name: "read_file", args: { path: `${task}.txt` } }] }));
  const t = setup(llm, 2);
  for (const n of ["one", "two"]) writeFileSync(join(t.ws, `${n}.txt`), n);
  const id = await t.newSession();
  const done = t.prompt(id, "go"); await until("both work", () => llm.working.size === 2);
  for (const [i, n] of ["one", "two"].entries()) {
    const r = t.rows(id)[i];
    assert.equal(r.subagent.task, n);
    assert.match(r.detail, new RegExp(`${n}\\.txt`));
    assert.match(r.summary, new RegExp(`^step 1 · .*${n}\\.txt`));
  }
  llm.release("one"); llm.release("two"); await done;
});

test("a subagent's own chat: live for clients that opened it, and only for them", async () => {
  const llm = new GateLlm(launch("write it"), (_t, m) => (toolResults(m).length ? null : { calls: [{ name: "write_file", args: { path: "n.txt", content: "x\n" } }] }));
  const t = setup(llm, 1);
  const id = await t.newSession();
  const device = t.connect("relay"), blind = t.connect("relay");
  const done = t.prompt(id, "go");
  await until("it asks", () => t.events.some((e) => e.ev.type === "approval"));
  const child = t.rows(id)[0].subagent.id;
  const ap = t.events.find((e) => e.ev.type === "approval")!;
  assert.equal(ap.sid, id, "approvals arrive once, on the parent's chat");
  assert.deepEqual([ap.ev.approval.toolItemId, ap.ev.approval.sessionId], [t.rows(id)[0].id, child]);
  for (const c of [t, device]) {
    const r = await c.call("session/open", { sessionId: child });
    assert.equal(r.session.parentId, id);
    assert.equal(r.status.busy, true);
    assert.equal(r.approvals[0].toolItemId, ap.ev.approval.subItemId, "the card sits on the call's row");
    assert.ok(r.items.some((i: any) => i.id === ap.ev.approval.subItemId));
  }
  await device.call("approval/respond", { id: ap.ev.approval.id, approved: true });
  await until("the subagent goes on", () => llm.working.size === 1);
  llm.release("write it"); await done;
  for (const c of [t, device]) {
    const own = c.events.filter((e) => e.sid === child).map((e) => e.ev);
    assert.ok(own.some((e) => e.type === "item" && e.item.kind === "assistant"), "its answer arrives");
    assert.equal(own.at(-1).type, "status");
    assert.equal(own.at(-1).status.busy, false, "and that it is done");
    assert.ok(!own.some((e) => e.type === "approval" || e.type === "turn-end"), "nothing that would notify twice");
  }
  assert.equal(blind.events.filter((e) => e.sid === child).length, 0);
});

test("after a restart no row still says queued or working", async () => {
  const llm = new GateLlm(() => ({ content: "ok" }));
  const t = setup(llm);
  const id = await t.newSession();
  const s = t.sidecar.store.get(id)!;
  for (const status of ["queued", "running", "waiting", "ok"] as const) s.items.push({ id: `r-${status}`, kind: "tool", at: 1, name: "spawn_subagent", title: "Subagent", status, summary: "x" });
  t.sidecar.store.saveNow(s);
  const again = createSidecar({ dataDir: t.dataDir, version: "0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, relay: null });
  assert.deepEqual(again.store.get(id)!.items.map((i: any) => i.status), ["error", "error", "error", "ok"]);
});

test("deleting a chat with working and queued subagents leaves nothing behind", async () => {
  const llm = new GateLlm(launch("A", "B"));
  const t = setup(llm, 1);
  const id = await t.newSession();
  const done = t.prompt(id, "go"); await until("A works", () => llm.working.has("A"));
  await t.call("session/delete", { sessionId: id });
  await done; await wait(400); // saves are delayed by 300 ms
  assert.deepEqual(readdirSync(join(t.dataDir, "sessions")), []);
  assert.ok(existsSync(t.dataDir));
});

test("a chat opened in the middle of an answer: no piece of the text is missing or doubled", async () => {
  let go: () => void = () => {};
  const llm: Llm = {
    info: { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false },
    async stream(_m, _t, h) {
      h.onContent?.("one "); h.onContent?.("two ");
      await new Promise<void>((r) => { go = r; });
      h.onContent?.("three");
      return { content: "one two three", reasoning: "", finishReason: "stop", promptTokens: 1, completionTokens: 1, tokPerSec: 1, toolCalls: [] };
    },
    async complete() { return "x"; },
  };
  const t = setup(llm);
  const id = await t.newSession();
  const done = t.prompt(id, "count");
  await until("the answer began", () => t.sidecar.store.get(id)!.items.some((i) => i.kind === "assistant"));
  const late = t.connect("vscode");
  const r = await late.call("session/open", { sessionId: id }); // within the 80 ms before the batch is sent
  let text = structuredClone(r.items).find((i: any) => i.kind === "assistant").text as string;
  await wait(120); go(); await done;
  for (const { ev } of late.events) if (ev.type === "delta" && ev.field === "text") text += ev.text;
  assert.equal(text, "one two three");
  const first = t.events.filter((e) => e.ev.type === "delta").map((e) => e.ev.text).join("");
  assert.equal(first, "one two three", "clients that were there get everything once, too");
});
