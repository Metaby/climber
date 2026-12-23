/**
 * Subagents (Phase 5): same sandbox/approvals as the parent, nested display,
 * gateway parallel limit, workstation-configured pause behavior.
 */
export interface SubagentConfig {
  maxParallel: number;
  pauseMainAgent: boolean;
}

export interface Subagent {
  id: string;
  parentSessionId: string;
  task: string;
  status: "running" | "done" | "failed";
}

export class SubagentManager {
  private active = new Map<string, Subagent>();

  constructor(private readonly config: SubagentConfig) {}

  spawn(parentSessionId: string, task: string): Subagent | null {
    if (this.active.size >= this.config.maxParallel) return null;
    const sub: Subagent = {
      id: `sub-${Math.random().toString(36).slice(2, 10)}`,
      parentSessionId, task, status: "running",
    };
    this.active.set(sub.id, sub);
    return sub;
  }

  complete(id: string, ok: boolean): Subagent | undefined {
    const sub = this.active.get(id);
    if (!sub) return undefined;
    sub.status = ok ? "done" : "failed";
    this.active.delete(id);
    return sub;
  }

  /** Approvals are attributed to the requesting subagent (nested display). */
  attribute(sub: Subagent): string {
    return `subagent ${sub.id} (parent ${sub.parentSessionId})`;
  }

  get pauseMainAgent(): boolean { return this.config.pauseMainAgent; }
}
