import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { createRelayServer, defaultDeps, isLanAddress } from "../index.js";
import { normalizeRelayConfig } from "../config.js";

async function start(trustLoopback = true) {
  const deps = { ...defaultDeps(":memory:", normalizeRelayConfig({ publicUrl: "https://relay.example" })), trustLoopback };
  const server = createRelayServer(deps);
  await new Promise<void>((res) => server.listen(0, res));
  const port = (server.address() as any).port;
  return { server, deps, port, base: `http://127.0.0.1:${port}` };
}

function nextOf(ws: WebSocket, type: string): Promise<any> {
  return new Promise((res) => {
    const handler = (d: Buffer) => { const m = JSON.parse(String(d)); if (m.type === type) { ws.off("message", handler); res(m); } };
    ws.on("message", handler);
  });
}

const opened = (ws: WebSocket) => new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
const closed = (ws: WebSocket) => new Promise<number>((res) => ws.once("close", (code) => res(code)));

/** Pair a phone through the real flow: sidecar issues a token, phone redeems it. */
async function pair(base: string, sidecar: WebSocket): Promise<string> {
  const r = nextOf(sidecar, "api-result");
  sidecar.send(JSON.stringify({ type: "api", requestId: "p1", method: "pair/issue", params: { name: "test" } }));
  const issued = (await r).result;
  assert.match(issued.url, /#pair=/);
  const res = await fetch(`${base}/pair/redeem`, { method: "POST", body: JSON.stringify({ token: issued.token, name: "Pixel" }) });
  assert.equal(res.status, 200);
  const again = await fetch(`${base}/pair/redeem`, { method: "POST", body: JSON.stringify({ token: issued.token }) });
  assert.equal(again.status, 401, "pairing tokens are single-use");
  return (await res.json()).secret;
}

test("bridge: paired phone request forwards to sidecar, result and events come back", async () => {
  const { server, port, base } = await start();
  const sidecar = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`);
  await opened(sidecar);
  const secret = await pair(base, sidecar);
  const phone = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}`);
  const status = nextOf(phone, "sidecar");
  await opened(phone);
  assert.equal((await status).online, true);

  const fwd = nextOf(sidecar, "forward");
  const result = nextOf(phone, "phone-result");
  phone.send(JSON.stringify({ type: "phone-request", requestId: "r1", method: "session/list", params: {} }));
  const f = await fwd;
  assert.equal(f.method, "session/list");
  sidecar.send(JSON.stringify({ type: "forward-result", requestId: "r1", result: { sessions: [{ id: "s1" }] } }));
  assert.deepEqual((await result).result, { sessions: [{ id: "s1" }] });

  const ev = nextOf(phone, "event");
  sidecar.send(JSON.stringify({ type: "event", sessionId: "s1", event: { type: "delta", id: "a", field: "text", text: "hi" } }));
  assert.equal((await ev).event.text, "hi");

  const gone = nextOf(phone, "sidecar");
  sidecar.close();
  assert.equal((await gone).online, false);
  const offline = nextOf(phone, "phone-result");
  phone.send(JSON.stringify({ type: "phone-request", requestId: "r2", method: "session/list" }));
  assert.match((await offline).error, /offline/);
  phone.close(); server.close();
});

test("an oversized message ends only its own link: the relay and the other links go on", async () => {
  const deps = { ...defaultDeps(":memory:", normalizeRelayConfig({ publicUrl: "https://relay.example" })), trustLoopback: true, maxPayload: 64 * 1024 };
  const server = createRelayServer(deps);
  await new Promise<void>((res) => server.listen(0, res));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  const sidecar = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`);
  await opened(sidecar);
  const secret = await pair(base, sidecar);
  const phone = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}`);
  await opened(phone);
  const big = JSON.stringify({ type: "phone-request", requestId: "big", method: "session/list", params: { pad: "x".repeat(100 * 1024) } });

  // From a phone: that phone is closed (1009, too large), the laptop stays connected.
  const phoneClosed = closed(phone);
  phone.send(big);
  assert.equal(await phoneClosed, 1009);
  const other = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}`);
  await opened(other);
  const fwd = nextOf(sidecar, "forward");
  const result = nextOf(other, "phone-result");
  other.send(JSON.stringify({ type: "phone-request", requestId: "r1", method: "session/list", params: {} }));
  assert.equal((await fwd).requestId, "r1", "the laptop's link still works");
  sidecar.send(JSON.stringify({ type: "forward-result", requestId: "r1", result: { sessions: [] } }));
  assert.deepEqual((await result).result, { sessions: [] });

  // From the laptop: its link is closed, the phone hears it is offline, the relay still answers.
  const offline = nextOf(other, "sidecar");
  const sidecarClosed = closed(sidecar);
  sidecar.send(big);
  assert.equal(await sidecarClosed, 1009);
  assert.equal((await offline).online, false);
  const back = nextOf(other, "sidecar");
  const again = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`);
  const hello = nextOf(again, "relay-hello");
  await opened(again);
  assert.ok((await hello).version, "the relay still takes the laptop back");
  assert.equal((await back).online, true, "and tells the phone");
  again.close(); other.close(); server.close();
});

test("unpaired phones are refused; revoking a device closes it immediately", async () => {
  const { server, port, base } = await start();
  const stranger = new WebSocket(`ws://127.0.0.1:${port}/phone-ws`);
  assert.equal(await closed(stranger), 4401);
  assert.equal((await fetch(`${base}/history`)).status, 401);

  const sidecar = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`);
  await opened(sidecar);
  const secret = await pair(base, sidecar);
  const phone = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}`);
  const hello = nextOf(phone, "phone-hello");
  await opened(phone);
  const deviceId = (await hello).device.id;
  assert.equal((await fetch(`${base}/history`, { headers: { "x-climber-device": secret } })).status, 200);

  const shut = closed(phone);
  const r = nextOf(sidecar, "api-result");
  sidecar.send(JSON.stringify({ type: "api", requestId: "rv", method: "devices/revoke", params: { id: deviceId } }));
  assert.equal((await r).result.closed, 1);
  assert.equal(await shut, 4401);
  assert.equal((await fetch(`${base}/history`, { headers: { "x-climber-device": secret } })).status, 401);
  const again = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}`);
  assert.equal(await closed(again), 4401);
  sidecar.close(); server.close();
});

test("sidecars outside the LAN need the relay key", async () => {
  const { server, port, deps } = await start(false);
  const anon = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`);
  assert.equal(await closed(anon), 4401);
  const key = deps.store.getMeta("sidecar_key");
  // The key as a header (what sidecars send); ?key= still works for the previous release.
  const ok = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`, { headers: { "x-climber-key": String(key) } } as any);
  const hello = nextOf(ok, "relay-hello");
  await opened(ok);
  assert.equal((await hello).type, "relay-hello");
  ok.close();
  const legacy = new WebSocket(`ws://127.0.0.1:${port}/dial-ws?key=${key}`);
  await opened(legacy); legacy.close();
  const wrong = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`, { headers: { "x-climber-key": "nope" } } as any);
  assert.equal(await closed(wrong), 4401);
  server.close();
  assert.equal(isLanAddress("::ffff:192.168.1.99"), true);
  assert.equal(isLanAddress("127.0.0.1"), false);
});

test("two sidecars: lists are merged, session requests go to the owner", async () => {
  const { server, port, base } = await start();
  const a = new WebSocket(`ws://127.0.0.1:${port}/dial-ws?id=laptop-a`);
  const b = new WebSocket(`ws://127.0.0.1:${port}/dial-ws?id=laptop-b`);
  await Promise.all([opened(a), opened(b)]);
  const secret = await pair(base, a);
  const phone = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}`);
  await opened(phone);
  for (const [ws, id] of [[a, "sa"], [b, "sb"]] as const) {
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.type !== "forward") return;
      if (m.method === "session/list") ws.send(JSON.stringify({ type: "forward-result", requestId: m.requestId, result: { sessions: [{ id }] } }));
      if (m.method === "session/open") ws.send(JSON.stringify({ type: "forward-result", requestId: m.requestId, result: { from: id } }));
    });
  }
  const list = nextOf(phone, "phone-result");
  phone.send(JSON.stringify({ type: "phone-request", requestId: "l", method: "session/list" }));
  assert.deepEqual((await list).result.sessions.map((s: any) => s.id).sort(), ["sa", "sb"]);
  const open = nextOf(phone, "phone-result");
  phone.send(JSON.stringify({ type: "phone-request", requestId: "o", method: "session/open", params: { sessionId: "sb" } }));
  assert.equal((await open).result.from, "sb");
  a.close(); b.close(); phone.close(); server.close();
});

test("vapid public key is generated once and served", async () => {
  const { server, base } = await start();
  const k1 = (await (await fetch(`${base}/vapid`)).json()).publicKey;
  const k2 = (await (await fetch(`${base}/vapid`)).json()).publicKey;
  assert.equal(k1, k2);
  assert.equal(Buffer.from(k1, "base64url").length, 65);
  server.close();
});

test("protocol: current and previous accepted, others get a clear close reason", async () => {
  const { server, port, base } = await start();
  const { PROTOCOL, MIN_PROTOCOL } = await import("../protocol.js");
  const reason = (ws: WebSocket) => new Promise<[number, string]>((res) => ws.once("close", (code, r) => res([code, r.toString()])));
  const newer = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`, { headers: { "x-climber-protocol": String(PROTOCOL + 1) } });
  const [c1, r1] = await reason(newer);
  assert.equal(c1, 4426); assert.match(r1, /update the relay/);
  const older = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`, { headers: { "x-climber-protocol": String(MIN_PROTOCOL - 1) } });
  const [c2, r2] = await reason(older);
  assert.equal(c2, 4426); assert.match(r2, /update Climber in VS Code/);
  const legacy = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`); // no header = protocol 2 (previous release)
  await opened(legacy);
  const secret = await pair(base, legacy);
  const stale = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}&proto=${PROTOCOL + 5}`);
  assert.equal(await closed(stale), 4426);
  const phone = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}&proto=${PROTOCOL}`);
  const hello = nextOf(phone, "sidecar");
  assert.equal((await hello).protocol, 2, "phones learn that the laptop runs the older protocol");
  phone.close(); legacy.close(); server.close();
});

test("protocol numbers agree across sidecar, relay, extension and phone", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const num = (file: string) => Number(/PROTOCOL = (\d+)/.exec(readFileSync(root + file, "utf8"))?.[1]);
  const { PROTOCOL } = await import("../protocol.js");
  for (const f of ["sidecar/src/protocol.ts", "extension/src/client.ts", "phone/app.js"]) assert.equal(num(f), PROTOCOL, f);
});

test("push: approvals and questions are pushed; answering sends a silent dismiss (not to Apple)", async () => {
  const { createServer } = await import("node:http");
  const { createECDH, randomBytes } = await import("node:crypto");
  const hits: { path: string; ttl: string }[] = [];
  const sink = createServer((q, r) => { q.resume(); q.on("end", () => { hits.push({ path: String(q.url), ttl: String(q.headers.ttl) }); r.writeHead(201); r.end(); }); });
  await new Promise<void>((r) => sink.listen(0, "127.0.0.1", () => r()));
  const sp = (sink.address() as any).port;
  const { server, port, deps } = await start();
  const sub = (path: string) => { const e = createECDH("prime256v1"); e.generateKeys();
    return { endpoint: `http://127.0.0.1:${sp}${path}`, keys: { p256dh: e.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } }; };
  try {
  deps.store.addPushSubscription(sub("/fcm/1"), "dev-a");
  deps.store.addPushSubscription(sub("/web.push.apple.com/2"), "dev-b");
  var sidecar = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`);
  await opened(sidecar);
  const send = (event: any) => sidecar.send(JSON.stringify({ type: "event", sessionId: "s1", event }));
  const settle = () => new Promise((r) => setTimeout(r, 300));
  send({ type: "approval", approval: { id: "ap-1", summary: "npm test" } }); await settle();
  send({ type: "approval-done", id: "ap-1", decision: "approved", by: "vscode" }); await settle();
  send({ type: "approval-done", id: "ap-unknown", decision: "approved", by: "vscode" }); await settle();
  send({ type: "item", item: { id: "q-1", kind: "question", text: "Which DB?" } }); await settle();
  send({ type: "item", item: { id: "q-1", kind: "question", text: "Which DB?", answer: "SQLite" } }); await settle();
  const seen = hits.map((h) => `${h.path.startsWith("/fcm") ? "fcm" : "apple"}:${h.ttl}`).sort();
  // approval (ttl 300) to both, dismiss (600) to fcm only, question (86400) to both, its dismiss to fcm only
  assert.deepEqual(seen, ["apple:300", "apple:86400", "fcm:300", "fcm:600", "fcm:600", "fcm:86400"]);
  sidecar.close();
  } finally { server.close(); sink.close(); server.closeAllConnections?.(); sink.closeAllConnections?.(); }
});
