import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { normalizeRelayConfig, parseJsonc, type RelayConfig } from "./config.js";

/**
 * The relay config as a file the user edits from Climber (/config-relay): read as text (comments
 * kept), checked before it is saved, written atomically with a backup of the previous version.
 */

/** Short content hash: detects that the file changed since the editor read it. */
export const textHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Backups kept next to the file (the newest ones; older ones are removed). */
const KEEP_BACKUPS = 10;
const BACKUP = /\.bak-\d{8}-\d{6}(-\d+)?$/;

export function readConfigText(file: string): { text: string; hash: string; exists: boolean } {
  const exists = existsSync(file);
  const text = exists ? readFileSync(file, "utf8") : "";
  return { text, hash: textHash(text), exists };
}

/** Parse and check a relay config; throws a message that says what is wrong. */
export function checkRelayConfigText(text: string): RelayConfig {
  let raw: any;
  try { raw = parseJsonc(text); } catch (e) { throw new Error(`not valid JSON: ${e instanceof Error ? e.message : e}`); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the config must be a JSON object ({ … })");
  const cfg = normalizeRelayConfig(raw);
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new Error(`port must be a number from 1 to 65535 (is ${JSON.stringify(raw.port)})`);
  const dup = (names: string[]) => names.find((n, i) => names.indexOf(n) !== i);
  const engine = dup(cfg.models.engines.map((e) => e.name));
  if (engine) throw new Error(`models.engines: the name "${engine}" is used twice`);
  const server = dup(cfg.mcp.map((m) => m.id));
  if (server) throw new Error(`mcp: the id "${server}" is used twice`);
  if (raw.models?.engines !== undefined && !Array.isArray(raw.models.engines)) throw new Error("models.engines must be a list ([ … ])");
  if (raw.mcp !== undefined && !Array.isArray(raw.mcp)) throw new Error("mcp must be a list ([ … ])");
  return cfg;
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Write the file: refused when it changed since `baseHash` was read; the old version is kept as
 * <file>.bak-<time> (the last ten). Returns the new hash and the backup's path.
 */
export function writeConfigText(file: string, text: string, baseHash?: string): { hash: string; backup: string | null } {
  const cur = readConfigText(file);
  if (baseHash && cur.hash !== baseHash) throw new Error("the file changed since you opened it: reload it and make your change again");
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
