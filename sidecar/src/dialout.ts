/**
 * Relay dial-out (G5): sidecar connects outbound, LAN-first, falling back to
 * the public relay URL (with the relay key, sent as the x-climber-key header so it never shows
 * up in URLs or access logs). Exponential backoff capped at 30 s, retrying indefinitely while
 * the sidecar runs. Uses the global WebSocket client (Node's accepts request headers).
 */
export interface DialOutOptions {
  lanUrl: string;
  fallbackUrl?: string;
  /** Request headers per URL (the relay key). */
  lanHeaders?: Record<string, string>;
  fallbackHeaders?: Record<string, string>;
  maxBackoffMs?: number;
}

export interface DialHandlers {
  onOpen?: (ws: WebSocket, url: string) => void;
  onMessage: (text: string, ws: WebSocket) => void;
  onClose?: (ws: WebSocket, code: number, reason: string) => void;
}

export function nextBackoff(attempt: number, capMs = 30_000): number {
  return Math.min(capMs, 1_000 * 2 ** attempt);
}

export class DialOut {
  private attempt = 0;
  private stopped = false;
  private current: WebSocket | null = null;

  constructor(private readonly opts: DialOutOptions) {}

  stop(): void { this.stopped = true; try { this.current?.close(); } catch { /* closed */ } }

  private async session(url: string, h: DialHandlers, headers?: Record<string, string>): Promise<void> {
    // Node's WebSocket takes request headers in its init object (not in the browser API types).
    const ws = headers ? new WebSocket(url, { headers } as unknown as string[]) : new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (e) => reject(e), { once: true });
    });
    const openedAt = Date.now();
    this.current = ws;
    ws.addEventListener("message", (e) => h.onMessage(String(e.data), ws));
    h.onOpen?.(ws, url);
    const closed = await new Promise<{ code: number; reason: string }>((resolve) => ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason }), { once: true }));
    this.current = null;
    // Only a connection that held for a while resets the backoff, so two sidecars
    // replacing each other on the relay don't reconnect in a tight loop.
    if (Date.now() - openedAt > 30_000) this.attempt = 0;
    h.onClose?.(ws, closed.code, closed.reason);
  }

  /** Try LAN, fall back to the public URL; retry with backoff until stopped. */
  async run(h: DialHandlers): Promise<void> {
    while (!this.stopped) {
      try {
        await this.session(this.opts.lanUrl, h, this.opts.lanHeaders);
      } catch {
        if (this.opts.fallbackUrl && !this.stopped) {
          try { await this.session(this.opts.fallbackUrl, h, this.opts.fallbackHeaders); continue; } catch { /* backoff */ }
        }
      }
      if (!this.stopped) await new Promise((r) => setTimeout(r, nextBackoff(this.attempt++, this.opts.maxBackoffMs)));
    }
  }
}
