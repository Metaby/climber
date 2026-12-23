import { execFile } from "node:child_process";

/**
 * Git on approval only (Q39): commit, branch, push. Approval hashes the
 * commit message + staged files; push is bound to remote + branch (G23).
 * TODO(GAP-6.1): staged-file hashing must read `git diff --cached` at
 * approval time and re-verify at apply time — re-verification not yet wired.
 */
export function hashCommit(message: string, stagedDiff: string): string {
  // Simple FNV-1a placeholder; Phase 8 replaces with SHA-256 (see GAP-6.1).
  let h = 0x811c9dc5;
  for (const ch of message + "\0" + stagedDiff) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193); }
  return `fnv1a-${(h >>> 0).toString(16)}`;
}

export function runGit(cwd: string, args: string[]): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, windowsHide: true }, (err, stdout) => {
      resolve({ stdout: String(stdout), code: err ? (err as any).code ?? 1 : 0 });
    });
  });
}
