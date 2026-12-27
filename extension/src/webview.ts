import { randomBytes } from "node:crypto";
import { VERSION } from "./version.js";

/**
 * Chat tab HTML: loads the shared chat UI (same files as the device PWA) plus a
 * small host script. Strict CSP: only our own scripts (nonce), no inline
 * handlers; model output is rendered with textContent only.
 */

/** Sidecar methods the webview may call (allowlist message bridge, G25). */
export const ALLOWED_RPC = [
  "session/open", "session/close", "session/prompt", "session/cancel", "session/setMode", "session/archive",
  "session/compact", "session/context", "session/status", "approval/respond",
  "memory/get", "memory/set", "model/info", "session/watchers", "watcher/cancel", "audit/list", "model/list", "model/switch", "model/test", "session/clear", "edit/undo", "session/rewindInfo", "session/rewind", "hooks/list", "session/setHostAccess", "climber/version", "session/restore", "session/rename", "session/thinking", "session/setThinking", "timer/create", "status/overview",
  "session/resume", "belay/offer", "belay/decline", "belay/draft", "belay/save", "session/image",
] as const;

/** Extension-handled webview messages. */
export const ALLOWED_WEBVIEW_MESSAGES = ["ready", "rpc", "create-session", "open-diff", "meta", "show-sessions", "pair-device", "open-config", "belay-offer", "hunks", "model-switched"] as const;

export function chatHtml(opts: { nonce: string; cspSource: string; cssUri: string; uiUri: string; hostUri: string; timeFormat?: { locale?: string; hour12?: boolean } }): string {
  const { nonce, cspSource } = opts;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${cspSource} data:; font-src ${cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${opts.cssUri}">
</head><body><div id="app" data-ext-version="${VERSION}" data-time-format="${JSON.stringify(opts.timeFormat ?? {}).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}" style="display:flex;flex-direction:column;height:100vh"></div>
<script nonce="${nonce}" src="${opts.uiUri}"></script>
<script nonce="${nonce}" src="${opts.hostUri}"></script>
</body></html>`;
}

export function newNonce(): string {
  return randomBytes(16).toString("hex");
}
