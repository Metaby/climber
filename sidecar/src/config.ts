import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Laptop-side configuration: ~/.climber/config.json (JSON with comments), or
 * the file in CLIMBER_CONFIG. Two ways to reach models:
 *  - through a Climber relay ("relay"): the relay is the model gateway, MCP
 *    gateway, device bridge and store; LAN URL first, public URL as fallback;
 *  - directly ("models"): OpenAI-compatible endpoints, no device, no gateway tools.
 */
export interface ClimberConfig {
  relay?: { url?: string; publicUrl?: string };
  models?: string[];
  apiKey?: string;
  sideModel?: { url: string; model: string; apiKey?: string; timeoutSeconds?: number } | false;
  compactionThreshold?: number;
  maxParallelSubagents?: number;
  maxToolRounds?: number;
  /** "auto" (Git Bash on Windows if installed, else PowerShell; sh elsewhere), "bash", "powershell", "sh" or a path. */
  shell?: string;
  /**
   * Keep the sidecar running after the last VS Code window closes (default false): turns go on,
   * and the device can start chats in every workspace VS Code has opened before (plus "workspaces").
   */
  runWithoutVsCode?: boolean;
  /** The user's commands at fixed moments (hooks.ts); none by default. */
  hooks?: unknown;
  /** Extra workspace folders for the device when running without VS Code. */
  workspaces?: string[];
}

export const CONFIG_FILE = process.env.CLIMBER_CONFIG || join(homedir(), ".climber", "config.json");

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

export function loadConfig(file = CONFIG_FILE): ClimberConfig {
  let cfg: ClimberConfig = {};
  if (existsSync(file)) {
    try { cfg = parseJsonc(readFileSync(file, "utf8")) ?? {}; }
    catch (e) { console.error(`config ${file} is not valid JSON: ${(e as Error).message}`); }
  }
  // Environment overrides (tests, CI, one-off runs).
  const env = process.env;
  if (env.CLIMBER_MODEL_URLS) cfg.models = env.CLIMBER_MODEL_URLS.split(",").map((s) => s.trim()).filter(Boolean);
  if (env.CLIMBER_RELAY_URL !== undefined) cfg.relay = { ...cfg.relay, url: env.CLIMBER_RELAY_URL || undefined };
  if (env.CLIMBER_RELAY_PUBLIC_URL !== undefined) cfg.relay = { ...cfg.relay, publicUrl: env.CLIMBER_RELAY_PUBLIC_URL || undefined };
  if (env.CLIMBER_SIDE_MODEL_URL === "off") cfg.sideModel = false;
  else if (env.CLIMBER_SIDE_MODEL_URL) cfg.sideModel = { url: env.CLIMBER_SIDE_MODEL_URL, model: env.CLIMBER_SIDE_MODEL_ID ?? "" };
  if (cfg.relay && !cfg.relay.url && !cfg.relay.publicUrl) delete cfg.relay;
  return cfg;
}
