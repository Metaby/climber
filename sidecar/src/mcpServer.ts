import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSidecar } from "./server.js";
import { loadConfig } from "./config.js";
import { modelAccess } from "./connect.js";
import { RelayClient } from "./relayClient.js";
import { setShell } from "./shell.js";
import { VERSION } from "./version.js";
import type { SessionEvent } from "./agent.js";

/**
 * MCP server front-end (stdio JSON-RPC). Lets any MCP-speaking agent drive the
 * local model through Climber's agent loop: same tools, sandbox and approvals.
 * Runs its own in-process sidecar with a separate data dir; models and relay
 * come from the same config as the VS Code sidecar (~/.climber/config.json).
 *
 * Headless approval policy: CLIMBER_MCP_APPROVAL=allow approves every edit and
 * command (testing only); anything else denies them.
 */
const TOOLS = [
  { name: "climber_new_session", description: "Create a Climber session for a workspace folder.", inputSchema: { type: "object", properties: { workspaceRoot: { type: "string" } }, required: ["workspaceRoot"] } },
  { name: "climber_prompt", description: "Send a prompt to a Climber session and wait for the agent to finish. Returns the answer and a log of tool calls.", inputSchema: { type: "object", properties: { sessionId: { type: "string" }, prompt: { type: "string" } }, required: ["sessionId", "prompt"] } },
  { name: "climber_status", description: "Session status: context usage, model, busy.", inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"] } },
];

async function main(): Promise<void> {
  const cfg = loadConfig();
  setShell(cfg.shell);
  const dataDir = process.env.CLIMBER_DATA_DIR ?? join(homedir(), ".climber", "mcp");
  const relay = cfg.relay?.url ? new RelayClient(cfg.relay.url) : null;
  const access = modelAccess(cfg, join(homedir(), ".climber", "sidecar"), relay);
  const sidecar = createSidecar({
    dataDir, version: VERSION, build: "mcp",
    getLlm: access.getLlm, sideModel: access.sideModel, models: access.models, relay,
    compactionPct: cfg.compactionThreshold, hooks: cfg.hooks, maxParallelSubagents: cfg.maxParallelSubagents,
    maxToolRounds: cfg.maxToolRounds,
  });
  const approveAll = process.env.CLIMBER_MCP_APPROVAL === "allow";
  const logs = new Map<string, string[]>();
  const client = sidecar.addClient("mcp", (sessionId: string, ev: SessionEvent) => {
    if (ev.type === "approval") {
      void sidecar.handle(client, { method: "approval/respond", params: { id: ev.approval.id, approved: approveAll } });
    }
    if (ev.type === "item" && ev.item.kind === "tool" && (ev.item.status === "ok" || ev.item.status === "error" || ev.item.status === "denied")) {
      const l = logs.get(sessionId) ?? [];
      l.push(`${ev.item.status === "ok" ? "✓" : ev.item.status === "denied" ? "✗ denied" : "✗"} ${ev.item.title} — ${ev.item.summary}`);
      logs.set(sessionId, l);
    }
  });
  client.workspaces.add("*");

  const call = async (tool: string, args: Record<string, any>) => {
    switch (tool) {
      case "climber_new_session": {
        client.workspaces.add(String(args.workspaceRoot));
        client.kind = "vscode"; // counts as an open workspace for its own sessions
        return sidecar.handle(client, { method: "session/new", params: { workspaceRoot: args.workspaceRoot } });
      }
      case "climber_prompt": {
        logs.set(String(args.sessionId), []);
        const r = (await sidecar.handle(client, { method: "session/prompt", params: { sessionId: args.sessionId, text: args.prompt, wait: true } })) as { text: string };
        return { text: r.text, tools: logs.get(String(args.sessionId)) ?? [] };
      }
      case "climber_status": return sidecar.handle(client, { method: "session/status", params: { sessionId: args.sessionId } });
      default: throw new Error(`unknown tool ${tool}`);
    }
  };

  const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
  createInterface({ input: process.stdin }).on("line", async (line) => {
    let msg: { id?: number; method?: string; params?: any };
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === undefined) return;
    try {
      if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "climber", version: "0.2.0" } } });
      else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
      else if (msg.method === "tools/call") {
        const out = await call(msg.params?.name, msg.params?.arguments ?? {});
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] } });
      } else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
    } catch (err) {
      send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: String(err instanceof Error ? err.message : err) }] } });
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) void main();
