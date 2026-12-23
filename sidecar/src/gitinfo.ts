import { execFileSync } from "node:child_process";

/**
 * What a git commit or push approval is bound to (spec G23): a commit to the files it will
 * contain, a push to remote + branch + the commits it sends. `detail` is shown on the approval
 * card; `state` is compared again right before the command runs, so a change in between
 * (other files staged, a new commit, another branch) voids the approval.
 */
export interface GitApprovalContext { detail: string; state: string; }

const COMMIT = /\bgit\b[^|;&\n]*?\scommit\b/i;
const PUSH = /\bgit\b[^|;&\n]*?\spush\b([^|;&\n]*)/i;

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
  } catch { return null; }
}

const cap = (lines: string[], n: number) => (lines.length > n ? [...lines.slice(0, n), `… and ${lines.length - n} more`] : lines);

export function gitApprovalContext(command: string, root: string): GitApprovalContext | null {
  const isCommit = COMMIT.test(command);
  const push = PUSH.exec(command);
  if (!isCommit && !push) return null;
  if (git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true") return null;
  const detail: string[] = [];
  const state: string[] = [];

  if (isCommit) {
    const all = /\scommit\b[^|;&\n]*\s(-[a-zA-Z]*a[a-zA-Z]*|--all)\b/.test(command);
    const staged = (git(root, ["diff", "--cached", "--name-status"]) ?? "").split("\n").filter(Boolean);
    const tracked = all ? (git(root, ["diff", "--name-status"]) ?? "").split("\n").filter(Boolean) : [];
    const files = [...new Set([...staged, ...tracked])].map((l) => l.replace(/\t/g, "  "));
    detail.push(files.length ? `Files in this commit (${files.length}):\n${cap(files, 40).join("\n")}` : "Nothing is staged for this commit.");
    state.push(`commit:${files.join("|")}`);
  }

  if (push) {
    const words = push[1].trim().split(/\s+/).filter(Boolean);
    const force = words.some((w) => /^(-f|--force|--force-with-lease)(=|$)/.test(w) || /^\+/.test(w));
    const args = words.filter((w) => !w.startsWith("-"));
    let remote = args[0] ?? "";
    let branch = (args[1] ?? "").replace(/^\+/, "").split(":").pop() ?? "";
    if (!remote || !branch) {
      const up = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
      const current = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "?";
      if (!remote) remote = up ? up.split("/")[0] : "origin";
      if (!branch) branch = up && up.startsWith(`${remote}/`) ? up.slice(remote.length + 1) : current;
    }
    const head = git(root, ["rev-parse", "--short", "HEAD"]) ?? "?";
    const onRemote = git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`]);
    const commits = onRemote ? (git(root, ["log", "--oneline", `${remote}/${branch}..HEAD`]) ?? "").split("\n").filter(Boolean) : [];
    detail.push(
      `Push to ${remote}, branch ${branch}${force ? " — FORCE (rewrites the remote branch)" : ""}\n` +
      (onRemote ? (commits.length ? `Commits (${commits.length}):\n${cap(commits, 20).join("\n")}` : "No new commits (as far as the last fetch knows).") : `The branch is not on ${remote} yet (HEAD ${head}).`),
    );
    state.push(`push:${remote}|${branch}|${force}${isCommit ? "" : `|${head}`}`);
  }
  return { detail: detail.join("\n\n"), state: state.join("\n") };
}
