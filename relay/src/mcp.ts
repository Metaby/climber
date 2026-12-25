/**
 * MCP gateway (G14): tool servers are configured centrally on the relay
 * (relay.config.json "mcp"), optionally per model. Types:
 *   stdio   — any MCP server started as a process
 *   http    — any MCP server over Streamable HTTP
 *   searxng — built-in web_search over a SearXNG instance
 *   fetch   — built-in fetch_url (readable text of a web page)
 * The sidecar lists the tools for its engine and calls them through the relay.
 * Read-only tools need no approval; others are approved sidecar-side (tool + arguments, G34).
 */
import { McpHttpClient, McpStdioClient } from "./mcpClient.js";
import { searxngSearch, fetchText } from "./search.js";
import type { McpServerConfig } from "./config.js";

export interface GatewayTool {
  server: string;
  tool: string;
  /** Name the model sees. */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

type Client = McpStdioClient | McpHttpClient;

const BUILTIN: Record<"searxng" | "fetch", Omit<GatewayTool, "server" | "name">[]> = {
  searxng: [{
    tool: "web_search", readOnly: true,
    description: "Search the web. Use it for current information, release notes, library docs, or anything not in the project.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", description: "1-15, default 8" } }, required: ["query"] },
  }],
  fetch: [{
    tool: "fetch_url", readOnly: true,
    description: "Fetch a web page and return its readable text (HTML is stripped). Use after web_search to read a result.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, offset: { type: "integer", description: "Character offset for long pages" } }, required: ["url"] },
  }],
};

export class McpRegistry {
  private clients = new Map<string, Client>();
  private tools = new Map<string, GatewayTool[]>();
  private instructions = new Map<string, string>();

  constructor(private servers: McpServerConfig[] = []) {}

  /**
   * New tool servers (relay config edited). Servers whose settings changed or that were removed are
   * stopped; unchanged ones keep running. Called only while no chat is working.
   */
  reconfigure(servers: McpServerConfig[]): void {
    const next = new Map(servers.map((s) => [s.id, JSON.stringify(s)]));
    for (const old of this.servers) {
      if (next.get(old.id) === JSON.stringify(old)) continue;
      const c = this.clients.get(old.id);
      if (c) { c.onExit = () => {}; try { c.stop(); } catch { /* gone */ } }
      this.clients.delete(old.id); this.tools.delete(old.id); this.instructions.delete(old.id);
    }
    this.servers = servers;
  }

  private enabledFor(s: McpServerConfig, model: string): boolean {
    return !s.models?.length || s.models.includes(model) || model === "*";
  }

  private async client(s: McpServerConfig): Promise<Client> {
    let c = this.clients.get(s.id);
    if (!c) {
      c = s.type === "stdio" ? new McpStdioClient(s.command!, s.args ?? [], s.env) : new McpHttpClient(s.url!, s.headers ?? {});
      c.onExit = () => { this.clients.delete(s.id); this.tools.delete(s.id); };
      this.clients.set(s.id, c);
      try {
        const init = await c.start();
        if (init?.instructions) this.instructions.set(s.id, String(init.instructions));
      } catch (e) { this.clients.delete(s.id); throw e; }
    }
    return c;
  }

  private async serverTools(s: McpServerConfig): Promise<GatewayTool[]> {
    const cached = this.tools.get(s.id);
    if (cached) return cached;
    let list: GatewayTool[];
    if (s.type === "searxng" || s.type === "fetch") {
      list = BUILTIN[s.type].map((t) => ({ ...t, server: s.id, name: `${s.prefix ?? ""}${t.tool}` }));
    } else {
      const c = await this.client(s);
      list = (await c.listTools()).map((t: any) => ({
        server: s.id, tool: String(t.name), name: `${s.prefix ?? ""}${t.name}`.replace(/[^\w-]/g, "_").slice(0, 64),
        description: String(t.description ?? ""), inputSchema: t.inputSchema ?? { type: "object", properties: {} },
        readOnly: Boolean(s.readOnly) || Boolean(t.annotations?.readOnlyHint),
      }));
    }
    this.tools.set(s.id, list);
    return list;
  }

  /** Tools for a model (engine name), plus guidance for its system prompt. Unavailable servers are skipped. */
  async listTools(model: string): Promise<{ tools: GatewayTool[]; instructions: string[]; errors: string[] }> {
    const tools: GatewayTool[] = [];
    const instructions: string[] = [];
    const errors: string[] = [];
    await Promise.all(this.servers.filter((s) => this.enabledFor(s, model)).map(async (s) => {
      try {
        const list = await this.serverTools(s);
        tools.push(...list);
        const text = s.instructions ?? this.instructions.get(s.id);
        if (text && list.length) instructions.push(`${s.id} (tools ${list.map((t) => t.name).join(", ")}): ${text}`);
      } catch (e) { errors.push(`${s.id}: ${e instanceof Error ? e.message : e}`); }
    }));
    const seen = new Set<string>();
    return { tools: tools.filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true))), instructions, errors };
  }

  async callTool(server: string, tool: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
    const s = this.servers.find((x) => x.id === server);
    if (!s) throw new Error(`unknown MCP server ${server}`);
    if (s.type === "searxng") {
      const limit = Math.min(Math.max(Number(args.limit) || 8, 1), 15);
      const results = (await searxngSearch(String(args.query ?? ""), s.url!)).slice(0, limit);
      return { text: results.length ? results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join("\n") : "no results" };
    }
    if (s.type === "fetch") return { text: await fetchText(String(args.url ?? ""), Number(args.offset) || 0) };
    const r = await (await this.client(s)).callTool(tool, args);
    const text = (r?.content ?? []).map((p: any) => (p.type === "text" ? p.text : p.type === "resource" ? p.resource?.text ?? "[resource]" : `[${p.type}]`)).join("\n");
    return { text: text || JSON.stringify(r), isError: Boolean(r?.isError) };
  }
}
