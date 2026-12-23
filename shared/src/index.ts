// Climber shared protocol types (Phase 0 stubs — types only, no behavior).
// Decisions: MVP-SPEC.md + PLAN.md §12 (G1–G46).

export type SessionId = string & { readonly __brand: "SessionId" };
export type WorkspaceId = string & { readonly __brand: "WorkspaceId" };
export type DeviceId = string & { readonly __brand: "DeviceId" };

export function sessionId(id: string): SessionId {
  return id as SessionId;
}
export function workspaceId(id: string): WorkspaceId {
  return id as WorkspaceId;
}
export function deviceId(id: string): DeviceId {
  return id as DeviceId;
}

export interface SessionInfo {
  id: SessionId;
  workspaceId: WorkspaceId;
  title: string;
  createdAt: string; // ISO 8601
}

export type ApprovalKind = "shell" | "diff" | "git-commit" | "git-push" | "mcp-write" | "screenshot";

export interface Approval {
  id: string;
  kind: ApprovalKind;
  /** SHA-256 of the exact content being approved (command, diff, message+staged files, remote+branch, tool+args). */
  contentHash: string;
  sessionId: SessionId;
  /** Server timestamp (ms epoch) when the request was created; expiry is measured from here. */
  createdAtMs: number;
  /** Single-use, first decision wins. */
  decided: boolean;
}

export const APPROVAL_TTL_MS = 5 * 60 * 1000;

export function isApprovalExpired(a: Approval, nowMs: number): boolean {
  return nowMs - a.createdAtMs > APPROVAL_TTL_MS;
}

export interface PingRequest { type: "ping"; }
export interface PongResponse { type: "pong"; version: string; }

export type AcpMessage = PingRequest | PongResponse;
