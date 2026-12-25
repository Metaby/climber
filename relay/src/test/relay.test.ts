import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayStore } from "../store.js";
import { PairingManager, PAIRING_TTL_MS } from "../pairing.js";
import { Gateway } from "../gateway.js";
import { normalizeRelayConfig, parseJsonc, fill } from "../config.js";
import { createServer } from "node:http";

test("store: audit, sessions, memory round-trip", () => {
  const store = new RelayStore(join(mkdtempSync(join(tmpdir(), "relay-")), "test.db"));
  store.audit("test", "hello");
  store.upsertSession("s1", "ws1", "first");
  assert.equal(store.listSessions().length, 1);
  store.setMemory("# Memory");
  assert.equal(store.getMemory(), "# Memory");
  store.archiveSession("s1");
  assert.equal(store.listSessions().length, 0);
  assert.equal(store.auditLog()[0]?.detail, "hello");
  store.close();
});

test("pairing token: 5-minute, single-use", () => {
  const pm = new PairingManager();
  const t = pm.issue("phone-1", 1000);
  assert.ok(pm.redeem(t.token, 1000));
  assert.equal(pm.redeem(t.token, 1000), null); // single-use
  const t2 = pm.issue("phone-2", 1000);
  assert.equal(pm.redeem(t2.token, 1000 + PAIRING_TTL_MS + 1), null); // expired
});

test("journal round-trip via store", () => {
  const store = new RelayStore(":memory:");
  store.appendJournal("s1", { type: "checkpoint", beforeTool: "read" });
  assert.equal(store.journalFor("s1").length, 1);
  store.close();
});



test("store: devices, history, meta", () => {
  const store = new RelayStore(":memory:");
  const d = store.addDevice("Pixel");
  assert.equal(store.deviceBySecret(d.secret)?.id, d.id);
  assert.equal(store.deviceBySecret("wrong"), null);
  store.revokeDevice(d.id);
  assert.equal(store.deviceBySecret(d.secret), null);
  store.putHistory("s1", '{"id":"s1"}', { title: "t", workspaceRoot: "C:/x", archived: false });
  assert.equal(store.listHistory()[0].title, "t");
  assert.deepEqual(JSON.parse(store.getHistory("s1")!), { id: "s1", items: [], messages: [] });
  assert.equal(store.ensureMeta("k", () => "v1"), "v1");
  assert.equal(store.ensureMeta("k", () => "v2"), "v1");
  store.close();
});

test("config: JSON with comments, validation, placeholders", () => {
  const raw = parseJsonc(`{
    // engines
    "models": { "engines": [ { "name": "a", "baseUrl": "http://x:1/v1/" }, ], /* trailing */ },
    "mcp": [ { "id": "web", "type": "searxng", "url": "http://s" } ],
  }`);
  const c = normalizeRelayConfig(raw);
  assert.equal(c.models.engines[0].baseUrl, "http://x:1/v1");
  assert.equal(c.models.defaults.compactionPct, 80);
  assert.throws(() => normalizeRelayConfig({ mcp: [{ id: "x", type: "stdio" }] }), /command is required/);
  assert.deepEqual(fill({ mode: "single:{switch}", n: ["{name}"] }, { switch: "coder", name: "g" }), { mode: "single:coder", n: ["g"] });
});

function fakeEngines(up: Set<string>, hookCalls: any[]): typeof fetch {
  return (async (url: string, init?: any) => {
    const u = String(url);
    if (u.startsWith("http://hook")) { hookCalls.push(JSON.parse(init.body)); up.clear(); up.add("b"); return new Response("{}", { status: 202 }); }
    const name = u.startsWith("http://a") ? "a" : "b";
    if (!up.has(name)) throw new Error("ECONNREFUSED");
    if (u.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: `model-${name}` }] }));
    if (u.endsWith("/props")) return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 4096 } }));
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

test("gateway: lists engines, switches through the hook, refuses while busy", async () => {
  const up = new Set(["a"]);
  const calls: any[] = [];
  const g = new Gateway(normalizeRelayConfig({ models: {
    engines: [{ name: "a", baseUrl: "http://a/v1", switch: "mode-a" }, { name: "b", baseUrl: "http://b/v1", switch: "mode-b", compactionPct: 70 }],
    switchHook: { url: "http://hook/api/mode", body: { mode: "{switch}" }, waitSeconds: 5 },
  } }).models, fakeEngines(up, calls));
  const st = await g.status(true);
  assert.equal(st.active, "a");
  assert.equal(st.engines[0].id, "model-a");
  assert.equal(st.engines[0].contextSize, 4096);
  g.busy = () => 1;
  assert.equal((await g.switchTo("b")).ok, false);
  g.busy = () => 0;
  let switched = "";
  g.onSwitched = (n) => { switched = n; };
  assert.deepEqual(await g.switchTo("b"), { ok: true });
  assert.deepEqual(calls, [{ mode: "mode-b" }]);
  assert.equal(switched, "b");
  const after = await g.status(true);
  assert.equal(after.active, "b");
  assert.equal(after.engines[1].compactionPct, 70);
});

test("gateway: proxies OpenAI-compatible calls to the active engine (streamed)", async () => {
  const engine = createServer((req, res) => {
    if (req.url === "/v1/models") { res.end(JSON.stringify({ data: [{ id: "m" }] })); return; }
    if (req.method !== "POST") { res.writeHead(404); res.end(); return; }
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(`data: ${JSON.stringify({ echo: JSON.parse(body).model })}\n\n`); res.end("data: [DONE]\n\n"); });
  });
  await new Promise<void>((r) => engine.listen(0, r));
  const ep = (engine.address() as any).port;
  const { createRelayServer, defaultDeps } = await import("../index.js");
  const deps = { ...defaultDeps(":memory:", normalizeRelayConfig({ models: { engines: [{ name: "e", baseUrl: `http://127.0.0.1:${ep}/v1` }] } })), trustLoopback: true };
  const relay = createRelayServer(deps);
  await new Promise<void>((r) => relay.listen(0, r));
  const rp = (relay.address() as any).port;
  const models = await (await fetch(`http://127.0.0.1:${rp}/gateway/v1/models`)).json();
  assert.equal(models.data[0].id, "m");
  const chat = await fetch(`http://127.0.0.1:${rp}/gateway/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", stream: true }) });
  assert.match(chat.headers.get("content-type") ?? "", /event-stream/);
  assert.match(await chat.text(), /"echo":"m"[\s\S]*\[DONE\]/);
  relay.close(); engine.close();
});

test("relay/version: the release version and protocol", async () => {
  const { createRelayServer, defaultDeps } = await import("../index.js");
  const { VERSION } = await import("../version.js");
  const { PROTOCOL } = await import("../protocol.js");
  const relay = createRelayServer(defaultDeps(":memory:", normalizeRelayConfig({})));
  assert.deepEqual(await relay.bridge.api("relay/version", {}), { version: VERSION, protocol: PROTOCOL });
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  relay.close();
});

test("thinking levels: validated in the config; the gateway adds the chosen level's fields (or the default's)", async () => {
  assert.throws(() => normalizeRelayConfig({ models: { engines: [{ baseUrl: "http://x/v1", thinking: { levels: {} } }] } }), /levels must be an object/);
  assert.throws(() => normalizeRelayConfig({ models: { engines: [{ baseUrl: "http://x/v1", thinking: { default: "max", levels: { low: {} } } }] } }), /default "max" is not one of low/);
  let seen: any = null;
  const engine = createServer((req, res) => {
    if (req.url === "/v1/models") { res.end(JSON.stringify({ data: [{ id: "m" }] })); return; }
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => { if (req.method === "POST") seen = JSON.parse(body); res.end(JSON.stringify({ ok: true })); });
  });
  await new Promise<void>((r) => engine.listen(0, r));
  const ep = (engine.address() as any).port;
  const { createRelayServer, defaultDeps } = await import("../index.js");
  const cfg = normalizeRelayConfig({ models: { engines: [{ name: "e", baseUrl: `http://127.0.0.1:${ep}/v1`, thinking: { default: "high", levels: {
    off: { chat_template_kwargs: { enable_thinking: false } },
    low: { chat_template_kwargs: { reasoning_effort: "low" } },
    high: { chat_template_kwargs: { reasoning_effort: "high" } },
  } } }] } });
  const relay = createRelayServer({ ...defaultDeps(":memory:", cfg), trustLoopback: true });
  await new Promise<void>((r) => relay.listen(0, r));
  const rp = (relay.address() as any).port;
  const send = (level?: string) => fetch(`http://127.0.0.1:${rp}/gateway/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", ...(level ? { "x-climber-thinking": level } : {}) },
    body: JSON.stringify({ model: "m", messages: [], chat_template_kwargs: { keep: 1 } }),
  });
  await send("low");
  assert.deepEqual(seen.chat_template_kwargs, { keep: 1, reasoning_effort: "low" }, "merged into the existing object");
  await send();
  assert.deepEqual(seen.chat_template_kwargs, { keep: 1, reasoning_effort: "high" }, "no choice: the default");
  await send("bogus");
  assert.equal(seen.chat_template_kwargs.reasoning_effort, "high", "a level this engine lacks: the default");
  await send("off");
  assert.equal(seen.chat_template_kwargs.enable_thinking, false);
  const st = await (await fetch(`http://127.0.0.1:${rp}/models`)).json().catch(() => null);
  if (st?.engines) assert.deepEqual(st.engines[0].thinking, { levels: ["off", "low", "high"], default: "high" });
  relay.close(); engine.close();
});
