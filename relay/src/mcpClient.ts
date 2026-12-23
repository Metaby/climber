import { spawn, type ChildProcess } from "node:child_process";
import { VERSION } from "./version.js";

/**
 * Minimal MCP stdio client (JSON-RPC 2.0 over newline-delimited JSON).
 * Used for stdio MCP servers configured on the relay (relay.config.json "mcp").
 */
export class McpStdioClient {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private buffer = "";

  onExit: (() => void) | null = null;
  private initResult: any = null;

  constructor(private readonly command: string, private readonly args: string[], private readonly env?: Record<string, string>) {}

  /** Start the server once; resolves with its initialize result (capabilities, instructions). */
  async start(): Promise<any> {
    if (this.proc) return this.initResult;
    this.proc = spawn(this.command, this.args, { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...(this.env ?? {}) } });
    this.proc.stdout!.on("data", (chunk: Buffer) => this.onData(chunk.toString("utf8")));
    this.proc.on("exit", () => {
      for (const { reject } of this.pending.values()) reject(new Error("MCP server exited"));
      this.pending.clear();
      this.proc = null;
      this.onExit?.();
    });
    this.proc.on("error", () => { /* reported through exit */ });
    this.initResult = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "climber-relay", version: VERSION },
    });
    this.notify("notifications/initialized", {});
    return this.initResult;
  }

  private onData(text: string): void {
    this.buffer += text;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string } };
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
        }
      } catch { /* ignore non-JSON lines */ }
    }
  }

  private request(method: string, params: unknown): Promise<any> {
    if (!this.proc?.stdin) return Promise.reject(new Error("MCP client not started"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP ${method} timed out`)); }, 120_000);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.proc!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  private notify(method: string, params: unknown): void {
    this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async listTools(): Promise<any[]> {
    const res = await this.request("tools/list", {});
    return res?.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<any> {
    return this.request("tools/call", { name, arguments: args });
  }

  stop(): void { this.proc?.kill(); this.proc = null; }
}

/**
 * MCP client for the Streamable HTTP transport: JSON-RPC via POST; the server
 * answers with JSON or an SSE stream; the session id travels in Mcp-Session-Id.
 */
export class McpHttpClient {
  private session: string | null = null;
  private nextId = 1;
  private initResult: any = null;
  onExit: (() => void) | null = null;

  constructor(private readonly url: string, private readonly headers: Record<string, string> = {}, private readonly fetchFn: typeof fetch = fetch) {}

  private async post(body: unknown, expectReply: boolean): Promise<any> {
    const res = await this.fetchFn(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-03-26", ...(this.session ? { "mcp-session-id": this.session } : {}), ...this.headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.session = sid;
    if (!res.ok && res.status !== 202) {
      if (res.status === 404 && this.session) { this.session = null; this.initResult = null; }
      throw new Error(`MCP server ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    if (!expectReply) return null;
    const id = (body as { id?: number }).id;
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) {
      const text = await res.text();
      for (const block of text.split(/\r?\n\r?\n/)) {
        const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
        if (!data) continue;
        try { const msg = JSON.parse(data); if (msg.id === id) { if (msg.error) throw new Error(msg.error.message); return msg.result; } }
        catch (e) { if (e instanceof SyntaxError) continue; throw e; }
      }
      throw new Error("MCP server sent no reply");
    }
    const msg = await res.json();
    if (msg.error) throw new Error(msg.error.message);
    return msg.result;
  }

  async start(): Promise<any> {
    if (this.initResult) return this.initResult;
    this.initResult = await this.post({ jsonrpc: "2.0", id: this.nextId++, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "climber-relay", version: "0.2.0" },
    } }, true);
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, false).catch(() => {});
    return this.initResult;
  }

  async listTools(): Promise<any[]> {
    await this.start();
    return (await this.post({ jsonrpc: "2.0", id: this.nextId++, method: "tools/list", params: {} }, true))?.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<any> {
    await this.start();
    return this.post({ jsonrpc: "2.0", id: this.nextId++, method: "tools/call", params: { name, arguments: args } }, true);
  }

  stop(): void { this.session = null; this.initResult = null; }
}
