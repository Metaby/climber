/**
 * Link from the sidecar to the workstation relay. Calls go over the dial-out
 * WebSocket when it is up (works through the public fallback too), otherwise
 * over POST /api on the LAN.
 */
export class RelayClient {
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  constructor(private readonly httpUrl: string | null) {}

  get connected(): boolean { return !!this.ws && this.ws.readyState === 1; }

  attach(ws: WebSocket | null): void {
    this.ws = ws;
    if (!ws) for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("relay disconnected")); this.pending.delete(id); }
  }

  /** Feed `api-result` messages from the dial-out socket. Returns true if handled. */
  handleMessage(msg: { type?: string; requestId?: string; result?: unknown; error?: string }): boolean {
    if (msg.type !== "api-result" || !msg.requestId) return false;
    const p = this.pending.get(msg.requestId);
    if (!p) return true;
    this.pending.delete(msg.requestId);
    clearTimeout(p.timer);
    msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result);
    return true;
  }

  async call<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
    if (this.connected) {
      const requestId = `api-${Date.now().toString(36)}-${++this.seq}`;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(`relay ${method} timed out`)); }, timeoutMs);
        this.pending.set(requestId, { resolve, reject, timer });
        this.ws!.send(JSON.stringify({ type: "api", requestId, method, params }));
      });
    }
    if (!this.httpUrl) throw new Error("relay not configured");
    const res = await fetch(`${this.httpUrl.replace(/\/$/, "")}/api`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json().catch(() => ({}))) as { result?: T; error?: string };
    if (!res.ok || body.error) throw new Error(body.error ?? `relay ${method}: ${res.status}`);
    return body.result as T;
  }

  getMemory(): Promise<{ content: string }> { return this.call("memory/get"); }
  setMemory(content: string): Promise<{ ok: boolean }> { return this.call("memory/set", { content }); }
  registerSession(s: { id: string; workspaceId: string; title: string; workspaceRoot?: string }): Promise<{ ok: boolean }> { return this.call("sessions/register", s); }
  appendJournal(sessionId: string, entry: unknown): Promise<{ ok: boolean }> { return this.call("journal/append", { sessionId, entry }); }
  audit(kind: string, detail: string): Promise<{ ok: boolean }> { return this.call("audit/append", { kind, detail }); }
}
