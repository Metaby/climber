import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, relative, resolve } from "node:path";
import { globToRegex, killTree } from "./shell.js";

/**
 * Hooks: the user's own commands at fixed moments. They come only from the personal config
 * (~/.climber/config.json), never from the workspace: a downloaded project, or the agent itself,
 * must not be able to add a command that runs without approval. A hook can make things stricter
 * (block a command, send the agent back to work) but never approves anything. Nothing is
 * configured by default.
 */
export type HookEvent = "beforeCommand" | "afterEdit" | "turnEnd" | "needsYou";
export const HOOK_EVENTS: HookEvent[] = ["beforeCommand", "afterEdit", "turnEnd", "needsYou"];

export interface Hook {
  /** Program and arguments (no shell); placeholders {file} {path} {workspace} {title} {summary} {command} {session}. */
  command?: string[];
  /** turnEnd / needsYou: an HTTP request instead of a command. */
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Only in this folder (and below). */
  workspace?: string;
  /** beforeCommand: regular expression on the shell command (default: every command). */
  match?: RegExp;
  /** beforeCommand: refuse matching commands with this message. */
  block?: string;
  /** afterEdit: glob on the file name, or on the workspace path when it contains "/". */
  files?: string;
  /** turnEnd: on failure the agent goes on with the output, at most this many times. */
  retry: number;
  /** turnEnd: also after turns that changed no file. */
  always: boolean;
  timeoutMs: number;
  /** beforeCommand: a broken entry asks the user for every command instead of being ignored. */
  broken?: string;
}

export type HookSet = Record<HookEvent, Hook[]>;
export interface HookResult { ok: boolean; /** Did not run to its end: not started, timed out, unreachable. */ failed?: boolean; output: string; summary: string }

export function normalizeHooks(raw: unknown): { hooks: HookSet; problems: string[] } {
  const hooks: HookSet = { beforeCommand: [], afterEdit: [], turnEnd: [], needsYou: [] };
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { hooks, problems };
  if (typeof raw !== "object" || Array.isArray(raw)) return { hooks, problems: ["hooks: must be an object"] };
  for (const [event, list] of Object.entries(raw)) {
    if (!HOOK_EVENTS.includes(event as HookEvent)) { problems.push(`hooks.${event}: unknown, use ${HOOK_EVENTS.join(", ")}`); continue; }
    const ev = event as HookEvent;
    (Array.isArray(list) ? list : [list]).forEach((h: any, i) => {
      const bad = (why: string) => {
        problems.push(`hooks.${ev}[${i}]: ${why}`);
        if (ev === "beforeCommand") hooks.beforeCommand.push({ retry: 0, always: false, timeoutMs: 0, broken: why, ...(typeof h?.workspace === "string" ? { workspace: h.workspace } : {}) });
      };
      if (!h || typeof h !== "object") return bad("must be an object");
      const hasCommand = Array.isArray(h.command) && h.command.length > 0 && h.command.every((x: unknown) => typeof x === "string") && h.command[0].trim();
      if (h.command !== undefined && !hasCommand) return bad('command must be a list, e.g. ["npm", "test"]');
      if (h.workspace !== undefined && typeof h.workspace !== "string") return bad("workspace must be a folder path");
      const urlOk = ev === "turnEnd" || ev === "needsYou";
      if (h.url !== undefined && (!urlOk || !/^https?:\/\//i.test(String(h.url)))) return bad(urlOk ? "url must start with http:// or https://" : "url works only for turnEnd and needsYou");
      if (!hasCommand && !h.url && !(ev === "beforeCommand" && typeof h.block === "string")) return bad(ev === "beforeCommand" ? "needs block or command" : urlOk ? "needs command or url" : "needs command");
      let match: RegExp | undefined;
      if (ev === "beforeCommand" && h.match !== undefined) {
        try { match = new RegExp(String(h.match), "i"); } catch (e) { return bad(`match is not a valid regular expression (${(e as Error).message})`); }
      }
      hooks[ev].push({
        ...(hasCommand ? { command: h.command } : { url: h.url, method: h.method, headers: h.headers, body: h.body }),
        workspace: h.workspace, match, block: typeof h.block === "string" ? h.block : undefined,
        files: typeof h.files === "string" ? h.files.replace(/\\/g, "/") : undefined,
        retry: ev === "turnEnd" ? Math.max(0, Math.min(10, Math.floor(Number(h.retry) || 0))) : 0,
        always: h.always === true,
        timeoutMs: Math.max(1, Math.min(1800, Number(h.timeoutSeconds) || (h.url ? 10 : ev === "turnEnd" ? 600 : 60))) * 1000,
      });
    });
  }
  return { hooks, problems };
}

/** The hooks of an event that apply in this workspace. */
export function hooksFor(set: HookSet | undefined, event: HookEvent, workspaceRoot: string): Hook[] {
  return (set?.[event] ?? []).filter((h) => {
    if (!h.workspace) return true;
    const rel = relative(resolve(h.workspace).toLowerCase(), resolve(workspaceRoot).toLowerCase());
    return !rel.startsWith("..") && !isAbsolute(rel);
  });
}

export function matchesFile(h: Hook, rel: string): boolean {
  if (!h.files) return true;
  return globToRegex(h.files).test(h.files.includes("/") ? rel : rel.split("/").pop()!);
}

export function hookLabel(h: Hook): string {
  return h.command ? h.command.join(" ") : h.url ? `${h.method ?? "POST"} ${h.url}` : h.broken ? `broken: ${h.broken}` : `block: ${h.block}`;
}

function fill<T>(v: T, vars: Record<string, string>, enc: (s: string) => string = (s) => s): T {
  if (typeof v === "string") return v.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? enc(vars[k]) : m)) as T;
  if (Array.isArray(v)) return v.map((x) => fill(x, vars, enc)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars, enc)])) as T;
  return v;
}

export async function runHook(h: Hook, vars: Record<string, string>, opts: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<HookResult> {
  if (h.command) return runCommand(h.command.map((a) => fill(a, vars)), h.timeoutMs, opts);
  try {
    const res = await fetch(fill(h.url!, vars, encodeURIComponent), {
      method: h.method ?? "POST",
      headers: { "content-type": "application/json", ...h.headers },
      ...((h.method ?? "POST").toUpperCase() === "GET" ? {} : { body: JSON.stringify(h.body === undefined ? vars : fill(h.body, vars)) }),
      signal: AbortSignal.timeout(h.timeoutMs),
    });
    const output = (await res.text().catch(() => "")).slice(0, 2000);
    return { ok: res.ok, output, summary: `HTTP ${res.status}` };
  } catch (e) { return { ok: false, failed: true, output: "", summary: `not reachable: ${(e as Error).message}` }; }
}

/**
 * Windows: find the program on PATH (never in the workspace: a project must not replace "npx").
 * Tools like npm and npx are .cmd files, which only cmd.exe runs.
 */
function findOnPath(name: string, env: NodeJS.ProcessEnv, cwd: string): string | null {
  const get = (k: string) => env[Object.keys(env).find((x) => x.toUpperCase() === k) ?? k]; // "Path" on Windows
  const known = (get("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";");
  const exts = known.some((x) => x.toLowerCase() === extname(name).toLowerCase()) ? [""] : known;
  const dirs = /[\\/]/.test(name) ? [cwd] : (get("PATH") ?? "").split(delimiter).filter((d) => isAbsolute(d));
  for (const d of dirs) for (const x of exts) { const f = resolve(d, name + x); if (existsSync(f)) return f; }
  return null;
}

/** One argument on a cmd.exe line: quoted, with every special character escaped. */
function cmdArg(a: string): string {
  // A .cmd file parses its arguments a second time, where quotes and line breaks could end the argument.
  const s = a.replace(/"/g, "'").replace(/[\r\n]+/g, " ").replace(/(\\+)$/, "$1$1");
  return `"${s}"`.replace(/([()\][%!^"`<>&|;, *?])/g, "^$1");
}

function runCommand(argv: string[], timeoutMs: number, opts: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<HookResult> {
  const win = process.platform === "win32";
  let file = argv[0], args = argv.slice(1), verbatim = false;
  if (win) {
    const found = findOnPath(file, opts.env, opts.cwd);
    if (!found) return Promise.resolve({ ok: false, failed: true, output: "", summary: `"${file}" was not found` });
    file = found;
    if (/\.(cmd|bat)$/i.test(found)) {
      args = ["/d", "/s", "/c", `"${[found, ...args].map(cmdArg).join(" ")}"`];
      file = join(opts.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
      verbatim = true;
    }
  }
  return new Promise((done) => {
    let output = "", timedOut = false, aborted = false, settled = false;
    const finish = (r: HookResult) => {
      if (settled) return;
      settled = true; clearTimeout(timer); opts.signal?.removeEventListener("abort", onAbort);
      done(r);
    };
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, windowsVerbatimArguments: verbatim, detached: !win, stdio: ["ignore", "pipe", "pipe"] });
    const onData = (d: Buffer) => { output = (output + d.toString("utf8")).slice(-200_000); };
    child.stdout.on("data", onData); child.stderr.on("data", onData);
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    const onAbort = () => { aborted = true; killTree(child.pid); };
    if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => finish({ ok: false, failed: true, output, summary: `could not start: ${e.message}` }));
    child.on("close", (code) => finish(aborted ? { ok: false, failed: true, output, summary: "cancelled" }
      : timedOut ? { ok: false, failed: true, output, summary: `timed out after ${timeoutMs / 1000} s` }
      : { ok: code === 0, output, summary: `exit code ${code}` }));
  });
}

/** Hook output for the model: the end matters most (test and compiler summaries). */
export function clipOutput(s: string, max = 8000): string {
  const t = s.trim();
  return t.length > max ? `[… ${t.length - max} earlier characters omitted …]\n${t.slice(-max)}` : t || "(no output)";
}
