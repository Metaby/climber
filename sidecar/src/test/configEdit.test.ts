import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSidecar, type Client } from "../server.js";
import type { ChatMessage, Llm, StreamHandlers, StreamResult } from "../llm.js";
import type { SessionEvent } from "../agent.js";
import { checkLocalConfigText, editConfigText, maskSecrets, MASK, textHash } from "../configEdit.js";

const CONFIG = `{
  // where the models are
  "relay": { "url": "http://192.0.2.1:8787", "publicUrl": "https://relay.example" },
  "apiKey": "sk-very-secret",
  "sideModel": { "url": "https://user:hunter2@side.example/v1?key=abc123", "model": "small" },
  "maxToolRounds": 40
}
`;

test("config: secrets are masked, comments and layout kept", () => {
  const m = maskSecrets(CONFIG);
  assert.ok(!m.includes("sk-very-secret") && !m.includes("hunter2") && !m.includes("abc123"));
  assert.match(m, new RegExp(`"apiKey": "${MASK}"`));
  assert.match(m, /\/\/ where the models are/);
  assert.match(m, /"maxToolRounds": 40/);
  assert.equal(maskSecrets(`{ "headers": { "Authorization": "Bearer x", "Accept": "json" }, "env": { "HF_TOKEN": "t" } }`),
    `{ "headers": { "Authorization": "${MASK}", "Accept": "json" }, "env": { "HF_TOKEN": "${MASK}" } }`);
});

test("config: the agent's edits apply to the real text and never touch masked values", () => {
  const next = editConfigText(CONFIG, [{ old_text: `"maxToolRounds": 40`, new_text: `"maxToolRounds": 60` }]);
  assert.match(next, /"maxToolRounds": 60/);
  assert.match(next, /sk-very-secret/, "the real key stays");
  assert.throws(() => editConfigText(CONFIG, [{ old_text: `"apiKey": "${MASK}"`, new_text: `"apiKey": "x"` }]), /masked values/);
  assert.throws(() => editConfigText(CONFIG, [{ old_text: "nope", new_text: "x" }]), /not found/);
  assert.throws(() => editConfigText(CONFIG, [{ old_text: `"`, new_text: "x" }]), /more than once/);
  const crlf = CONFIG.replace(/\n/g, "\r\n");
  assert.equal(editConfigText(crlf, [{ old_text: `"apiKey": "sk-very-secret",\n  "sideModel"`, new_text: `"apiKey": "sk-very-secret",\n  "shell": "bash",\n  "sideModel"` }]).includes(`"shell": "bash",\r\n`), true, "Windows line endings are kept");
});

test("config: the local check finds mistakes and unknown settings", () => {
  assert.throws(() => checkLocalConfigText("{ \"models\": "), /not valid JSON/);
  assert.throws(() => checkLocalConfigText(`{ "models": "http://x" }`), /models must be a string list/);
  assert.throws(() => checkLocalConfigText(`{ "relay": { "url": "192.0.2.1" } }`), /relay.url must be an http/);
  assert.throws(() => checkLocalConfigText(`{ "sideModel": { "url": "http://x" } }`), /sideModel needs url and model/);
  assert.throws(() => checkLocalConfigText(`{ "hooks": { "afterEdit": [{ "command": "npm test" }] } }`), /command must be a list/);
  assert.deepEqual(checkLocalConfigText(`{ "sideModel": false, "relay": { "url": "http://x:1" }, "colour": 1 }`).warnings, ['unknown setting "colour" (ignored)']);
  assert.deepEqual(checkLocalConfigText(CONFIG).warnings, []);
});

/** Model that follows a script of tool calls. */
class ScriptLlm implements Llm {
  info = { baseUrl: "fake", id: "fake", contextSize: 100_000, vision: false };
  calls = 0;
  seen: string[] = [];
  constructor(private readonly steps: { name: string; args: Record<string, unknown> }[][]) {}
  async stream(messages: ChatMessage[], _t: unknown, h: StreamHandlers): Promise<StreamResult> {
    const last = [...messages].reverse().find((m) => m.role === "tool") as { content: string } | undefined;
    if (last && this.calls > 0) this.seen.push(String(last.content));
    const calls = this.steps[this.calls++];
    if (!calls) h.onContent?.("done");
    return {
      content: calls ? "" : "done", reasoning: "", finishReason: calls ? "tool_calls" : "stop", promptTokens: 100, completionTokens: 10, tokPerSec: 50,
      toolCalls: (calls ?? []).map((c, i) => ({ id: `c${this.calls}-${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    };
  }
  async complete(): Promise<string> { return "summary"; }
}

function setup(llm: Llm, approve: boolean) {
  const dataDir = mkdtempSync(join(tmpdir(), "climber-cfg-"));
  const ws = mkdtempSync(join(tmpdir(), "climber-cfgws-"));
  const configDir = mkdtempSync(join(tmpdir(), "climber-cfgfile-"));
  const configFile = join(configDir, "config.json");
  writeFileSync(configFile, CONFIG);
  let saved = 0;
  const sidecar = createSidecar({ dataDir, memoryFile: join(dataDir, "memory.md"), version: "0.4.0", build: "test", getLlm: async () => llm, watcherIntervalMs: null, retryBaseMs: 5, resumeDelayMs: 0, relay: null, configFile, onConfigSaved: () => { saved++; } });
  const events: SessionEvent[] = [];
  let client: Client;
  client = sidecar.addClient("test", (_sid, ev) => {
    events.push(ev);
    if (ev.type === "approval") void sidecar.handle(client, { method: "approval/respond", params: { id: ev.approval.id, approved: approve } });
  });
  client.kind = "vscode";
  client.workspaces.add(ws);
  return { sidecar, client, ws, events, configDir, configFile, saved: () => saved };
}

test("config RPCs: read as text, checked before saving, backup kept, stale saves refused", async () => {
  const t = setup(new ScriptLlm([]), true);
  const got = (await t.sidecar.handle(t.client, { method: "config/get", params: { which: "local" } })) as any;
  assert.equal(got.text, CONFIG, "the user's editor gets the real file, comments and keys included");
  await assert.rejects(t.sidecar.handle(t.client, { method: "config/set", params: { which: "local", text: "{ broken", baseHash: got.hash } }), /not valid JSON/);
  assert.equal(readFileSync(t.configFile, "utf8"), CONFIG);
  assert.equal(t.saved(), 0);
  const next = CONFIG.replace("40", "50");
  const r = (await t.sidecar.handle(t.client, { method: "config/set", params: { which: "local", text: next, baseHash: got.hash } })) as any;
  assert.equal(r.applied, "restart");
  assert.match(r.note, /restarts with it once no chat is working/);
  assert.equal(readFileSync(t.configFile, "utf8"), next);
  assert.equal(t.saved(), 1, "the sidecar is told to restart onto it");
  assert.ok(readdirSync(t.configDir).some((f) => f.startsWith("config.json.bak-")));
  await assert.rejects(t.sidecar.handle(t.client, { method: "config/set", params: { which: "local", text: CONFIG, baseHash: got.hash } }), /changed since you opened it/);
  assert.equal(r.hash, textHash(next));
  await assert.rejects(t.sidecar.handle(t.client, { method: "config/get", params: { which: "relay" } }), /no workstation relay/);
  await assert.rejects(t.sidecar.handle(t.client, { method: "config/get", params: { which: "other" } }), /which must be/);
});

test("agent: reads the config masked; every edit asks a human, also in allow-all mode", async () => {
  const llm = new ScriptLlm([
    [{ name: "read_config", args: { which: "local" } }],
    [{ name: "edit_config", args: { which: "local", edits: [{ old_text: `"maxToolRounds": 40`, new_text: `"maxToolRounds": 80` }] } }],
  ]);
  const t = setup(llm, true);
  const id = ((await t.sidecar.handle(t.client, { method: "session/new", params: { workspaceRoot: t.ws } })) as any).session.id;
  await t.sidecar.handle(t.client, { method: "session/setMode", params: { sessionId: id, mode: "all" } });
  await t.sidecar.handle(t.client, { method: "session/prompt", params: { sessionId: id, text: "raise the tool rounds", wait: true } });
  assert.ok(!llm.seen[0].includes("sk-very-secret") && llm.seen[0].includes(MASK), "the model never sees the key");
  const asked = t.events.filter((e) => e.type === "approval").map((e: any) => e.approval);
  assert.equal(asked.length, 1, "allow-all still asks for Climber's own settings");
  assert.equal(asked[0].title, "Change the local config (laptop)");
  assert.ok(!JSON.stringify(asked[0].diff).includes("sk-very-secret"), "the approval's diff is masked too");
  assert.ok(asked[0].diff.some((l: any) => l.t === "+" && l.s.includes("80")));
  const text = readFileSync(t.configFile, "utf8");
  assert.match(text, /"maxToolRounds": 80/);
  assert.match(text, /sk-very-secret/, "the key is kept as it was");
  assert.equal(t.saved(), 1);
});

test("agent: a denied config edit changes nothing", async () => {
  const llm = new ScriptLlm([[{ name: "edit_config", args: { which: "local", edits: [{ old_text: `"maxToolRounds": 40`, new_text: `"maxToolRounds": 80` }] } }]]);
  const t = setup(llm, false);
  const id = ((await t.sidecar.handle(t.client, { method: "session/new", params: { workspaceRoot: t.ws } })) as any).session.id;
  await t.sidecar.handle(t.client, { method: "session/prompt", params: { sessionId: id, text: "go", wait: true } });
  assert.equal(readFileSync(t.configFile, "utf8"), CONFIG);
  assert.equal(t.saved(), 0);
});
