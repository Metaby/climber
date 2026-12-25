import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createRelayServer, defaultDeps } from "../index.js";
import { normalizeRelayConfig } from "../config.js";
import { checkRelayConfigText, textHash, writeConfigText } from "../configFile.js";

const ORIGINAL = `{
  // engines on this workstation
  "port": 8787,
  "models": { "engines": [{ "name": "a", "baseUrl": "http://127.0.0.1:1/v1" }] }
}
`;

async function start() {
  const dir = mkdtempSync(join(tmpdir(), "climber-relay-config-"));
  const file = join(dir, "relay.config.json");
  writeFileSync(file, ORIGINAL);
  const config = normalizeRelayConfig({ port: 8787, models: { engines: [{ name: "a", baseUrl: "http://127.0.0.1:1/v1" }] } });
  const deps = { ...defaultDeps(":memory:", config), trustLoopback: true, configFile: file };
  const server = createRelayServer(deps);
  await new Promise<void>((res) => server.listen(0, res));
  const port = (server.address() as any).port;
  return { server, deps, port, dir, file, base: `http://127.0.0.1:${port}` };
}

function nextOf(ws: WebSocket, type: string): Promise<any> {
  return new Promise((res) => {
    const handler = (d: Buffer) => { const m = JSON.parse(String(d)); if (m.type === type) { ws.off("message", handler); res(m); } };
    ws.on("message", handler);
  });
}
const opened = (ws: WebSocket) => new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });

let seq = 0;
async function api(ws: WebSocket, method: string, params: Record<string, unknown>): Promise<any> {
  const requestId = `t${++seq}`;
  const r = new Promise<any>((res) => {
    const handler = (d: Buffer) => { const m = JSON.parse(String(d)); if (m.type === "api-result" && m.requestId === requestId) { ws.off("message", handler); res(m); } };
    ws.on("message", handler);
  });
  ws.send(JSON.stringify({ type: "api", requestId, method, params }));
  const m = await r;
  if (m.error) throw new Error(m.error);
  return m.result;
}

test("relay config: checks catch the usual mistakes", () => {
  assert.throws(() => checkRelayConfigText("{ \"port\": 8787,, }"), /not valid JSON/);
  assert.throws(() => checkRelayConfigText("[]"), /JSON object/);
  assert.throws(() => checkRelayConfigText(`{ "port": "x" }`), /port must be a number/);
  assert.throws(() => checkRelayConfigText(`{ "models": { "engines": [{ "name": "a", "baseUrl": "u" }, { "name": "a", "baseUrl": "v" }] } }`), /"a" is used twice/);
  assert.throws(() => checkRelayConfigText(`{ "models": { "engines": [{ "name": "a" }] } }`), /baseUrl is required/);
  assert.throws(() => checkRelayConfigText(`{ "models": { "engines": [{ "name": "a", "baseUrl": "u", "thinking": { "default": "x", "levels": { "low": {} } } }] } }`), /default "x"/);
  assert.equal(checkRelayConfigText(ORIGINAL).models.engines[0].name, "a");
});

test("relay config: writes keep a backup and refuse a stale base", () => {
  const dir = mkdtempSync(join(tmpdir(), "climber-relay-write-"));
  const file = join(dir, "relay.config.json");
  writeFileSync(file, ORIGINAL);
  assert.throws(() => writeConfigText(file, "{}", "0000"), /changed since you opened it/);
  const w = writeConfigText(file, "{ }\n", textHash(ORIGINAL));
  assert.equal(readFileSync(file, "utf8"), "{ }\n");
  assert.ok(w.backup && readFileSync(w.backup, "utf8") === ORIGINAL);
  for (let i = 0; i < 12; i++) writeConfigText(file, `{ "port": ${9000 + i} }\n`);
  assert.equal(readdirSync(dir).filter((f) => f.includes(".bak-")).length, 10, "only the last ten backups are kept");
});

test("relay config: the laptop reads, checks and saves it; engines apply live", async () => {
  const { server, deps, port, file } = await start();
  const sidecar = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`);
  await opened(sidecar);
  const got = await api(sidecar, "config/get", {});
  assert.equal(got.text, ORIGINAL, "comments are kept: the file comes as text");
  assert.equal(got.path, file);

  await assert.rejects(api(sidecar, "config/set", { text: "{ nope", baseHash: got.hash }), /not valid JSON/);
  assert.equal(readFileSync(file, "utf8"), ORIGINAL, "an invalid config is never written");
  assert.deepEqual(await api(sidecar, "config/check", { text: "{}" }), { ok: true });

  const changed = nextOf(sidecar, "relay-config-changed");
  const next = ORIGINAL.replace(`{ "name": "a", "baseUrl": "http://127.0.0.1:1/v1" }`, `{ "name": "b", "baseUrl": "http://127.0.0.1:2/v1" }`).replace("8787", "8788");
  const r = await api(sidecar, "config/set", { text: next, baseHash: got.hash, by: "VS Code" });
  assert.equal(r.applied, "now");
  assert.deepEqual(r.restartNeeded, ["port"]);
  assert.match(r.note, /applied.*port only changes when the relay restarts/s);
  await changed;
  assert.deepEqual((await deps.gateway.status(true)).engines.map((e) => e.name), ["b"]);
  await assert.rejects(api(sidecar, "config/set", { text: ORIGINAL, baseHash: got.hash }), /changed since you opened it/);
  assert.ok(deps.store.auditLog(50).some((e: any) => e.kind === "relay-config-edit" && /VS Code/.test(e.detail)));
  sidecar.close(); server.close();
});

test("relay config: applies once no chat works; a device edits it with the laptop offline", async () => {
  const { server, deps, port, base } = await start();
  const sidecar = new WebSocket(`ws://127.0.0.1:${port}/dial-ws`);
  await opened(sidecar);
  // Pair a device through the real flow.
  const issued = await api(sidecar, "pair/issue", { name: "test" });
  const secret = (await (await fetch(`${base}/pair/redeem`, { method: "POST", body: JSON.stringify({ token: issued.token, name: "Pixel" }) })).json()).secret;

  sidecar.send(JSON.stringify({ type: "event", sessionId: "s1", event: { type: "status", status: { busy: true } } }));
  await new Promise((r) => setTimeout(r, 50));
  const got = await api(sidecar, "config/get", {});
  const r = await api(sidecar, "config/set", { text: ORIGINAL.replace(`"name": "a"`, `"name": "c"`), baseHash: got.hash });
  assert.equal(r.applied, "when-idle");
  assert.deepEqual((await deps.gateway.status(true)).engines.map((e) => e.name), ["a"], "not while a chat works");
  sidecar.close();
  await new Promise((r) => setTimeout(r, 3500));
  assert.deepEqual((await deps.gateway.status(true)).engines.map((e) => e.name), ["c"], "applied once the work is over");

  const phone = new WebSocket(`ws://127.0.0.1:${port}/phone-ws?device=${secret}`);
  await opened(phone);
  const res = nextOf(phone, "phone-result");
  phone.send(JSON.stringify({ type: "phone-request", requestId: "d1", method: "config/get", params: { which: "relay" } }));
  const g = (await res).result;
  assert.match(g.text, /"name": "c"/);
  const saved = nextOf(phone, "phone-result");
  phone.send(JSON.stringify({ type: "phone-request", requestId: "d2", method: "config/set", params: { which: "relay", text: ORIGINAL, baseHash: g.hash } }));
  assert.equal((await saved).result.applied, "now");
  assert.ok(deps.store.auditLog(50).some((e: any) => e.kind === "relay-config-edit" && /device Pixel/.test(e.detail)));
  const local = nextOf(phone, "phone-result");
  phone.send(JSON.stringify({ type: "phone-request", requestId: "d3", method: "config/get", params: { which: "local" } }));
  assert.match((await local).error, /laptop is offline/, "the laptop's config still goes to the laptop");
  phone.close(); server.close();
});
