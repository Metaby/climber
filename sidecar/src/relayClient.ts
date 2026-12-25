import { FrameAssembler, sendFramed } from "./frames.js";

/** What this sidecar takes on the dial-out socket (sent as x-climber-features). */
export const SIDECAR_FEATURES = ["frames"];

/**
 * Link from the sidecar to the workstation relay. Calls go over the dial-out
 * WebSocket when it is up (works through the public fallback too), otherwise
 * over POST /api on the LAN.
 */
export class RelayClient {
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** What the relay offers on this connection (its relay-hello); null until it said so. */
  private offered: Set<string> | null = null;
  private waiting: ((f: Set<string>) => void)[] = [];
  private connectedHandlers: (() => void)[] = [];
  private assembler = new FrameAssembler();

  constructor(private readonly httpUrl: string | null) {}

  get connected(): boolean { return !!this.ws && this.ws.readyState === 1; }

  attach(ws: WebSocket | null): void {
    this.ws = ws;
    this.offered = null;
    this.assembler = new FrameAssembler();
    if (!ws) {
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("relay disconnected")); this.pending.delete(id); }
      this.settleFeatures(new Set());
    }
  }

  /** The relay's hello on this connection: what it offers (relays up to 0.4 name nothing). */
  setFeatures(features: unknown): void {
    this.settleFeatures(new Set(Array.isArray(features) ? features.map(String) : []));
    if (this.connected) for (const h of this.connectedHandlers) { try { h(); } catch { /* handler's problem */ } }
  }

  private settleFeatures(f: Set<string>): void {
    if (this.ws) this.offered = f;
    for (const w of this.waiting.splice(0)) w(f);
  }

  /** Called once the relay has said what it offers on a new connection. */
  onReady(handler: () => void): void { this.connectedHandlers.push(handler); }

  /** Whether the relay offers this on the current connection (false while not known). */
  has(feature: string): boolean { return this.connected && !!this.offered?.has(feature); }

  /** What the relay offers, waiting briefly for its hello on a new connection. */
  async features(timeoutMs = 5000): Promise<Set<string>> {
    if (!this.connected) return new Set();
    if (this.offered) return this.offered;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.waiting = this.waiting.filter((w) => w !== done); resolve(new Set()); }, timeoutMs);
      const done = (f: Set<string>) => { clearTimeout(t); resolve(f); };
      this.waiting.push(done);
    });
  }

  /** Send on the dial-out socket: a long message in frames when the relay takes them. */
  send(message: unknown): void {
    if (!this.ws || this.ws.readyState !== 1) throw new Error("relay disconnected");
    sendFramed(this.ws, message, !!this.offered?.has("frames"));
  }

  /**
   * A message from the dial-out socket: frames are put back together, the relay's hello and
   * results of calls are handled here. Returns any other message for the caller, else null.
   */
  receive(text: string): Record<string, any> | null {
    let msg: Record<string, any>;
    try { msg = JSON.parse(text); } catch { return null; }
    if (msg.type === "frames") {
      const whole = this.assembler.add(msg);
      if (whole === null) return null;
      try { msg = JSON.parse(whole); } catch { return null; }
    }
    if (msg.type === "relay-hello") { this.setFeatures(msg.features); return null; }
    if (this.handleMessage(msg)) return null;
    return msg;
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
        try { this.send({ type: "api", requestId, method, params }); }
        catch (e) { clearTimeout(timer); this.pending.delete(requestId); reject(e as Error); }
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
