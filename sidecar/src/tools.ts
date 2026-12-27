import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolSpec } from "./llm.js";
import { lineDiff, diffStats, computeHunks, applyHunks, type DiffLine, type Hunk } from "./diff.js";
import { globToRegex, runShell, sandboxEnv, shellKind, outsidePaths, isInstallCommand, isGitHookRisk, killsByName } from "./shell.js";
import { gitApprovalContext } from "./gitinfo.js";
import { homedir } from "node:os";
import { CONFIG_FILE } from "./config.js";
import { maskSecrets } from "./configEdit.js";
import type { Skill } from "./skills.js";
import type { TranscriptItem } from "./sessions.js";

export class FileConflictError extends Error {}
export class SandboxError extends Error {}

function hash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * The workspace boundary (spec: sandbox). Paths may be relative or absolute
 * but must resolve inside the workspace root; symlinks pointing outside are
 * not followed. Tracks what the agent read for the Claude-style write guard.
 */
export class Workspace {
  readonly root: string;
  private readonly realRoot: string;
  /**
   * Content hash of each file as the agent last read or wrote it (the write guard). The agent
   * passes the session's own object, so it is saved with the session and survives a restart
   * (otherwise a write right after a restart is refused although the agent knows the file).
   */
  readHashes: Record<string, string> = {};
  /** Host access (per-session opt-in): paths outside the root are allowed, links followed. */
  hostAccess = false;
  /** Snapshot store for approved writes (set by the agent; Undo). */
  snapshots?: { save: (full: string, before: string | null, after: string) => string };

  constructor(root: string) {
    this.root = resolve(root);
    this.realRoot = existsSync(this.root) ? realpathSync.native(this.root) : this.root;
  }

  private inside(base: string, full: string): boolean {
    const rel = relative(base.toLowerCase(), full.toLowerCase());
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  }

  resolve(p: string): string {
    const cleaned = (p ?? "").trim().replace(/^\/([a-zA-Z])\//, (_m, d: string) => `${d.toUpperCase()}:/`);
    const full = resolve(this.root, cleaned || ".");
    if (this.hostAccess) return full;
    if (!this.inside(this.root, full)) throw new SandboxError(`path is outside the workspace: ${p}`);
    // Symlink check: the deepest existing ancestor must really live inside the root.
    let probe = full;
    while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
    if (existsSync(probe) && !this.inside(this.realRoot, realpathSync.native(probe))) {
      throw new SandboxError(`path leaves the workspace through a link: ${p}`);
    }
    return full;
  }

  rel(full: string): string {
    if (!this.inside(this.root, full)) return full.split(sep).join("/"); // host access: show the absolute path
    return relative(this.root, full).split(sep).join("/") || ".";
  }

  read(p: string): string {
    const full = this.resolve(p);
    const content = readFileSync(full, "utf8");
    this.readHashes[full.toLowerCase()] = hash(content);
    return content;
  }

  /** Guard for writes to existing files: must have been read, and not changed since. */
  checkFresh(full: string): string | null {
    if (!existsSync(full)) return null;
    const current = readFileSync(full, "utf8");
    const seen = this.readHashes[full.toLowerCase()];
    if (!seen) throw new FileConflictError(`read ${this.rel(full)} before changing it`);
    if (seen !== hash(current)) throw new FileConflictError(`${this.rel(full)} changed on disk since you last read it; read it again`);
    return current;
  }

  write(full: string, content: string): void {
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    this.readHashes[full.toLowerCase()] = hash(content);
  }

  /** The agent counts as knowing this content (a formatter hook changed the file after its edit). */
  noteContent(full: string, content: string): void { this.readHashes[full.toLowerCase()] = hash(content); }

  /** Kept for the old API/tests: apply a single replacement with the write guard. */
  applyEdit(p: string, oldText: string, newText: string): string {
    const full = this.resolve(p);
    const current = this.checkFresh(full) ?? "";
    if (!current.includes(oldText)) throw new Error(`oldText not found in ${p}`);
    const updated = current.replace(oldText, newText);
    this.write(full, updated);
    return updated;
  }
}

/** Back-compat name used by earlier tests. */
export { Workspace as FileTools };

// ---------------------------------------------------------------- tool model

export interface ApprovalInfo {
  kind: "edit" | "shell" | "mcp" | "screenshot" | "status" | "read";
  title: string;
  /** Short line for summaries (device, notifications). */
  summary: string;
  path?: string;
  command?: string;
  diff?: DiffLine[];
  /** Full proposed content, so VS Code can open a side-by-side diff. */
  newContent?: string;
  oldContent?: string;
  /** Edits: the hunks the user can accept or reject one by one. */
  hunks?: Hunk[];
  /** Free-form detail (MCP arguments, window title). */
  detail?: string;
  /** Reasons this must be approved by a human even in auto mode. */
  forceManual?: string[];
  /** Reasons a human decides even in "allow all" mode (Climber's own settings, a failed or invalid beforeCommand hook). */
  always?: string[];
}

export interface ToolOutput {
  /** What goes back to the model. */
  result: string;
  /** One-line summary for the UI. */
  summary: string;
  /** Optional longer text for the expandable UI view. */
  detail?: string;
  isError?: boolean;
  /** Image (data URL) to show the model after the tool result (screenshots). */
  attach?: string;
  /** Image (data URL) to keep in the transcript (stored screenshots). */
  image?: string;
  /** End the turn after this tool (ask_user: the answer comes as the next message). */
  stop?: boolean;
  /** Snapshot of the file before a write (Undo). */
  snapshot?: string;
  /** The work goes on after the tool returned (a background subagent): whoever does it finishes the row. */
  background?: boolean;
}

export interface ExecOptions {
  /** Per-hunk decisions for edits (true = apply). Undefined = apply all. */
  hunks?: boolean[];
}

export interface PreparedCall {
  approval?: ApprovalInfo;
  execute: (signal: AbortSignal, onOutput?: (s: string) => void, opts?: ExecOptions) => Promise<ToolOutput>;
  /** Extra user message for the model after the tool result (e.g. a screenshot). */
}

export type ToolRow = Extract<TranscriptItem, { kind: "tool" }>;

/** Session-specific tools contributed by the agent (MCP, subagents, timers, status, screenshots). */
export interface ExtraTool {
  spec: ToolSpec;
  /** `row`: the call's row in the chat. */
  prepare: (args: Record<string, any>, row?: ToolRow) => PreparedCall | Promise<PreparedCall>;
}

export interface ToolHost {
  ws: Workspace;
  skills: Skill[];
  remember: (note: string) => Promise<void>;
  extra?: ExtraTool[];
}

/**
 * Climber's own settings (config with the hooks, keys, sessions) are always a human decision,
 * also with host access in auto mode: the agent must not change the rules it works under.
 */
function ownSettings(full: string): string[] {
  const inside = (dir: string) => { const rel = relative(dir.toLowerCase(), full.toLowerCase()); return !rel.startsWith("..") && !isAbsolute(rel); };
  return inside(join(homedir(), ".climber")) || full.toLowerCase() === resolve(CONFIG_FILE).toLowerCase() ? ["changes Climber's own settings or data"] : [];
}

/** The laptop's Climber config: read masked, changed only with edit_config (checked, backed up, always approved). */
const isConfigFile = (full: string) => full.toLowerCase() === resolve(CONFIG_FILE).toLowerCase();
const CONFIG_HINT = "This is Climber's own config: change it with edit_config (which: \"local\"), not with write_file or edit_file.";

/** The file uses Windows line endings throughout (no lone "\n"). */
const isCrlf = (s: string) => s.includes("\r\n") && !/(^|[^\r])\n/.test(s);
const toCrlf = (s: string) => s.replace(/\r?\n/g, "\r\n");

/** Write `proposed` (or only the accepted hunks of it) and describe what happened. */
function writeWithHunks(ws: Workspace, full: string, old: string | null, proposed: string, hunks: Hunk[], mask: boolean[] | undefined, verb: string): ToolOutput {
  const rel = ws.rel(full);
  const snap = (after: string) => { try { return ws.snapshots?.save(full, old, after); } catch { return undefined; } };
  if (!mask || mask.every(Boolean) || old === null) {
    ws.write(full, proposed);
    const st = diffStats(lineDiff(old ?? "", proposed));
    return { result: `${verb} ${rel}`, summary: `${verb} ${rel} (+${st.added} −${st.removed})`, snapshot: snap(proposed) };
  }
  const kept = mask.map((m, i) => (m ? i + 1 : 0)).filter(Boolean);
  const dropped = mask.map((m, i) => (m ? 0 : i + 1)).filter(Boolean);
  const content = applyHunks(old, hunks, mask);
  ws.write(full, content);
  const desc = (ids: number[]) => ids.map((n) => `#${n} (line ${hunks[n - 1].oldStart + 1})`).join(", ");
  return {
    result: `${verb} ${rel} partially: the user applied hunk(s) ${desc(kept)} and rejected ${desc(dropped)}. The rejected changes are NOT in the file; read it again before further edits.`,
    summary: `${verb} ${rel}: ${kept.length} of ${hunks.length} hunks applied`,
    snapshot: snap(content),
  };
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "out", "build", ".next", ".venv", "venv", "__pycache__", "target", ".godot"]);
const MAX_RESULT = 30_000;

function clip(s: string, max = MAX_RESULT): string {
  return s.length > max ? s.slice(0, max) + `\n… [truncated, ${s.length - max} more characters]` : s;
}

function* walk(dir: string, depth = 0): Generator<string> {
  if (depth > 25) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) yield* walk(full, depth + 1); }
    else if (e.isFile()) yield full;
  }
}

function isProbablyBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function str(v: unknown, name: string): string {
  if (typeof v !== "string") throw new Error(`missing or invalid argument "${name}"`);
  return v;
}

export function toolSpecs(host: ToolHost): ToolSpec[] {
  const shell = shellKind();
  const specs: ToolSpec[] = [
    { type: "function", function: {
      name: "list_dir",
      description: "List files and folders in a workspace directory (folders end with /).",
      parameters: { type: "object", properties: { path: { type: "string", description: "Directory, relative to the workspace root. Default: root." } } },
    } },
    { type: "function", function: {
      name: "read_file",
      description: "Read a text file. Returns numbered lines. Read a file before editing or overwriting it.",
      parameters: { type: "object", properties: {
        path: { type: "string" },
        offset: { type: "integer", description: "First line to read (1-based). Optional." },
        limit: { type: "integer", description: "Number of lines. Default 2000." },
      }, required: ["path"] },
    } },
    { type: "function", function: {
      name: "find_files",
      description: "Find files by glob pattern, e.g. \"**/*.ts\" or \"src/**/test_*.py\". Skips .git, node_modules, dist and build folders.",
      parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string", description: "Folder to search in. Default: root." } }, required: ["pattern"] },
    } },
    { type: "function", function: {
      name: "search",
      description: "Search file contents with a regular expression. Returns path:line: text matches.",
      parameters: { type: "object", properties: {
        pattern: { type: "string", description: "JavaScript regular expression" },
        path: { type: "string", description: "Folder or file to search. Default: root." },
        glob: { type: "string", description: "Only files matching this glob, e.g. \"*.ts\"" },
        ignore_case: { type: "boolean" },
      }, required: ["pattern"] },
    } },
    { type: "function", function: {
      name: "write_file",
      description: "Create a file or replace its whole content. For changes to an existing file prefer edit_file. The user reviews the change.",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    } },
    { type: "function", function: {
      name: "edit_file",
      description: "Replace exact text in a file. old_string must match the file exactly (including indentation) and be unique unless replace_all is true. The user reviews the change.",
      parameters: { type: "object", properties: {
        path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" },
        replace_all: { type: "boolean" },
      }, required: ["path", "old_string", "new_string"] },
    } },
    { type: "function", function: {
      name: "run_shell",
      description: `Run a command in ${shell === "bash" ? "bash (Git Bash on Windows)" : shell === "powershell" ? "Windows PowerShell" : "sh"} with the workspace root as working directory. Use it to build, test, run programs and use git. The user approves each command. Returns combined stdout/stderr and the exit code.`,
      parameters: { type: "object", properties: {
        command: { type: "string" },
        timeout_sec: { type: "integer", description: "Default 120, max 600." },
      }, required: ["command"] },
    } },
    { type: "function", function: {
      name: "remember",
      description: "Save a short note to the user's long-term memory (shared across projects). Use only for durable facts or preferences the user wants kept.",
      parameters: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
    } },
  ];
  for (const x of host.extra ?? []) specs.push(x.spec);
  if (host.skills.length) {
    specs.push({ type: "function", function: {
      name: "load_skill",
      description: "Load the full instructions of a workspace skill listed in the system prompt.",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    } });
  }
  return specs;
}

/** Turn a model tool call into an (optionally approval-gated) executable call. */
export function prepareCall(name: string, args: Record<string, any>, host: ToolHost, row?: ToolRow): PreparedCall | Promise<PreparedCall> {
  const ws = host.ws;
  switch (name) {
    case "list_dir": {
      const full = ws.resolve(typeof args.path === "string" ? args.path : ".");
      return { execute: async () => {
        const entries = readdirSync(full, { withFileTypes: true })
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort((x, y) => Number(y.endsWith("/")) - Number(x.endsWith("/")) || x.localeCompare(y));
        const shown = entries.slice(0, 500);
        const more = entries.length > shown.length ? `\n… ${entries.length - shown.length} more` : "";
        return { result: (shown.join("\n") || "(empty)") + more, summary: `listed ${ws.rel(full)} (${entries.length})` };
      } };
    }
    case "read_file": {
      const p = str(args.path, "path");
      return { execute: async () => {
        const full = ws.resolve(p);
        if (statSync(full).isDirectory()) throw new Error(`${p} is a directory; use list_dir`);
        const raw = readFileSync(full);
        if (isProbablyBinary(raw)) return { result: `${p} is a binary file (${raw.length} bytes)`, summary: `read ${ws.rel(full)} (binary)` };
        const own = isConfigFile(full);
        const content = own ? maskSecrets(ws.read(p)) : ws.read(p);
        const lines = content.split(/\r?\n/);
        const offset = Math.max(1, Number(args.offset) || 1);
        const limit = Math.max(1, Math.min(Number(args.limit) || 2000, 5000));
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const width = String(offset + slice.length).length;
        let text = slice.map((l, i) => `${String(offset + i).padStart(width)}\t${l}`).join("\n");
        if (offset - 1 + limit < lines.length) text += `\n… (${lines.length} lines total; continue with offset ${offset + limit})`;
        if (own) text += `\n\n(Secret values show as •••. ${CONFIG_HINT})`;
        return { result: clip(text), summary: `read ${ws.rel(full)} (${lines.length} lines)` };
      } };
    }
    case "find_files": {
      const pattern = str(args.pattern, "pattern");
      return { execute: async () => {
        const base = ws.resolve(typeof args.path === "string" ? args.path : ".");
        const re = globToRegex(pattern.replace(/\\/g, "/"));
        const byName = !pattern.includes("/");
        const hits: string[] = [];
        for (const f of walk(base)) {
          const rel = relative(base, f).split(sep).join("/");
          if (re.test(byName ? rel.split("/").pop()! : rel)) hits.push(ws.rel(f));
          if (hits.length >= 300) break;
        }
        return { result: hits.join("\n") || "no files found", summary: `found ${hits.length} file(s) for ${pattern}` };
      } };
    }
    case "search": {
      const pattern = str(args.pattern, "pattern");
      return { execute: async () => {
        let re: RegExp;
        try { re = new RegExp(pattern, args.ignore_case ? "i" : ""); } catch (e) { throw new Error(`invalid regex: ${(e as Error).message}`); }
        const base = ws.resolve(typeof args.path === "string" ? args.path : ".");
        const globRe = typeof args.glob === "string" ? globToRegex(args.glob.replace(/\\/g, "/")) : null;
        const files = statSync(base).isFile() ? [base] : walk(base);
        const hits: string[] = [];
        let fileCount = 0;
        for (const f of files) {
          if (globRe && !globRe.test(args.glob.includes("/") ? relative(base, f).split(sep).join("/") : f.split(sep).pop()!)) continue;
          let buf: Buffer;
          try { if (statSync(f).size > 1_500_000) continue; buf = readFileSync(f); } catch { continue; }
          if (isProbablyBinary(buf)) continue;
          let matched = false;
          buf.toString("utf8").split(/\r?\n/).forEach((line, i) => {
            if (hits.length < 250 && re.test(line)) { hits.push(`${ws.rel(f)}:${i + 1}: ${line.trim().slice(0, 300)}`); matched = true; }
          });
          if (matched) fileCount++;
          if (hits.length >= 250) break;
        }
        return { result: hits.join("\n") || "no matches", summary: `${hits.length} match(es) in ${fileCount} file(s) for /${pattern}/` };
      } };
    }
    case "write_file": {
      const p = str(args.path, "path");
      const full = ws.resolve(p);
      if (isConfigFile(full)) throw new Error(CONFIG_HINT);
      const old = ws.checkFresh(full);
      // The model writes "\n"; an existing Windows file keeps its line endings.
      const content = old !== null && isCrlf(old) ? toCrlf(str(args.content, "content")) : str(args.content, "content");
      const diff = lineDiff(old ?? "", content);
      const st = diffStats(diff);
      const verb = old === null ? "Create" : "Overwrite";
      const hunks = old === null ? [] : computeHunks(old, content);
      return {
        approval: {
          kind: "edit", title: `${verb} ${ws.rel(full)}`, summary: `${verb.toLowerCase()} ${ws.rel(full)} (+${st.added} −${st.removed})`,
          path: ws.rel(full), diff, newContent: content, oldContent: old ?? "", hunks, forceManual: ownSettings(full), always: ownSettings(full),
        },
        execute: async (_signal, _out, opts) => {
          ws.checkFresh(full);
          return writeWithHunks(ws, full, old, content, hunks, opts?.hunks, old === null ? "created" : "wrote");
        },
      };
    }
    case "edit_file": {
      const p = str(args.path, "path");
      let oldStr = str(args.old_string, "old_string");
      let newStr = str(args.new_string, "new_string");
      const full = ws.resolve(p);
      if (isConfigFile(full)) throw new Error(CONFIG_HINT);
      if (!existsSync(full)) throw new Error(`${p} does not exist; use write_file to create it`);
      const current = ws.checkFresh(full)!;
      if (oldStr === newStr) throw new Error("old_string and new_string are identical");
      // read_file shows lines without "\r", so the model's text never has it: match and write the
      // file's own line endings (in a file with mixed endings: those of the matched place).
      if (isCrlf(current) || (!current.includes(oldStr) && current.includes(toCrlf(oldStr)))) { oldStr = toCrlf(oldStr); newStr = toCrlf(newStr); }
      const count = oldStr ? current.split(oldStr).length - 1 : 0;
      if (count === 0) throw new Error(`old_string not found in ${p}; read the file and copy the text exactly`);
      if (count > 1 && !args.replace_all) throw new Error(`old_string occurs ${count} times in ${p}; add surrounding lines to make it unique or set replace_all`);
      const updated = args.replace_all ? current.split(oldStr).join(newStr) : current.replace(oldStr, () => newStr);
      const diff = lineDiff(current, updated);
      const st = diffStats(diff);
      const hunks = computeHunks(current, updated);
      return {
        approval: {
          kind: "edit", title: `Edit ${ws.rel(full)}`, summary: `edit ${ws.rel(full)} (+${st.added} −${st.removed})`,
          path: ws.rel(full), diff, newContent: updated, oldContent: current, hunks, forceManual: ownSettings(full), always: ownSettings(full),
        },
        execute: async (_signal, _out, opts) => {
          ws.checkFresh(full);
          return writeWithHunks(ws, full, current, updated, hunks, opts?.hunks, "edited");
        },
      };
    }
    case "run_shell": {
      const command = str(args.command, "command");
      const timeoutMs = Math.min(Math.max(Number(args.timeout_sec) || 120, 1), 600) * 1000;
      // Sandbox (default): outside paths and installs always ask. Host access lifts both
      // (spec: host access = no workspace boundary, unrestricted network); git still asks.
      const paths = outsidePaths(command, ws.root);
      const outside = ws.hostAccess ? paths.filter((p) => /[\\/]\.climber(?=[\\/]|$)/i.test(p)) : paths;
      const forceManual: string[] = [];
      if (outside.length) forceManual.push(`touches paths outside the workspace: ${outside.join(", ")}`);
      if (!ws.hostAccess && isInstallCommand(command)) forceManual.push("installs packages (network)");
      if (isGitHookRisk(command)) forceManual.push("changes git history or a remote, or runs git hooks");
      const killed = killsByName(command);
      if (killed) forceManual.push(`ends every process named "${killed}", including ones you started yourself (other windows of that program close too)`);
      const gitCtx = gitApprovalContext(command, ws.root);
      return {
        approval: { kind: "shell", title: "Run command", summary: command.length > 120 ? command.slice(0, 117) + "…" : command, command, forceManual, ...(gitCtx ? { detail: gitCtx.detail } : {}),
          ...(/\.climber\b/i.test(command) ? { always: ["may change Climber's own settings or data (~/.climber)"] } : {}) },
        execute: async (signal, onOutput) => {
          // The approval covered these staged files / this push target: refuse if they changed meanwhile.
          if (gitCtx && gitApprovalContext(command, ws.root)?.state !== gitCtx.state) {
            throw new Error("the staged files or the push target changed after the approval was shown; run the command again to get a fresh approval");
          }
          const env = ws.hostAccess ? { ...process.env } : sandboxEnv(ws.root);
          const r = await runShell(command, ws.root, env, { timeoutMs, signal, onOutput });
          const status = r.aborted ? "cancelled" : r.timedOut ? `timed out after ${timeoutMs / 1000}s` : `exit code ${r.code}`;
          const out = r.output.trimEnd();
          const lines = out ? out.split(/\r?\n/).length : 0;
          return {
            result: clip(`${out || "(no output)"}\n[${status}]`),
            summary: `${status} · ${lines} line(s) of output`,
            detail: out,
            isError: r.code !== 0,
          };
        },
      };
    }
    case "remember": {
      const note = str(args.note, "note");
      return { execute: async () => { await host.remember(note); return { result: "saved to memory", summary: `remembered: ${note.slice(0, 80)}` }; } };
    }
    case "load_skill": {
      const want = str(args.name, "name");
      return { execute: async () => {
        const skill = host.skills.find((s) => s.name.toLowerCase() === want.toLowerCase());
        if (!skill) throw new Error(`no skill named ${want}; available: ${host.skills.map((s) => s.name).join(", ")}`);
        return { result: skill.body, summary: `loaded skill ${skill.name}` };
      } };
    }
    default: {
      const x = host.extra?.find((t) => t.spec.function.name === name);
      if (x) return x.prepare(args, row);
      throw new Error(`unknown tool ${name}`);
    }
  }
}
