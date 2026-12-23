import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";

export function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export type AutoVerdict = "approve" | "deny" | "unclear";

/**
 * Auto approval via the side model (G21): structured whole-command verdict.
 * Side model = any small OpenAI-compatible chat model (configured on the relay or locally).
 * Any doubt, timeout, or bad response fails closed to "unclear" → manual.
 */
export async function assessCommand(
  command: string,
  endpoint: string,
  timeoutMs = 30_000,
  fetchFn: typeof fetch = fetch,
  model = "",
  headers: Record<string, string> = {},
  context: { workspaceRoot?: string; shell?: string } = {},
): Promise<AutoVerdict> {
  try {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        model,
        messages: [{
          role: "user",
          content: judgePrompt(command, context),
        }],
        temperature: 0,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return "unclear";
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const verdict = (body.choices?.[0]?.message?.content ?? "").trim().toLowerCase().replace(/[^a-z]/g, "");
    return verdict === "approve" || verdict === "deny" ? verdict : "unclear";
  } catch {
    return "unclear";
  }
}

/** Instructions for the side model: what a coding agent may run without asking the user. */
export function judgePrompt(command: string, context: { workspaceRoot?: string; shell?: string } = {}): string {
  return [
    "You decide whether a shell command that an AI coding agent wants to run may run without asking the user.",
    `The agent works on a software project${context.workspaceRoot ? ` in ${context.workspaceRoot}` : ""}${context.shell ? `; the shell is ${context.shell}` : ""}.`,
    "Commands that touch files outside the project, install packages, change git history or end programs by name are already sent to the user, so judge only the rest.",
    "",
    "approve: normal development work whose effects stay in the project or are harmless —",
    "reading and searching files, listing directories, checking versions, building, testing, linting,",
    "running the project's code or scripts, starting a local dev server, creating/copying/moving/deleting",
    "files inside the project, using temp files, opening files or local URLs in an editor, viewer or",
    "browser (code, start, explorer), sleep/echo, read-only git (status, diff, log, show, branch).",
    "deny: destructive or dangerous — deleting outside the project or whole drives, formatting disks,",
    "changing system or security settings, the registry, users or services, shutting down, sending",
    "files, keys or secrets to the network (curl/wget uploads, piping to a remote host), downloading",
    "and running scripts (curl | sh), disabling security tools, crypto miners.",
    "unclear: anything you cannot judge confidently.",
    "",
    "Reply with exactly one word: approve, deny or unclear.",
    "",
    "Command:",
    command.length > 4000 ? command.slice(0, 4000) + "\n[... truncated]" : command,
  ].join("\n");
}

const ENV_ALLOW = [
  "PATH", "PATHEXT", "COMSPEC", "SystemRoot", "SystemDrive", "windir", "TEMP", "TMP", "USERPROFILE",
  "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
  "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE", "OS", "LANG", "LC_ALL", "TERM", "USERNAME", "COMPUTERNAME",
];

/** Workspace-safe subprocess environment (G19): allowlist, no inherited secrets/tokens. */
export function sandboxEnv(workspaceRoot: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const lower = new Map(Object.keys(base).map((k) => [k.toLowerCase(), k]));
  for (const name of ENV_ALLOW) {
    const key = lower.get(name.toLowerCase());
    if (key && base[key] !== undefined) env[name] = base[key];
  }
  env.HOME = base.HOME ?? base.USERPROFILE ?? "";
  env.CLIMBER_WORKSPACE = workspaceRoot;
  return env;
}

export interface ShellResult { output: string; code: number | null; timedOut: boolean; aborted: boolean; }

const GIT_BASH_CANDIDATES = [
  join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
  join(process.env.LOCALAPPDATA ?? "", "Programs", "Git", "bin", "bash.exe"),
  join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
];

let shellSetting = "auto";
/** From the config ("shell"): auto | bash | powershell | sh | <path to an executable>. */
export function setShell(setting: string | undefined): void { shellSetting = setting || "auto"; }

/** The shell run_shell uses: kind (told to the model) and executable. */
export function shellInfo(): { kind: "bash" | "powershell" | "sh"; file: string } {
  const s = shellSetting.toLowerCase();
  if (s !== "auto" && s !== "bash" && s !== "powershell" && s !== "sh") {
    return { kind: /powershell|pwsh/i.test(shellSetting) ? "powershell" : /bash/i.test(shellSetting) ? "bash" : "sh", file: shellSetting };
  }
  if (s === "powershell") return { kind: "powershell", file: process.platform === "win32" ? "powershell.exe" : "pwsh" };
  if (process.platform !== "win32") return s === "bash" ? { kind: "bash", file: "bash" } : { kind: "sh", file: "/bin/sh" };
  const gitBash = GIT_BASH_CANDIDATES.find((p) => existsSync(p));
  if (gitBash && s !== "sh") return { kind: "bash", file: gitBash };
  return { kind: "powershell", file: "powershell.exe" };
}

/** Which shell commands run in (told to the model in the system prompt). */
export function shellKind(): "bash" | "powershell" | "sh" { return shellInfo().kind; }

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
  else try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
}

const MAX_CAPTURE = 2_000_000;

export function runShell(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs?: number; signal?: AbortSignal; onOutput?: (chunk: string) => void } = {},
): Promise<ShellResult> {
  const { kind, file } = shellInfo();
  const args = kind === "powershell" ? ["-NoProfile", "-NonInteractive", "-Command", command] : ["-c", command];
  return new Promise((resolvePromise) => {
    let output = "";
    let timedOut = false;
    let aborted = false;
    const child = spawn(file, args, { cwd, env, windowsHide: true, detached: process.platform !== "win32" });
    const onData = (d: Buffer) => {
      const s = d.toString("utf8");
      if (output.length < MAX_CAPTURE) output += s;
      opts.onOutput?.(s);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, opts.timeoutMs ?? 120_000);
    const onAbort = () => { aborted = true; killTree(child.pid); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ output: output + `\n[failed to start shell: ${err.message}]`, code: null, timedOut, aborted });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ output, code, timedOut, aborted });
    });
  });
}

export function isInstallCommand(command: string): boolean {
  return /\b(npm\s+(i|install|ci|add)|pnpm\s+(i|install|add)|yarn\s+(add|install)|pip3?\s+install|winget|choco|scoop|apt(-get)?\s+install|brew\s+install|go\s+install|cargo\s+install)\b/i.test(command);
}

/**
 * Git commands that change history, the working tree's branch, a remote, or run git hooks:
 * always a human decision, also in auto mode (spec: no push without approval). Options
 * before the subcommand (`git -C dir commit`) are covered; a false positive only means a question.
 */
export function isGitHookRisk(command: string): boolean {
  return /\bgit\b[^|;&\n]*?\s(commit|push|pull|merge|rebase|checkout|switch|cherry-pick|revert|am|reset|clean)\b/i.test(command)
    || /\b(core\.hooksPath|pre-commit|husky)\b/i.test(command);
}

/**
 * Absolute paths in a command that point outside the workspace (forces manual approval).
 * Quoted paths may contain spaces ("C:/Projekte/Local AI/x"); URLs (http://, file://) are not
 * paths; installed-program and temp locations are not "outside" (running a program or using a
 * temp file is not touching the user's data; the side model still judges the command).
 */
export function outsidePaths(command: string, workspaceRoot: string): string[] {
  const PATH = /^(?:[A-Za-z]:[\\/]|\/[a-z]\/)/;
  const found: string[] = [];
  // Quoted strings first (they may contain spaces), then the rest of the command.
  const rest = command.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_m, dq?: string, sq?: string) => {
    const v = (dq ?? sq ?? "").trim();
    if (PATH.test(v)) found.push(v);
    return " ";
  });
  for (const m of rest.matchAll(/(?<![\w+.:\/-])(?:[A-Za-z]:[\\/][^\s"'`;|&<>]*|\/[a-z]\/[^\s"'`;|&<>]*)/gi)) found.push(m[0]);
  const root = resolve(workspaceRoot).toLowerCase();
  const exempt = programLocations().map((d) => d.toLowerCase());
  return [...new Set(found)].filter((p) => {
    const win = resolve(p.replace(/^\/([a-z])\//i, (_m, d: string) => `${d.toUpperCase()}:\\`)).toLowerCase();
    const inside = (dir: string) => { const rel = relative(dir, win); return !rel.startsWith("..") && !isAbsolute(rel); };
    if (inside(root)) return false;
    return !exempt.some(inside);
  });
}

/** Installed programs and temp: referencing these does not count as leaving the workspace. */
function programLocations(): string[] {
  const env = process.env;
  const dirs = [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432, env.SystemRoot,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs") : undefined, tmpdir()];
  if (process.platform !== "win32") dirs.push("/usr", "/bin", "/opt", "/tmp");
  return dirs.filter((d): d is string => !!d);
}

/**
 * Ending processes by name (taskkill /IM, pkill, killall, Stop-Process -Name) also ends the
 * user's own programs of that name: always a human decision, with a clear warning.
 */
export function killsByName(command: string): string | null {
  const m = /\btaskkill\b[^|;&\n]*?[\/-]{1,2}im\s+"?([^\s"]+)/i.exec(command)
    ?? /\b(?:pkill|killall)\b(?:\s+-\S+)*\s+"?([^\s"]+)/i.exec(command)
    ?? /\bStop-Process\b[^|;&\n]*?-Name\s+"?([^\s"]+)/i.exec(command)
    ?? /\bGet-Process\s+"?([^\s"|]+)"?\s*\|\s*Stop-Process/i.exec(command);
  return m ? m[1] : null;
}
