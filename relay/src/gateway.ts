import { execFile } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fill, type EngineConfig, type RelayConfig } from "./config.js";

/**
 * Model gateway (spec: Model selection, G6/G33). Climber lists exactly the
 * engines configured here that answer; the laptop talks to the active one
 * through /gateway/v1 (so it also works away from home, through the public
 * endpoint). A configurable hook switches engines; switching is refused while
 * any agent works.
 */
export interface EngineStatus {
  name: string;
  label: string;
  /** Model id the engine reports (/v1/models). */
  id: string | null;
  up: boolean;
  active: boolean;
  contextSize?: number;
  compactionPct: number;
  maxParallelSubagents: number;
  subagentMode: "wait" | "continue";
  vision?: boolean;
  /** Thinking levels (names, in order) and the default, when the engine's config defines them. */
  thinking?: { levels: string[]; default: string };
}

export interface GatewayStatus {
  engines: EngineStatus[];
  active: string | null;
  switching: string | null;
  canSwitch: boolean;
  side: { model: string } | null;
}

export class Gateway {
  private cache: { at: number; status: GatewayStatus } | null = null;
  private preferred: string | null = null;
  private switching: string | null = null;
  /** Number of sessions working right now (set by the bridge). */
  busy: () => number = () => 0;
  onSwitched: (name: string) => void = () => {};

  constructor(private cfg: RelayConfig["models"], private readonly fetchFn: typeof fetch = fetch) {}

  /** New engines, switch hook and side model (relay config edited): takes effect with the next request. */
  reconfigure(cfg: RelayConfig["models"]): void {
    this.cfg = cfg;
    this.cache = null;
    if (this.preferred && !cfg.engines.some((e) => e.name === this.preferred)) this.preferred = null;
  }

  private async probe(e: EngineConfig): Promise<{ up: boolean; id: string | null; ctx?: number; vision?: boolean }> {
    try {
      const res = await this.fetchFn(`${e.baseUrl}/models`, { headers: auth(e.apiKey), signal: AbortSignal.timeout(2500) });
      if (!res.ok) return { up: false, id: null };
      const body = (await res.json()) as { data?: { id: string }[]; models?: { model?: string; name?: string }[] };
      const id = body.data?.[0]?.id ?? body.models?.[0]?.model ?? body.models?.[0]?.name ?? null;
      let ctx: number | undefined, vision: boolean | undefined;
      try {
        const p = await this.fetchFn(`${e.baseUrl.replace(/\/v1$/, "")}/props`, { headers: auth(e.apiKey), signal: AbortSignal.timeout(2500) });
        if (p.ok) { const j: any = await p.json(); ctx = j?.default_generation_settings?.n_ctx ?? j?.n_ctx; vision = j?.modalities?.vision; }
      } catch { /* not llama.cpp */ }
      return { up: true, id, ctx, vision };
    } catch { return { up: false, id: null }; }
  }

  async status(fresh = false): Promise<GatewayStatus> {
    if (!fresh && this.cache && Date.now() - this.cache.at < 4000) return this.cache.status;
    const probes = await Promise.all(this.cfg.engines.map((e) => this.probe(e)));
    const upNames = this.cfg.engines.filter((_, i) => probes[i].up).map((e) => e.name);
    const active = this.preferred && upNames.includes(this.preferred) ? this.preferred : upNames[0] ?? null;
    const status: GatewayStatus = {
      engines: this.cfg.engines.map((e, i) => ({
        name: e.name, label: e.label ?? e.name, id: probes[i].id, up: probes[i].up, active: e.name === active,
        contextSize: e.contextSize ?? probes[i].ctx, vision: e.vision ?? probes[i].vision,
        compactionPct: e.compactionPct ?? this.cfg.defaults.compactionPct,
        maxParallelSubagents: e.maxParallelSubagents ?? this.cfg.defaults.maxParallelSubagents,
        subagentMode: e.subagentMode === "continue" || e.subagentMode === "wait" ? e.subagentMode : this.cfg.defaults.subagentMode,
        ...(e.thinking ? { thinking: { levels: Object.keys(e.thinking.levels), default: e.thinking.default } } : {}),
      })),
      active, switching: this.switching,
      canSwitch: !!this.cfg.switchHook,
      side: this.cfg.sideModel ? { model: this.cfg.sideModel.model } : null,
    };
    this.cache = { at: Date.now(), status };
    return status;
  }

  private engine(name: string | null): EngineConfig | undefined { return this.cfg.engines.find((e) => e.name === name); }

  /** Run the switch hook and wait until the engine answers. */
  async switchTo(name: string): Promise<{ ok: boolean; reason?: string }> {
    const e = this.engine(name);
    if (!e) return { ok: false, reason: `unknown model "${name}"` };
    if (this.busy() > 0) return { ok: false, reason: "an agent is working; switch when it is idle" };
    if (this.switching) return { ok: false, reason: `already switching to ${this.switching}` };
    const st = await this.status(true);
    if (st.engines.find((x) => x.name === name)?.up && st.active === name) return { ok: true };
    const hook = this.cfg.switchHook;
    if (!hook) {
      if (st.engines.find((x) => x.name === name)?.up) { this.preferred = name; this.cache = null; this.onSwitched(name); return { ok: true }; }
      return { ok: false, reason: "no switch hook is configured and this engine is not running" };
    }
    this.switching = name;
    try {
      const vars = { name: e.name, switch: e.switch ?? e.name, label: e.label ?? e.name };
      if (hook.type === "command" || (!hook.url && hook.command)) {
        const [cmd, ...args] = fill(hook.command ?? [], vars);
        if (!cmd) return { ok: false, reason: "switchHook.command is empty" };
        await new Promise<void>((resolve, reject) => execFile(cmd, args, { timeout: 120_000 }, (err, _o, se) => (err ? reject(new Error(String(se || err.message))) : resolve())));
      } else {
        const res = await this.fetchFn(fill(hook.url!, vars), {
          method: hook.method ?? "POST",
          headers: { "content-type": "application/json", ...fill(hook.headers ?? {}, vars) },
          body: hook.body === undefined ? undefined : JSON.stringify(fill(hook.body, vars)),
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) return { ok: false, reason: `switch hook answered ${res.status}: ${(await res.text()).slice(0, 200)}` };
      }
      this.preferred = name;
      const until = Date.now() + (hook.waitSeconds ?? 600) * 1000;
      while (Date.now() < until) {
        const p = await this.probe(e);
        if (p.up) { this.cache = null; this.onSwitched(name); return { ok: true }; }
        await new Promise((r) => setTimeout(r, 3000));
      }
      return { ok: false, reason: `${e.label ?? name} did not answer within ${hook.waitSeconds ?? 600} s` };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      this.switching = null;
      this.cache = null;
    }
  }

  /**
   * Forward an OpenAI-compatible request: /gateway/v1/* -> active engine,
   * /gateway/props -> its /props, /gateway/side/v1/* -> the side model.
   */
  async proxy(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    let target: string, key: string | undefined, engine: EngineConfig | undefined;
    if (path.startsWith("/gateway/side/v1/")) {
      const side = this.cfg.sideModel;
      if (!side) return send(res, 404, { error: "no side model configured" });
      target = side.baseUrl + path.slice("/gateway/side/v1".length); key = side.apiKey;
    } else {
      const st = await this.status();
      const e = this.engine(st.active);
      if (!e) return send(res, 503, { error: { message: "no model engine is running on the workstation" } });
      key = e.apiKey; engine = e;
      target = path === "/gateway/props" ? `${e.baseUrl.replace(/\/v1$/, "")}/props` : e.baseUrl + path.slice("/gateway/v1".length);
    }
    const ctrl = new AbortController();
    res.on("close", () => ctrl.abort());
    try {
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      let body: Buffer | undefined;
      if (hasBody) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        body = Buffer.concat(chunks);
        // Thinking level: the chat's choice (x-climber-thinking) or the engine's default, as request fields.
        if (engine?.thinking && path === "/gateway/v1/chat/completions") body = withThinking(body, engine, String(req.headers["x-climber-thinking"] ?? ""));
      }
      const upstream = await this.fetchFn(target, {
        method: req.method, signal: ctrl.signal,
        headers: { "content-type": String(req.headers["content-type"] ?? "application/json"), accept: String(req.headers.accept ?? "*/*"), ...auth(key) },
        body: body ? new Uint8Array(body) : undefined,
      });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store", "x-accel-buffering": "no" });
      if (upstream.body) for await (const chunk of upstream.body as any) res.write(chunk);
      res.end();
    } catch (err) {
      if (!res.headersSent) send(res, 502, { error: { message: `engine unreachable: ${err instanceof Error ? err.message : err}` } });
      else res.end();
    }
  }
}

/** The level's request fields merged into a chat request (objects such as chat_template_kwargs are merged, not replaced). */
export function withThinking(body: Buffer, e: EngineConfig, wanted: string): Buffer {
  const t = e.thinking!;
  const level = Object.prototype.hasOwnProperty.call(t.levels, wanted) ? wanted : t.default;
  let req: any;
  try { req = JSON.parse(body.toString("utf8")); } catch { return body; }
  if (!req || typeof req !== "object") return body;
  for (const [k, v] of Object.entries(t.levels[level] ?? {})) {
    req[k] = v && typeof v === "object" && !Array.isArray(v) && req[k] && typeof req[k] === "object" && !Array.isArray(req[k]) ? { ...req[k], ...v } : v;
  }
  return Buffer.from(JSON.stringify(req));
}

function auth(key?: string): Record<string, string> { return key ? { authorization: `Bearer ${key}` } : {}; }

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
