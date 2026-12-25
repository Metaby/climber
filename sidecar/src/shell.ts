import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { withRetry } from "./retry.js";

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
  retryBaseMs = 1000,
): Promise<AutoVerdict> {
  try {
    // A short network drop is retried twice before the command goes to the user.
    const res = await withRetry(() => fetchFn(endpoint, {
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
    }), { attempts: 3, baseMs: retryBaseMs });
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

export function globToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") { const end = glob.indexOf("}", i); re += `(${glob.slice(i + 1, end).split(",").map((x) => x.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|")})`; i = end; }
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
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

export function killTree(pid: number | undefined): void {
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
  const has = (tools: string, verbs: string) => new RegExp(`\\b(?:${tools})\\b(?:[^|;&\\n]*?\\s)(?:${verbs})(?![\\w-])`, "i").test(command);
  return has("npm|pnpm|yarn|bun", "i|install|ci|add|update|upgrade") || /\byarn\s*(?:$|[|;&\n])/i.test(command)
    || has("pip3?|pipx|poetry|uv|conda|mamba|gem|go|cargo|composer|brew|apt|apt-get|dnf|yum|deno", "install|add|sync|require")
    || has("go", "get") || has("apk", "add") || has("dotnet", "add|install") || /\bpacman\s+-S/.test(command)
    || /\b(winget|choco|scoop)\b/i.test(command);
}

/**
 * Git commands that change history, branches, tags, stashes or a remote, discard uncommitted work,
 * or run git hooks: always a human decision, also in auto mode (spec: no push without approval).
 * Options before the subcommand (`git -C dir commit`) are covered; a false positive only means a question.
 */
export function isGitHookRisk(command: string): boolean {
  const git = (rest: string) => new RegExp(`\\bgit\\b[^|;&\\n]*?\\s${rest}`).test(command);
  return git("(?:commit|push|pull|merge|rebase|checkout|switch|cherry-pick|revert|am|reset|clean|restore|update-ref|filter-branch|filter-repo)\\b")
    || git("stash(?!@)(?!\\s+(?:list|show)\\b)(?![\\w-])")
    || git("branch\\s[^|;&\\n]*?(?<=\\s)(?:-[a-zA-Z]*[dDmMcCfu]|--(?:delete|move|copy|force|set-upstream-to|unset-upstream))")
    || git("tag\\s+(?!-l\\b|--list\\b|-n|--contains\\b|--no-contains\\b|--points-at\\b|--merged\\b|--no-merged\\b|--sort\\b|--format\\b|[|;&>]|\\d?>)\\S")
    || git("remote\\s+(?:add|remove|rm|rename|set-\\w+|prune|update)\\b")
    || git("reflog\\s+(?:expire|delete)\\b") || git("worktree\\s+(?:add|remove|move|prune)\\b")
    || /\b(core\.hooksPath|pre-commit|husky)\b/i.test(command);
}

/** Home folder and working directory written as ~, $HOME, %USERPROFILE%, $env:APPDATA, $PWD, $(pwd). */
function expandPlaces(command: string): string {
  const home = homedir().replace(/\\/g, "/");
  const vars: Record<string, string | undefined> = {
    HOME: home, USERPROFILE: home, HOMEPATH: home, APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA, PWD: ".",
  };
  // A space where the path would otherwise stick to an option or list (-I$HOME, a:~/b).
  const put = (at: number, v: string) => (/[\w:+.\/-]/.test(command[at - 1] ?? "") ? " " : "") + v.replace(/\\/g, "/");
  command = command.replace(/\$\(pwd\)/g, ".");
  command = command.replace(/\$\{(\w+)\}|\$env:(\w+)|\$(\w+)|%(\w+)%/gi, (m, a, b, c, d, at: number) => {
    const v = vars[String(a ?? b ?? c ?? d).toUpperCase()];
    return v ? put(at, v) : m;
  });
  return command.replace(/(?<![^\s=:"'`(;|&<>])~(?=[\\/])|(?<!\S)~(?=$|[\s;|&)])/g, (_m, at: number) => put(at, home));
}

/**
 * The parts of a command with the folder each runs in, so `cd sub && npm test && cd ..` is not
 * taken for leaving the workspace. Only for plain `a && b` chains, where a failed cd stops the
 * rest; anything else counts from the workspace root (then ".." means a question).
 */
function commandParts(command: string, root: string): { text: string; cwd: string }[] {
  const plain = command.replace(/\d?>&\d?/g, " ");
  const quotedChain = /"[^"]*&&[^"]*"|'[^']*&&[^']*'/.test(plain);
  if (quotedChain || /[;\n()`]|\|\||(?<!&)&(?!&)/.test(plain)) return [{ text: command, cwd: root }];
  let cwd = root;
  return command.split("&&").map((text) => {
    const part = { text, cwd };
    const cd = /^\s*cd\s+(?:"([^"$]+)"|'([^']+)'|([^\s"'$|<>*?]+))\s*$/.exec(text);
    const to = cd ? cd[1] ?? cd[2] ?? cd[3] : null;
    if (to === "-") cwd = root;
    else if (to) cwd = resolve(cwd, driveLetter(to));
    return part;
  });
}

const driveLetter = (p: string) => (process.platform === "win32" ? p.replace(/^\/([a-z])(?=\/|$)/i, (_m, d: string) => `${d.toUpperCase()}:/`) : p);

/**
 * Paths in a command that point outside the workspace (forces manual approval): absolute ones,
 * the home folder (~, $HOME, ...) and relative ones that climb out with "..".
 * Quoted paths may contain spaces ("C:/Projekte/Local AI/x"); URLs (http://, file://) are not
 * paths; installed-program and temp locations are not "outside" (running a program or using a
 * temp file is not touching the user's data; the side model still judges the command).
 * This reads the text of the command: paths that a script or a variable builds are not seen.
 */
export function outsidePaths(command: string, workspaceRoot: string): string[] {
  const DRIVE = /(?<![\w+.:\/-])(?:[A-Za-z]:[\\/][^\s"'`;|&<>]*|\/[a-z]\/[^\s"'`;|&<>]*)/gi;
  const UNIX = /(?<![\w+.:\/$}-])\/(?:home|root|etc|var|mnt|media|srv|boot|proc|sys|Users|Volumes|Library)(?![\w.-])[^\s"'`;|&<>()]*/g;
  const UP = /(?<![^\s=(<>;|&])(?:[^\s"'`;|&<>()=]*[\\/])?\.\.(?:[\\/][^\s"'`;|&<>()]*)?(?=$|[\s;|&<>)])/g;
  const QUOTED = /^(?:[A-Za-z]:[\\/]|\/[a-z]\/|\/(?:home|root|etc|var|mnt|media|srv|boot|proc|sys|Users|Volumes|Library)(?:\/|$)|(?:[^\s]*[\\/])?\.\.(?:[\\/]|$))/;
  const root = resolve(workspaceRoot);
  const found: { shown: string; full: string }[] = [];
  const expanded = expandPlaces(command);
  // bash -c "...", powershell -Command "...": the quoted text is a command itself.
  const nested = /\b(?:bash|sh|zsh|pwsh|powershell|cmd)(?:\.exe)?\b[^|;&\n"']*\s(?:-\w*c|-command|\/\/?c)\s/i.test(command);
  for (const { text, cwd } of commandParts(expanded, root)) {
    const add = (p: string) => { found.push({ shown: p, full: resolve(cwd, driveLetter(p)) }); };
    const scan = (s: string) => { for (const re of [DRIVE, UNIX, UP]) for (const m of s.matchAll(re)) add(m[0]); };
    // Quoted strings first (they may contain spaces), then the rest of the command.
    scan(text.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_m, dq?: string, sq?: string) => {
      const v = (dq ?? sq ?? "").trim();
      if (QUOTED.test(v)) add(v);
      return " ";
    }));
    if (nested) scan(text.replace(/["']/g, " "));
  }
  if (/(?:^|[;&|\n(])\s*cd\s*(?=$|[;&|\n)])/.test(command)) found.push({ shown: homedir(), full: homedir() }); // bare cd: home
  const exempt = programLocations().map((d) => d.toLowerCase());
  return [...new Set(found.filter(({ full }) => {
    const inside = (dir: string) => { const rel = relative(dir, full.toLowerCase()); return !rel.startsWith("..") && !isAbsolute(rel); };
    return !inside(root.toLowerCase()) && !exempt.some(inside);
  }).map((x) => x.shown))];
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
