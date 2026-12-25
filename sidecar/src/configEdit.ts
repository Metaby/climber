import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { normalizeHooks } from "./hooks.js";
import { parseJsonc } from "./config.js";
import type { RelayClient } from "./relayClient.js";

/**
 * Climber's two config files, edited from Climber itself: /config-local (the laptop's
 * ~/.climber/config.json) and /config-relay (relay.config.json on the workstation, through the
 * relay). Both come as text (comments kept), are checked before they are saved, and keep a backup.
 * The agent reads them with secret values masked and proposes edits; the user approves each one.
 */

export type ConfigWhich = "local" | "relay";
export interface ConfigText { which: ConfigWhich; path: string; text: string; hash: string; exists: boolean }
export interface ConfigSaved { ok: true; which: ConfigWhich; hash: string; backup: string | null; applied: "now" | "when-idle" | "restart"; restartNeeded?: string[]; warnings?: string[]; note: string }

export const configLabel = (which: ConfigWhich): string => (which === "relay" ? "relay config (workstation)" : "local config (laptop)");

export function configWhich(v: unknown): ConfigWhich {
  if (v === "local" || v === "relay") return v;
  throw new Error('which must be "local" (the laptop\'s config) or "relay" (the workstation relay\'s config)');
}

export const textHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

// ------------------------------------------------------------------ secrets

/** What a masked secret looks like to the agent. */
export const MASK = "•••";
/** Field names whose string values are secrets (API keys, tokens, passwords, auth headers). */
const SECRET_FIELD = /(api[-_]?key|key$|token|secret|passw|authorization|cookie|credential)/i;

/** The config text with secret values replaced by ••• (comments and layout kept). */
export function maskSecrets(text: string): string {
  return text
    .replace(/"((?:[^"\\\n]|\\.)*)"(\s*:\s*)"((?:[^"\\\n]|\\.)*)"/g, (m, name: string, colon: string, value: string) =>
      SECRET_FIELD.test(name) && value ? `"${name}"${colon}"${MASK}"` : m)
    // Passwords in URLs (https://user:pass@host) and keys in query strings (?key=…, &token=…).
    .replace(/(\b[a-z][\w+.-]*:\/\/[^\s"/:@]+:)[^\s"@/]+@/gi, `$1${MASK}@`)
    .replace(/([?&](?:api[-_]?key|key|token|access_token|secret|password)=)[^&"\s]+/gi, `$1${MASK}`);
}

/**
 * Apply the agent's edits (old_text → new_text, each found exactly once) to the real text. The
 * agent only saw the masked text: masked values cannot be part of an edit, so they stay untouched.
 */
export function editConfigText(real: string, edits: unknown): string {
  if (!Array.isArray(edits) || !edits.length) throw new Error("edits must be a list of { old_text, new_text }");
  const crlf = real.includes("\r\n");
  let out = real;
  edits.forEach((e: any, i) => {
    let o = String(e?.old_text ?? ""), n = String(e?.new_text ?? "");
    if (!o) throw new Error(`edit ${i + 1}: old_text is empty`);
    if (o.includes(MASK) || n.includes(MASK)) throw new Error(`edit ${i + 1}: masked values (${MASK}) cannot be part of an edit. Leave secret fields as they are, or ask the user to change them in /config-local or /config-relay`);
    if (crlf) { o = o.replace(/\r?\n/g, "\r\n"); n = n.replace(/\r?\n/g, "\r\n"); }
    const at = out.indexOf(o);
    if (at < 0) throw new Error(`edit ${i + 1}: old_text was not found (read the config again with read_config)`);
    if (out.indexOf(o, at + 1) >= 0) throw new Error(`edit ${i + 1}: old_text occurs more than once: include more of the surrounding text`);
    out = out.slice(0, at) + n + out.slice(at + o.length);
  });
  return out;
}

// ------------------------------------------------------------------ the local config

const LOCAL_KEYS: Record<string, string> = {
  relay: "object", models: "string list", apiKey: "string", sideModel: "object or false", compactionThreshold: "number",
  maxParallelSubagents: "number", maxToolRounds: "number", shell: "string", runWithoutVsCode: "boolean", hooks: "object", workspaces: "string list",
};

/** Parse and check the laptop's config; throws what is wrong, returns warnings (unknown settings). */
export function checkLocalConfigText(text: string): { warnings: string[] } {
  let raw: any;
  try { raw = parseJsonc(text); } catch (e) { throw new Error(`not valid JSON: ${e instanceof Error ? e.message : e}`); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the config must be a JSON object ({ … })");
  const bad = (key: string) => { throw new Error(`${key} must be a ${LOCAL_KEYS[key]}`); };
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (raw.relay !== undefined) {
    if (!raw.relay || typeof raw.relay !== "object" || Array.isArray(raw.relay)) bad("relay");
    for (const k of ["url", "publicUrl"]) {
      const u = raw.relay[k];
      if (u !== undefined && u !== null && (typeof u !== "string" || (u && !/^https?:\/\//i.test(u)))) throw new Error(`relay.${k} must be an http:// or https:// address`);
    }
  }
  if (raw.models !== undefined && !strings(raw.models)) bad("models");
  if (raw.workspaces !== undefined && !strings(raw.workspaces)) bad("workspaces");
  if (raw.apiKey !== undefined && typeof raw.apiKey !== "string") bad("apiKey");
  if (raw.shell !== undefined && typeof raw.shell !== "string") bad("shell");
  if (raw.runWithoutVsCode !== undefined && typeof raw.runWithoutVsCode !== "boolean") bad("runWithoutVsCode");
  for (const k of ["compactionThreshold", "maxParallelSubagents", "maxToolRounds"]) if (raw[k] !== undefined && typeof raw[k] !== "number") bad(k);
  if (raw.sideModel !== undefined && raw.sideModel !== false) {
    const m = raw.sideModel;
    if (!m || typeof m !== "object" || Array.isArray(m)) bad("sideModel");
    if (typeof m.url !== "string" || typeof m.model !== "string") throw new Error("sideModel needs url and model (or false to turn it off)");
  }
  const { problems } = normalizeHooks(raw.hooks);
  if (problems.length) throw new Error(problems.join("; "));
  const warnings = Object.keys(raw).filter((k) => !(k in LOCAL_KEYS)).map((k) => `unknown setting "${k}" (ignored)`);
  return { warnings };
}

const KEEP_BACKUPS = 10;
const BACKUP = /\.bak-\d{8}-\d{6}(-\d+)?$/;
function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function readLocalConfig(file: string): ConfigText {
  const exists = existsSync(file);
  const text = exists ? readFileSync(file, "utf8") : "";
  return { which: "local", path: file, text, hash: textHash(text), exists };
}

/** Write atomically; refused when the file changed since `baseHash`; the old version becomes <file>.bak-<time>. */
export function writeLocalConfig(file: string, text: string, baseHash?: string): { hash: string; backup: string | null } {
  const cur = readLocalConfig(file);
  if (baseHash && cur.hash !== baseHash) throw new Error("the file changed since you opened it: reload it and make your change again");
  mkdirSync(dirname(file), { recursive: true });
  let backup: string | null = null;
  if (cur.exists) {
    backup = `${file}.bak-${stamp()}`;
    for (let n = 2; existsSync(backup); n++) backup = `${file}.bak-${stamp()}-${n}`;
    writeFileSync(backup, cur.text);
  }
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
  const dir = dirname(file), name = basename(file);
  const olds = readdirSync(dir).filter((f) => f.startsWith(`${name}.bak-`) && BACKUP.test(f)).sort();
  for (const f of olds.slice(0, Math.max(0, olds.length - KEEP_BACKUPS))) { try { unlinkSync(join(dir, f)); } catch { /* in use */ } }
  return { hash: textHash(text), backup };
}

// ------------------------------------------------------------------ both, for RPCs and the agent

export class ConfigAccess {
  constructor(private readonly d: {
    /** The laptop's config file (CLIMBER_CONFIG or ~/.climber/config.json). */
    file: string;
    relay: RelayClient | null;
    /** A valid local config was saved: the sidecar restarts with it once no chat works. */
    onLocalSaved?: () => void;
    audit?: (kind: string, detail: string) => void;
  }) {}

  private relay() { if (!this.d.relay) throw new Error("no workstation relay is configured on this laptop"); return this.d.relay; }

  async get(which: ConfigWhich): Promise<ConfigText> {
    if (which === "local") return readLocalConfig(this.d.file);
    const r = await this.relay().call<ConfigText>("config/get", {}).catch((e: Error) => { throw relayError(e); });
    return { ...r, which: "relay" };
  }

  /** Throws when the text is not a valid config; returns warnings. */
  async check(which: ConfigWhich, text: string): Promise<{ warnings: string[] }> {
    if (which === "local") return checkLocalConfigText(text);
    await this.relay().call("config/check", { text }).catch((e: Error) => { throw relayError(e); });
    return { warnings: [] };
  }

  async set(which: ConfigWhich, text: string, baseHash: string | undefined, by: string): Promise<ConfigSaved> {
    if (which === "relay") return { ...(await this.relay().call<ConfigSaved>("config/set", { text, baseHash, by }).catch((e: Error) => { throw relayError(e); })), which };
    const { warnings } = checkLocalConfigText(text);
    const w = writeLocalConfig(this.d.file, text, baseHash);
    this.d.audit?.("local-config-edit", `by ${by}${w.backup ? ` (backup ${basename(w.backup)})` : ""}`);
    this.d.onLocalSaved?.();
    const note = [
      "Saved. The laptop's sidecar restarts with it once no chat is working.",
      warnings.length ? `Note: ${warnings.join("; ")}.` : "",
      w.backup ? `The previous version is kept as ${basename(w.backup)}.` : "",
    ].filter(Boolean).join(" ");
    return { ok: true, which, hash: w.hash, backup: w.backup ? basename(w.backup) : null, applied: "restart", warnings, note };
  }
}

/** An older relay does not know these calls yet. */
function relayError(e: Error): Error {
  return /unknown relay api config\//.test(e.message) ? new Error("the relay on the workstation is older and cannot edit its config yet: update it") : e;
}
