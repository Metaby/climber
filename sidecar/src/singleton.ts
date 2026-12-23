import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

export interface LockInfo { pid: number; version: string; pipe: string; }

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * Singleton discovery (G4): well-known pipe + lock file recording PID/version.
 * Returns the existing lock if a live sidecar holds it, else claims it.
 */
export function acquireSingleton(dataDir: string, version: string, pipe: string): { claimed: boolean; existing?: LockInfo } {
  mkdirSync(dataDir, { recursive: true });
  const lockFile = join(dataDir, "climber.lock");
  if (existsSync(lockFile)) {
    try {
      const existing = JSON.parse(readFileSync(lockFile, "utf8")) as LockInfo;
      if (pidAlive(existing.pid) && existing.pid !== process.pid) {
        return { claimed: false, existing };
      }
    } catch { /* stale/corrupt lock: reclaim */ }
  }
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, version, pipe }));
  return { claimed: true };
}

export function releaseSingleton(dataDir: string): void {
  const lockFile = join(dataDir, "climber.lock");
  try { if (existsSync(lockFile)) unlinkSync(lockFile); } catch { /* already gone */ }
}

export { dirname };
