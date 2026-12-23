import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Timers and watchers (spec: Timers, watchers, and status panel). The agent
 * creates them freely; they only notify: a firing wakes the session as a new
 * turn, and any action still needs normal approval. Persisted, so they survive
 * pause, crash and workstation outages; notifications queue until the session
 * is idle and its workspace is open (handled by the agent).
 */
export type WatchKind = "timer" | "file" | "process" | "url";

export interface Watch {
  id: string;
  sessionId: string;
  kind: WatchKind;
  /** timer: minutes (text); file: absolute path; process: name or pid; url: http(s) URL. */
  target: string;
  note: string;
  createdAt: number;
  fireAt?: number;
  everyMs?: number;
  repeat?: boolean;
  /** Last observed state (file/process/url). */
  state?: string;
  /**
   * Status timer: every tick runs a short check whose result goes to the session's status panel,
   * not the chat (skipped while the session works). Set by the agent or the user (/timer).
   */
  status?: boolean;
  /** Status timer: stops at this time. */
  until?: number;
  /** Status timer: the row in the chat that shows its latest result. */
  itemId?: string;
  /** Status timer: checks run so far, and skipped because the session was busy. */
  checks?: number;
  skipped?: number;
  /** Status timer: approvals the user gave to its checks (content keys), remembered for later checks. */
  approved?: string[];
  /** Who set it. */
  by?: "agent" | "user";
  /** Status timer: short name (status bar, sidebar), e.g. "Qwen3-8B download". */
  label?: string;
}

/** Shortest interval of a repeating status timer (each check is a model call). */
export const MIN_STATUS_EVERY_MS = 60_000;

export type Probe = (w: Watch) => Promise<string>;

function tasklist(): Promise<string> {
  return new Promise((resolve) => {
    if (process.platform !== "win32") { execFile("ps", ["-eo", "pid,comm"], (_e, out) => resolve(String(out))); return; }
    execFile("tasklist", ["/FO", "CSV", "/NH"], { windowsHide: true, maxBuffer: 8_000_000 }, (_e, out) => resolve(String(out)));
  });
}

export const defaultProbe: Probe = async (w) => {
  switch (w.kind) {
    case "file": {
      if (!existsSync(w.target)) return "missing";
      const st = statSync(w.target);
      return `${st.size}:${Math.floor(st.mtimeMs)}`;
    }
    case "process": {
      const list = (await tasklist()).toLowerCase();
      const t = w.target.toLowerCase().replace(/\.exe$/, "");
      const running = /^\d+$/.test(t) ? new RegExp(`[",\\s]${t}[",\\s]`).test(list) : list.includes(`"${t}.exe"`) || list.includes(`"${t}"`) || new RegExp(`\\s${t}\\b`).test(list);
      return running ? "running" : "not running";
    }
    case "url": {
      try {
        const res = await fetch(w.target, { method: "GET", signal: AbortSignal.timeout(8000) });
        return `HTTP ${res.status}`;
      } catch { return "unreachable"; }
    }
    default: return "";
  }
};

export class Watchers {
  private watches = new Map<string, Watch>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private seq = 0;
  private readonly file: string;

  constructor(dataDir: string, private readonly onFire: (w: Watch, detail: string) => void, private readonly probe: Probe = defaultProbe,
    /** A status timer reached its end time (removed). */
    private readonly onEnd: (w: Watch) => void = () => {}) {
    this.file = join(dataDir, "watchers.json");
    try { for (const w of JSON.parse(readFileSync(this.file, "utf8")) as Watch[]) this.watches.set(w.id, w); } catch { /* none yet */ }
  }

  private save(): void { writeFileSync(this.file, JSON.stringify([...this.watches.values()], null, 1)); }

  async add(w: Omit<Watch, "id" | "createdAt" | "state">): Promise<Watch> {
    const watch: Watch = { ...w, id: `w${Date.now().toString(36)}${++this.seq}`, createdAt: Date.now() };
    if (watch.kind !== "timer") watch.state = await this.probe(watch);
    this.watches.set(watch.id, watch);
    this.save();
    return watch;
  }

  cancel(id: string, sessionId?: string): boolean {
    const w = this.watches.get(id);
    if (!w || (sessionId && w.sessionId !== sessionId)) return false;
    this.watches.delete(id);
    this.save();
    return true;
  }

  cancelSession(sessionId: string): void {
    for (const w of [...this.watches.values()]) if (w.sessionId === sessionId) this.watches.delete(w.id);
    this.save();
  }

  get(id: string): Watch | undefined { return this.watches.get(id); }

  /** Persist changes made to a watch (status timer counters, remembered approvals). */
  update(w: Watch): void { if (this.watches.has(w.id)) { this.watches.set(w.id, w); this.save(); } }

  list(sessionId?: string): Watch[] { return [...this.watches.values()].filter((w) => !sessionId || w.sessionId === sessionId); }

  start(intervalMs = 3000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async tick(now = Date.now()): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      let changed = false;
      for (const w of [...this.watches.values()]) {
        if (w.kind === "timer") {
          if (w.until && now >= w.until) { this.watches.delete(w.id); this.onEnd(w); changed = true; continue; }
          if (w.fireAt && now >= w.fireAt) {
            this.onFire(w, `timer: ${w.note}`);
            if (w.everyMs) w.fireAt = now + w.everyMs; else this.watches.delete(w.id);
            changed = true;
          }
          continue;
        }
        const state = await this.probe(w);
        if (state !== w.state) {
          const detail = `${w.kind} ${w.target}: ${w.state ?? "?"} → ${state}`;
          w.state = state;
          if (!w.repeat) this.watches.delete(w.id);
          this.onFire(w, detail);
          changed = true;
        }
      }
      if (changed) this.save();
    } finally { this.busy = false; }
  }
}
