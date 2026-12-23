import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { loadConfig, parseJsonc } from "../config.js";
import { modelAccess } from "../connect.js";
import { setShell, shellInfo } from "../shell.js";

test("config: JSON with comments; environment overrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "climber-cfg-"));
  const file = join(dir, "config.json");
  writeFileSync(file, `{
    // relay
    "relay": { "url": "http://relay:8787", "publicUrl": "https://relay.example" },
    "models": ["http://a/v1",], /* trailing comma */
  }`);
  const c = loadConfig(file);
  assert.equal(c.relay?.publicUrl, "https://relay.example");
  assert.deepEqual(c.models, ["http://a/v1"]);
  process.env.CLIMBER_MODEL_URLS = "http://x/v1, http://y/v1";
  try { assert.deepEqual(loadConfig(file).models, ["http://x/v1", "http://y/v1"]); }
  finally { delete process.env.CLIMBER_MODEL_URLS; }
  assert.deepEqual(parseJsonc('{"u": "http://keep//this"}'), { u: "http://keep//this" });
});

test("shell: configurable", () => {
  setShell("powershell");
  assert.equal(shellInfo().kind, "powershell");
  setShell("C:/tools/bash.exe");
  assert.deepEqual(shellInfo(), { kind: "bash", file: "C:/tools/bash.exe" });
  setShell("auto");
});

function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, url: `http://127.0.0.1:${(server.address() as any).port}` })));
}

test("model access: through the relay gateway (public URL with key), per-model settings, side model", async () => {
  const seenKeys: string[] = [];
  const { server, url } = await listen((req, res) => {
    seenKeys.push(String(req.headers["x-climber-key"] ?? ""));
    if (req.headers["x-climber-key"] !== "secret") { res.writeHead(401); res.end(); return; }
    res.setHeader("content-type", "application/json");
    if (req.url === "/gateway/models") return void res.end(JSON.stringify({
      active: "big", canSwitch: true, side: { model: "tiny" },
      engines: [{ name: "big", label: "Big Model", active: true, up: true, compactionPct: 65, maxParallelSubagents: 3, contextSize: 50000 }],
    }));
    if (req.url === "/gateway/v1/models") return void res.end(JSON.stringify({ data: [{ id: "big-1" }] }));
    res.writeHead(404); res.end();
  });
  const dataDir = mkdtempSync(join(tmpdir(), "climber-acc-"));
  writeFileSync(join(dataDir, "relay.key"), "secret");
  const access = modelAccess({ relay: { url: "http://127.0.0.1:9/", publicUrl: url } }, dataDir, null);
  const llm = await access.getLlm();
  assert.equal(llm?.info.id, "big-1");
  assert.equal(llm?.info.label, "Big Model");
  assert.equal(llm?.info.compactionPct, 65);
  assert.equal(llm?.info.maxParallelSubagents, 3);
  assert.equal(llm?.info.contextSize, 50000);
  assert.equal(llm?.info.headers?.["x-climber-key"], "secret");
  const side = await access.sideModel();
  assert.equal(side?.id, "tiny");
  assert.match(side!.endpoint, /\/gateway\/side\/v1$/);
  assert.ok(seenKeys.every((k) => k === "secret"));
  server.close();
});

test("model access: direct endpoints without a relay", async () => {
  const { server, url } = await listen((req, res) => {
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "local" }] }));
    res.writeHead(404); res.end();
  });
  const access = modelAccess({ models: ["http://127.0.0.1:9/v1", `${url}/v1`], sideModel: false }, mkdtempSync(join(tmpdir(), "c-")), null);
  assert.equal((await access.getLlm())?.info.id, "local");
  assert.equal(await access.sideModel(), null);
  const list: any = await access.models.list();
  assert.equal(list.canSwitch, false);
  assert.equal(list.engines.filter((e: any) => e.up).length, 1);
  assert.equal((await access.models.switchTo("x")).ok, false);
  server.close();
});

test("streaming reports a live tokens/s while the reply is still coming", async () => {
  const { createServer } = await import("node:http");
  const { HttpLlm } = await import("../llm.js");
  const server = createServer(async (_q, r) => {
    r.writeHead(200, { "content-type": "text/event-stream" });
    for (let i = 0; i < 30; i++) {
      const delta = i < 10 ? { content: "x" } : { tool_calls: [{ index: 0, ...(i === 10 ? { id: "c1", function: { name: "write_file", arguments: "{" } } : { function: { arguments: "a" } }) }] };
      r.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      await new Promise((res) => setTimeout(res, 50));
    }
    r.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], timings: { predicted_n: 30, predicted_per_second: 19.5 } })}\n\ndata: [DONE]\n\n`);
    r.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  try {
    const llm = new HttpLlm({ baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1`, id: "m", contextSize: 1000, vision: false });
    const live: number[] = [];
    const res = await llm.stream([{ role: "user", content: "hi" }], [], { onProgress: (_n, rate) => live.push(rate) });
    assert.ok(live.length >= 1, "at least one live figure during the stream");
    assert.ok(live.every((r) => r > 10 && r < 30), `about 20 tok/s, got ${live.map(Math.round)}`);
    assert.equal(res.tokPerSec, 19.5, "the server's own figure at the end");
  } finally { server.close(); }
});
