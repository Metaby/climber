/**
 * Timers/watchers + per-session status panel (spec: Timers, watchers, and
 * status panel). Notify-only: results wake the session as a new turn; every
 * action still needs normal approval. Events queue while paused.
 */
export type WatcherKind = "file" | "process" | "network" | "timer";

export interface Watcher {
  id: string;
  sessionId: string;
  kind: WatcherKind;
  target: string;
  /** Fires after this many ms (timer kind) or on condition change. */
  atMs?: number;
  createdAtMs: number;
}

export interface StatusEntry {
  atMs: number;
  phase: string;
  text: string;
}

export class TimersAndStatus {
  private watchers = new Map<string, Watcher>();
  private status = new Map<string, StatusEntry[]>();
  private queued = new Map<string, Watcher[]>();
  private paused = new Set<string>();

  createWatcher(sessionId: string, kind: WatcherKind, target: string, atMs?: number): Watcher {
    const w: Watcher = { id: `w-${Math.random().toString(36).slice(2, 10)}`, sessionId, kind, target, atMs, createdAtMs: Date.now() };
    this.watchers.set(w.id, w);
    return w;
  }

  /** Fire a watcher: queues if the session is paused, else returns it for delivery. */
  fire(id: string): Watcher | null {
    const w = this.watchers.get(id);
    if (!w) return null;
    this.watchers.delete(id);
    if (this.paused.has(w.sessionId)) {
      const q = this.queued.get(w.sessionId) ?? [];
      q.push(w);
      this.queued.set(w.sessionId, q);
      return null;
    }
    return w;
  }

  pause(sessionId: string): void { this.paused.add(sessionId); }
  resume(sessionId: string): Watcher[] {
    this.paused.delete(sessionId);
    const q = this.queued.get(sessionId) ?? [];
    this.queued.delete(sessionId);
    return q;
  }

  /** Event-driven by default; periodic intervals are user-requested (G46). */
  writeStatus(sessionId: string, phase: string, text: string): void {
    const list = this.status.get(sessionId) ?? [];
    list.push({ atMs: Date.now(), phase, text });
    this.status.set(sessionId, list);
  }

  getStatus(sessionId: string): StatusEntry[] {
    return this.status.get(sessionId) ?? [];
  }
}
