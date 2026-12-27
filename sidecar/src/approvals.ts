import { createHash } from "node:crypto";
import type { ApprovalInfo } from "./tools.js";

export const APPROVAL_TTL_MS = 5 * 60 * 1000;

export type Decision = "approved" | "denied" | "expired" | "cancelled";

export interface PendingApproval extends ApprovalInfo {
  id: string;
  sessionId: string;
  toolItemId: string;
  /** Shown on a subagent's row in its parent's chat: the row of the call in the subagent's own chat (`sessionId`). */
  subItemId?: string;
  contentHash: string;
  createdAtMs: number;
  expiresAtMs: number;
}

/**
 * Content-bound, single-use approvals (spec: Permissions). The first decision
 * wins (VS Code or device); later or stale answers are rejected. Expiry is
 * measured from creation (server time).
 */
export class Approvals {
  private pending = new Map<string, { a: PendingApproval; resolve: (d: Decision, by?: string, hunks?: boolean[]) => void; timer: NodeJS.Timeout }>();
  private seq = 0;

  constructor(private readonly ttlMs = APPROVAL_TTL_MS) {}

  request(sessionId: string, toolItemId: string, info: ApprovalInfo): { approval: PendingApproval; decision: Promise<Decision>; decidedBy: () => string; hunks: () => boolean[] | undefined } {
    const now = Date.now();
    const contentHash = createHash("sha256")
      .update(`${info.kind}\0${info.command ?? ""}\0${info.path ?? ""}\0${info.newContent ?? ""}\0${info.detail ?? ""}`)
      .digest("hex");
    const approval: PendingApproval = {
      ...info, id: `ap-${now.toString(36)}-${++this.seq}`, sessionId, toolItemId, contentHash,
      createdAtMs: now, expiresAtMs: now + this.ttlMs,
    };
    let by = "system";
    let mask: boolean[] | undefined;
    const decision = new Promise<Decision>((resolve) => {
      const timer = setTimeout(() => this.settle(approval.id, "expired"), this.ttlMs);
      this.pending.set(approval.id, { a: approval, resolve: (d, who, h) => { if (who) by = who; mask = h; resolve(d); }, timer });
    });
    return { approval, decision, decidedBy: () => by, hunks: () => mask };
  }

  /** Answer from a client. `contentHash`, when given, must match (stale-approval guard). */
  /** `hunks`: per-hunk choice for edits (approving with every hunk rejected counts as a denial). */
  respond(id: string, approved: boolean, contentHash?: string, by = "unknown", hunks?: boolean[]): { ok: boolean; reason?: string } {
    const p = this.pending.get(id);
    if (!p) return { ok: false, reason: "approval already decided or unknown" };
    if (Date.now() > p.a.expiresAtMs) { this.settle(id, "expired"); return { ok: false, reason: "approval expired" }; }
    if (contentHash && contentHash !== p.a.contentHash) return { ok: false, reason: "content changed since this approval was shown" };
    const n = p.a.hunks?.length ?? 0;
    const mask = approved && Array.isArray(hunks) && n > 0 && hunks.length === n ? hunks.map(Boolean) : undefined;
    const effective = approved && !(mask && !mask.some(Boolean));
    this.settle(id, effective ? "approved" : "denied", by, effective ? mask : undefined);
    return { ok: true };
  }

  cancelSession(sessionId: string): void {
    for (const [id, p] of this.pending) if (p.a.sessionId === sessionId) this.settle(id, "cancelled");
  }

  forSession(sessionId: string): PendingApproval[] {
    return [...this.pending.values()].filter((p) => p.a.sessionId === sessionId).map((p) => p.a);
  }

  private settle(id: string, d: Decision, by?: string, hunks?: boolean[]): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(d, by, hunks);
  }
}
