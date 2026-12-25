import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSidecar, type Client } from "../server.js";
import { RelayClient, SIDECAR_FEATURES } from "../relayClient.js";
import { rowsSyncHash, sessionRows, blobHash, dropEphemeral } from "../historyRows.js";
import { PROTOCOL } from "../protocol.js";
import type { ChatMessage, Llm, StreamHandlers, StreamResult } from "../llm.js";

// The relay of this repository (built before the sidecar's tests run).
const relayMod: any = await import(new URL("../../../relay/dist/index.js", import.meta.url).href);
const relayConfig: any = await import(new URL("../../../relay/dist/config.js", import.meta.url).href);

const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201f5a6b3f60000000049454e44ae426082", "hex");

type Step = { content?: string; calls?: { name: string; args: Record<string, unknown> }[] };
class ScriptLlm implements Llm {
  info = { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: true };
  constructor(public steps: Step[]) {}
  async stream(_m: ChatMessage[], _t: unknown, h: StreamHandlers): Promise<StreamResult> {
    const s = this.steps.shift() ?? { content: "ok" };
    if (s.content) h.onContent?.(s.content);
    return { content: s.content ?? "", reasoning: "", finishReason: s.calls ? "tool_calls" : "stop", promptTokens: 10, completionTokens: 1, tokPerSec: 1,
      toolCalls: (s.calls ?? []).map((c, i) => ({ id: `c${Math.random()}-${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })) };
  }
  async complete(): Promise<string> { return "summary"; }
}

async function startRelay() {
  const config = relayConfig.normalizeRelayConfig({ port: 0, models: { engines: [] } });
  const deps = { ...relayMod.defaultDeps(":memory:", config), trustLoopback: true };
  const server = relayMod.createRelayServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const sockets = new Set<WebSocket>();
  /** Close the relay with every connection to it (else the test process stays alive). */
  const stop = () => { for (const ws of sockets) ws.close(); server.closeAllConnections?.(); server.close(); deps.store.close(); };
  return { server, store: deps.store, base: `127.0.0.1:${server.address().port}`, sockets, stop };
}

/** Connect the sidecar's relay client like the dial-out does (headers, frames, hello). */
async function dial(relay: RelayClient, r: { base: string; sockets: Set<WebSocket> }, features = SIDECAR_FEATURES): Promise<WebSocket> {
  const base = r.base;
  const ws = new WebSocket(`ws://${base}/dial-ws?id=test&host=test`, { headers: { "x-climber-protocol": String(PROTOCOL), "x-climber-features": features.join(",") } } as any);
  await new Promise<void>((res, rej) => { ws.addEventListener("open", () => res(), { once: true }); ws.addEventListener("error", rej, { once: true }); });
  r.sockets.add(ws);
  relay.attach(ws);
  ws.addEventListener("message", (e) => relay.receive(String(e.data)));
  ws.addEventListener("close", () => relay.attach(null));
  await relay.features();
  return ws;
}

function setup(llm: Llm) {
  const dataDir = mkdtempSync(join(tmpdir(), "climber-m-"));
  const ws = mkdtempSync(join(tmpdir(), "climber-mws-"));
  const relay = new RelayClient(null);
  const calls: { method: string; chars: number; params: any }[] = [];
  const call = relay.call.bind(relay);
  relay.call = ((method: string, params: Record<string, unknown> = {}, t?: number) => { calls.push({ method, chars: JSON.stringify(params).length, params }); return call(method, params, t); }) as any;
  const sidecar = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, retryBaseMs: 5, resumeDelayMs: 0, relay, mirrorDebounceMs: 5 });
  let client: Client;
  client = sidecar.addClient("test", (_sid, ev) => { if (ev.type === "approval") void sidecar.handle(client, { method: "approval/respond", params: { id: ev.approval.id, approved: true } }); });
  client.kind = "vscode";
  client.workspaces.add(ws);
  const rpc = (method: string, params: Record<string, unknown>) => sidecar.handle(client, { method, params }) as Promise<any>;
  return { sidecar, relay, calls, ws, dataDir, rpc };
}

test("history copy: only what changed goes to the relay, each picture once; the device reads it, pictures included", async () => {
  const r = await startRelay();
  const llm = new ScriptLlm([]);
  const t = setup(llm);
  try {
    await dial(t.relay, r);
    mkdirSync(join(t.ws, "shots"));
    writeFileSync(join(t.ws, "shots", "a.png"), png);
    const id = (await t.rpc("session/new", { workspaceRoot: t.ws })).session.id as string;
    await t.rpc("session/setMode", { sessionId: id, mode: "all" });
    llm.steps = [{ calls: [{ name: "attach_image", args: { path: "shots/a.png", caption: "Start" } }] }, { content: "Here it is." }];
    await t.rpc("session/prompt", { sessionId: id, text: "show me", wait: true });
    await t.sidecar.mirror!.sync(id);

    const hash = blobHash(png);
    const copy = JSON.parse(r.store.getHistory(id));
    const row = copy.items.find((i: any) => i.name === "attach_image");
    assert.equal(row.imageRef.hash, hash);
    assert.equal(row.image, undefined);
    assert.ok(r.store.getBlob(hash).data.equals(png), "the picture is on the relay");
    assert.equal(r.store.listHistory().find((h: any) => h.id === id).sync_hash, rowsSyncHash(sessionRows(t.sidecar.store.get(id)!)), "the copy is current");
    assert.equal(t.calls.filter((c) => c.method === "history/blob/put").length, 1);
    assert.ok(!t.calls.some((c) => c.method === "history/put"), "never the whole chat");

    // Another message: only the new rows (and the changed state) are sent, the picture not again.
    const before = t.calls.length;
    const sentIds = new Set(copy.items.map((i: any) => i.id));
    llm.steps = [{ content: "Sure." }];
    await t.rpc("session/prompt", { sessionId: id, text: "thanks", wait: true });
    await t.sidecar.mirror!.sync(id);
    const later = t.calls.slice(before);
    assert.ok(!later.some((c) => c.method === "history/blob/put" || c.method === "history/digest"), "no picture again, no digest needed");
    const upserted = later.filter((c) => c.method === "history/sync").flatMap((c) => (c.params.upsert ?? []).map((u: any) => u.id));
    assert.ok(upserted.length >= 2 && upserted.every((u: string) => !sentIds.has(u)), `only new rows: ${upserted}`);
    assert.deepEqual(JSON.parse(r.store.getHistory(id)), JSON.parse(JSON.stringify(t.sidecar.store.get(id)!, dropEphemeral)), "the copy equals the chat as stored");

    // The device reads the copy and the picture with its secret.
    const device = r.store.addDevice("Phone");
    const h = { "x-climber-device": device.secret };
    const list = await (await fetch(`http://${r.base}/history`, { headers: h })).json() as any;
    assert.ok(list.sessions.some((s: any) => s.id === id));
    const got = await fetch(`http://${r.base}/history/blob/${hash}`, { headers: h });
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await got.arrayBuffer()).equals(png));
    assert.equal((await fetch(`http://${r.base}/history/blob/${hash}`)).status, 401, "not without a paired device");
  } finally { t.sidecar.shutdown(); r.stop(); }
});

test("history copy: after a lost connection, what changed meanwhile is caught up; a rewind removes rows", async () => {
  const r = await startRelay();
  const llm = new ScriptLlm([{ content: "one" }]);
  const t = setup(llm);
  try {
    const ws = await dial(t.relay, r);
    const id = (await t.rpc("session/new", { workspaceRoot: t.ws })).session.id as string;
    await t.rpc("session/prompt", { sessionId: id, text: "first", wait: true });
    await t.sidecar.mirror!.sync(id);
    ws.close();
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(t.relay.connected, false);

    llm.steps = [{ content: "two" }];
    await t.rpc("session/prompt", { sessionId: id, text: "second", wait: true }); // saved while offline
    await new Promise((res) => setTimeout(res, 30));
    assert.notEqual(r.store.listHistory()[0].sync_hash, rowsSyncHash(sessionRows(t.sidecar.store.get(id)!)));

    await dial(t.relay, r); // back: the copy is brought up to date by itself
    for (let i = 0; i < 100 && r.store.listHistory()[0].sync_hash !== rowsSyncHash(sessionRows(t.sidecar.store.get(id)!)); i++) await new Promise((res) => setTimeout(res, 20));
    assert.equal(r.store.listHistory()[0].sync_hash, rowsSyncHash(sessionRows(t.sidecar.store.get(id)!)));

    // A rewind cuts items and messages: the copy follows.
    const s = t.sidecar.store.get(id)!;
    s.items = s.items.slice(0, 2);
    s.messages = s.messages.slice(0, 1);
    t.sidecar.store.saveNow(s);
    await t.sidecar.mirror!.sync(id);
    const copy = JSON.parse(r.store.getHistory(id));
    assert.equal(copy.items.length, 2);
    assert.equal(copy.messages.length, 1);
  } finally { t.sidecar.shutdown(); r.stop(); }
});

test("history copy: an updated relay gets the pictures its migrated copies refer to on the next connection", async () => {
  const r = await startRelay();
  const t = setup(new ScriptLlm([]));
  try {
    // What a relay up to 0.4 received from this sidecar: the chat with a reference, no picture.
    const ref = t.sidecar.blobs.put(png, "image/png");
    const id = (await t.rpc("session/new", { workspaceRoot: t.ws })).session.id as string;
    const s = t.sidecar.store.get(id)!;
    s.items.push({ id: "t1", kind: "tool", at: 1, name: "attach_image", title: "Image", status: "ok", summary: "", imageRef: ref });
    t.sidecar.store.saveNow(s);
    r.store.putHistory(id, JSON.stringify(s, dropEphemeral), { title: s.title, workspaceRoot: s.workspaceRoot, archived: false });
    assert.equal(r.store.getBlob(ref.hash), null);
    await dial(t.relay, r);
    for (let i = 0; i < 100 && !r.store.getBlob(ref.hash); i++) await new Promise((res) => setTimeout(res, 20));
    assert.ok(r.store.getBlob(ref.hash)?.data.equals(png), "uploaded although the copy itself was current");
  } finally { t.sidecar.shutdown(); r.stop(); }
});

test("link: a message larger than the relay's message limit goes through in frames, and the link stays up", async () => {
  const r = await startRelay();
  const t = setup(new ScriptLlm([]));
  try {
    const ws = await dial(t.relay, r);
    const big = Buffer.alloc(40_000_000, 7); // 53 MB as base64: above the relay's 50 MB per message
    const hash = blobHash(big);
    await t.relay.call("history/blob/put", { hash, mime: "application/octet-stream", data: big.toString("base64") }, 120_000);
    assert.equal(r.store.getBlob(hash).data.length, big.length);
    assert.equal(ws.readyState, 1, "still connected");
    const back = await t.relay.call<{ data: string }>("history/blob/get", { hash }, 120_000); // and back, in frames too
    assert.equal(Buffer.from(back.data, "base64").length, big.length);
  } finally { t.sidecar.shutdown(); r.stop(); }
});

test("history copy: a relay up to 0.4 gets the whole chat as before, but pictures only as references", async () => {
  const r = await startRelay();
  const t = setup(new ScriptLlm([]));
  try {
    await dial(t.relay, r);
    t.relay.setFeatures([]); // what an older relay's hello says
    mkdirSync(join(t.ws, "shots"));
    writeFileSync(join(t.ws, "shots", "a.png"), png);
    const id = (await t.rpc("session/new", { workspaceRoot: t.ws })).session.id as string;
    await t.rpc("session/setMode", { sessionId: id, mode: "all" });
    (t.sidecar as any).agent.d.getLlm = async () => new ScriptLlm([{ calls: [{ name: "attach_image", args: { path: "shots/a.png" } }] }, { content: "ok" }]);
    await t.rpc("session/prompt", { sessionId: id, text: "show", wait: true });
    await t.sidecar.mirror!.sync(id);
    const put = t.calls.filter((c) => c.method === "history/put").at(-1)!;
    assert.ok(put, "the whole chat");
    assert.ok(!String(put.params.data).includes("data:image/png"), "no picture inside");
    assert.ok(!t.calls.some((c) => c.method === "history/sync" || c.method === "history/blob/put"));
  } finally { t.sidecar.shutdown(); r.stop(); }
});

test("sessions saved with inline pictures are moved to blobs on load; a deleted chat's pictures go", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "climber-mig-"));
  mkdirSync(join(dataDir, "sessions"));
  const url = `data:image/png;base64,${png.toString("base64")}`;
  const old = { id: "s-old", workspaceId: "w", workspaceRoot: "C:/w", title: "Old", titled: true, createdAtMs: 1, updatedAtMs: 1, archived: false, approvalMode: "manual",
    messages: [], summary: null, contextTokens: 0, items: [{ id: "t1", kind: "tool", at: 1, name: "attach_image", title: "Image", status: "ok", summary: "", image: url }] };
  writeFileSync(join(dataDir, "sessions", "s-old.json"), JSON.stringify(old));
  const sidecar = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0", build: "test", getLlm: async () => null, watcherIntervalMs: null, relay: null });
  try {
    const it = sidecar.store.get("s-old")!.items[0] as any;
    assert.equal(it.image, undefined);
    assert.equal(it.imageRef.hash, blobHash(png));
    assert.ok(!readFileSync(join(dataDir, "sessions", "s-old.json"), "utf8").includes("data:image"), "the file is small now");
    assert.ok(sidecar.blobs.has(it.imageRef.hash));
    sidecar.store.remove("s-old");
    assert.ok(!sidecar.blobs.has(it.imageRef.hash), "nobody uses it any more");
  } finally { sidecar.shutdown(); }
});
