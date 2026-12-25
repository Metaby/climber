import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Relay configuration (relay.config.json, JSON with comments). Everything that
 * is specific to one installation lives here: the model engines, the hook that
 * switches between them, the side model and the MCP tool servers.
 * See relay/relay.config.example.jsonc.
 */

export interface EngineConfig {
  /** Stable name, used by /model and the switch hook. */
  name: string;
  label?: string;
  /** OpenAI-compatible base URL as the relay reaches it, e.g. http://127.0.0.1:8080/v1 */
  baseUrl: string;
  apiKey?: string;
  /** Value for {switch} in the switch hook (e.g. the dashboard mode id). Default: name. */
  switch?: string;
  /** Per-model settings (spec: gateway per-model configuration). */
  contextSize?: number;
  compactionPct?: number;
  maxParallelSubagents?: number;
  /** While subagents run, the main agent "wait"s for their reports (default) or "continue"s and gets them later. */
  subagentMode?: "wait" | "continue";
  vision?: boolean;
  /**
   * Thinking levels this engine offers: each level names the request fields that select it on this
   * engine (e.g. { "reasoning_effort": "low" } or { "chat_template_kwargs": { "enable_thinking": false } }).
   * The gateway adds the chosen level's fields to every chat request; without a choice, the default's.
   */
  thinking?: ThinkingConfig;
}

export interface ThinkingConfig {
  /** Level used when a chat has none (or one this engine lacks). Default: the first level. */
  default: string;
  /** Level name -> request fields, in the order they are offered. */
  levels: Record<string, Record<string, unknown>>;
}

export interface SwitchHook {
  /** "http" (default when url is set) or "command". Placeholders: {name} {switch} {label}. */
  type?: "http" | "command";
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  command?: string[];
  /** How long to wait for the new engine to answer. */
  waitSeconds?: number;
}

export interface McpServerConfig {
  id: string;
  /** stdio: a local MCP server process; http: an MCP server over Streamable HTTP;
   *  searxng: built-in web_search over a SearXNG instance; fetch: built-in fetch_url. */
  type: "stdio" | "http" | "searxng" | "fetch";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Prefix for tool names the model sees (avoids clashes between servers). */
  prefix?: string;
  /** Treat every tool of this server as read-only (no approval). Otherwise the tools' readOnlyHint decides. */
  readOnly?: boolean;
  /** Only for these engines (names); default all. */
  models?: string[];
  /** Extra guidance for the model (shown in its system prompt). */
  instructions?: string;
}

export interface RelayConfig {
  port: number;
  /** Public HTTPS URL of this relay (pairing links, the laptop's fallback). Optional. */
  publicUrl?: string;
  /** SQLite file. */
  dataFile: string;
  models: {
    engines: EngineConfig[];
    switchHook?: SwitchHook;
    sideModel?: { baseUrl: string; model: string; apiKey?: string };
    defaults: { compactionPct: number; maxParallelSubagents: number; subagentMode: "wait" | "continue" };
  };
  mcp: McpServerConfig[];
}

/** JSON with // and /* comments and trailing commas. */
export function parseJsonc(text: string): any {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1); i = j; continue;
    }
    if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i + 2) + 1; if (i <= 0) break; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function normalizeThinking(t: any, where: string): ThinkingConfig | undefined {
  if (t === undefined || t === null) return undefined;
  const levels = t.levels;
  if (!levels || typeof levels !== "object" || Array.isArray(levels) || !Object.keys(levels).length) throw new Error(`${where}: levels must be an object of level name -> request fields`);
  for (const [k, v] of Object.entries(levels)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where}.levels.${k}: must be an object of request fields`);
  }
  const names = Object.keys(levels);
  if (t.default !== undefined && !names.includes(String(t.default))) throw new Error(`${where}: default "${t.default}" is not one of ${names.join(", ")}`);
  return { default: t.default !== undefined ? String(t.default) : names[0], levels: levels as Record<string, Record<string, unknown>> };
}

export function normalizeRelayConfig(raw: any): RelayConfig {
  const r = raw ?? {};
  const engines: EngineConfig[] = (r.models?.engines ?? []).map((e: any, i: number) => {
    if (!e?.baseUrl) throw new Error(`models.engines[${i}]: baseUrl is required`);
    const name = String(e.name ?? `engine${i + 1}`);
    return { ...e, name, baseUrl: String(e.baseUrl).replace(/\/+$/, ""), thinking: normalizeThinking(e.thinking, `models.engines[${i}] (${name}).thinking`) };
  });
  const mcp: McpServerConfig[] = (r.mcp ?? []).map((m: any, i: number) => {
    if (!["stdio", "http", "searxng", "fetch"].includes(m?.type)) throw new Error(`mcp[${i}]: type must be stdio, http, searxng or fetch`);
    if (m.type === "stdio" && !m.command) throw new Error(`mcp[${i}] (${m.id}): command is required`);
    if ((m.type === "http" || m.type === "searxng") && !m.url) throw new Error(`mcp[${i}] (${m.id}): url is required`);
    return { ...m, id: String(m.id ?? `${m.type}${i + 1}`) };
  });
  return {
    port: Number(r.port ?? 8787),
    publicUrl: r.publicUrl ? String(r.publicUrl).replace(/\/+$/, "") : undefined,
    dataFile: String(r.dataFile ?? "relay.db"),
    models: {
      engines,
      switchHook: r.models?.switchHook,
      sideModel: r.models?.sideModel?.baseUrl ? { ...r.models.sideModel, baseUrl: String(r.models.sideModel.baseUrl).replace(/\/+$/, "") } : undefined,
      defaults: {
        compactionPct: Number(r.models?.defaults?.compactionPct ?? 80),
        maxParallelSubagents: Number(r.models?.defaults?.maxParallelSubagents ?? 2),
        subagentMode: r.models?.defaults?.subagentMode === "continue" ? "continue" : "wait",
      },
    },
    mcp,
  };
}

/** Where the relay's config file is (CLIMBER_RELAY_CONFIG, else relay.config.json in the working directory). */
export function relayConfigPath(path = process.env.CLIMBER_RELAY_CONFIG ?? "relay.config.json"): string {
  return resolve(path);
}

export function loadRelayConfig(path = relayConfigPath()): RelayConfig {
  const file = resolve(path);
  if (!existsSync(file)) {
    console.warn(`no relay config at ${file}: running without engines or tools (see relay.config.example.jsonc)`);
    return normalizeRelayConfig({});
  }
  return normalizeRelayConfig(parseJsonc(readFileSync(file, "utf8")));
}

/** Replace {key} placeholders in strings, arrays and objects. */
export function fill<T>(v: T, vars: Record<string, string>): T {
  if (typeof v === "string") return v.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)) as T;
  if (Array.isArray(v)) return v.map((x) => fill(x, vars)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars)])) as T;
  return v;
}
