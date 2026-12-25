import type { WebSocket } from "ws";
import { FrameAssembler, sendFramed } from "./frames.js";

/**
 * Relay bridge between devices and laptop sidecars.
 * - Sidecars dial out (trusted channel). Several may be connected; requests are
 *   routed to the sidecar that owns the session, list requests are fanned out
 *   and merged, everything else goes to the first sidecar that accepts it.
 * - Session events are broadcast to every device (each shows the session it has open).
 * - Sidecars also call relay services over the same socket (`api`).
 * - Devices are bound to a paired device; revoking the device closes them at once.
 */
/** `frames`: the sidecar takes long messages in frames (frames.ts); it says so when it connects. */
interface SidecarConn { ws: WebSocket; id: string; host: string; protocol?: number; frames: boolean; assembler: FrameAssembler; }
interface PhoneConn { ws: WebSocket; deviceId: string; }
interface Pending { phoneId: string; method: string; waiting: number; results: { result?: any; error?: string }[]; done: boolean; }

export type SidecarApi = (method: string, params: Record<string, any>) => Promise<unknown>;

const MERGE_LISTS: Record<string, string> = { "session/list": "sessions", "workspaces/list": "workspaces" };

export class Bridge {
  private readonly sidecars = new Map<WebSocket, SidecarConn>();
  private readonly phones = new Map<string, PhoneConn>();
  private readonly pending = new Map<string, Pending>();
  private readonly owner = new Map<string, WebSocket>();
  /** Sessions whose agent is working (from status events), per sidecar. */
  private readonly busy = new Map<string, WebSocket>();
  /** Relay services the sidecar may call over its socket. */
  api: SidecarApi = async (m) => { throw new Error(`no relay api for ${m}`); };
  /** The few requests the relay answers for a device itself (the relay config), even with no laptop online. */
  deviceApi: ((method: string, params: Record<string, any>, deviceId: string) => Promise<unknown>) | null = null;
  /** Hook for session events (Web Push on approvals). */
  onEvent: (sessionId: string, event: any) => void = () => {};

  /** Sessions working right now, across all sidecars (model switches wait for 0). */
  busyCount(): number { return this.busy.size; }

  get sidecarOnline(): boolean { return [...this.sidecars.keys()].some((ws) => ws.readyState === 1); }

  /** Lowest protocol among connected sidecars (devices warn when the laptop is older than they are). */
  get sidecarProtocol(): number | null {
    const ps = [...this.sidecars.entries()].filter(([ws]) => ws.readyState === 1).map(([, c]) => c.protocol ?? 2);
    return ps.length ? Math.min(...ps) : null;
  }

  attachSidecar(ws: WebSocket, hello: { id?: string; host?: string; protocol?: number; features?: string[] } = {}): void {
    const conn: SidecarConn = {
      ws, id: hello.id ?? `sc-${Math.random().toString(36).slice(2, 8)}`, host: hello.host ?? "", protocol: hello.protocol,
      frames: !!hello.features?.includes("frames"), assembler: new FrameAssembler(),
    };
    // Same sidecar reconnecting: drop its stale socket.
    for (const [other, c] of this.sidecars) if (c.id === conn.id && other !== ws) { this.sidecars.delete(other); try { other.close(); } catch { /* gone */ } }
    const wasOnline = this.sidecarOnline;
    this.sidecars.set(ws, conn);
    ws.on("message", (data) => this.onSidecarMessage(ws, data.toString()));
    ws.on("close", () => {
      if (!this.sidecars.delete(ws)) return;
      for (const [sid, o] of this.owner) if (o === ws) this.owner.delete(sid);
      for (const [sid, o] of this.busy) if (o === ws) this.busy.delete(sid);
      for (const [rid, p] of this.pending) this.settle(rid, p, { error: "the laptop disconnected" }, true);
      if (!this.sidecarOnline) this.broadcast({ type: "sidecar", online: false });
    });
    if (!wasOnline) this.broadcast({ type: "sidecar", online: true, protocol: this.sidecarProtocol });
  }

  detachSidecar(): void { for (const ws of this.sidecars.keys()) ws.close(); }

  attachPhone(phoneId: string, ws: WebSocket, deviceId = ""): void {
    this.phones.set(phoneId, { ws, deviceId });
    ws.on("close", () => this.phones.delete(phoneId));
    ws.send(JSON.stringify({ type: "sidecar", online: this.sidecarOnline, protocol: this.sidecarProtocol }));
  }

  /** Close every socket of a revoked device immediately. */
  disconnectDevice(deviceId: string): number {
    let n = 0;
    for (const [id, p] of this.phones) if (p.deviceId === deviceId) { try { p.ws.close(4401, "device revoked"); } catch { /* gone */ } this.phones.delete(id); n++; }
    return n;
  }

  /** Push a notification to the connected sidecars (e.g. model switched). */
  notifySidecar(type: string, payload: Record<string, unknown>): void {
    for (const ws of this.sidecars.keys()) this.toSidecar(ws, { type, ...payload });
  }

  /** To a sidecar: long messages in frames when it takes them. */
  private toSidecar(ws: WebSocket, message: unknown): void {
    if (ws.readyState !== 1) return;
    sendFramed(ws, message, !!this.sidecars.get(ws)?.frames);
  }

  private broadcast(obj: unknown): void {
    const text = JSON.stringify(obj);
    for (const p of this.phones.values()) if (p.ws.readyState === 1) p.ws.send(text);
  }

  /** Handle a message from a device: forward to the right sidecar(s). */
  onPhoneMessage(phoneId: string, raw: string): void {
    let msg: { type?: string; requestId?: string; method?: string; params?: Record<string, any> };
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type !== "phone-request" || !msg.requestId || !msg.method) return;
    const phone = this.phones.get(phoneId);
    if (this.deviceApi && msg.params?.which === "relay" && /^config\/(get|check|set)$/.test(msg.method)) {
      const reply = (r: { result?: unknown; error?: string }) => { if (phone?.ws.readyState === 1) phone.ws.send(JSON.stringify({ type: "phone-result", requestId: msg.requestId, ...r })); };
      Promise.resolve().then(() => this.deviceApi!(msg.method!, msg.params ?? {}, phone?.deviceId ?? "")).then(
        (result) => reply({ result }),
        (err) => reply({ error: err instanceof Error ? err.message : String(err) }),
      );
      return;
    }
    const open = [...this.sidecars.keys()].filter((ws) => ws.readyState === 1);
    if (!open.length) {
      phone?.ws.send(JSON.stringify({ type: "phone-result", requestId: msg.requestId, error: "the laptop is offline (is VS Code open?)" }));
      return;
    }
    const sid = msg.params?.sessionId;
    const owner = typeof sid === "string" ? this.owner.get(sid) : undefined;
    const targets = owner && owner.readyState === 1 ? [owner] : open;
    this.pending.set(msg.requestId, { phoneId, method: msg.method, waiting: targets.length, results: [], done: false });
    for (const ws of targets) this.toSidecar(ws, { type: "forward", requestId: msg.requestId, method: msg.method, params: msg.params ?? {} });
  }

  private onSidecarMessage(ws: WebSocket, raw: string): void {
    let msg: { type?: string; requestId?: string; result?: any; error?: string; sessionId?: string; event?: any; method?: string; params?: any; id?: string; host?: string };
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === "frames") {
      // A long message in frames: handled once it is complete.
      const whole = this.sidecars.get(ws)?.assembler.add(msg as any);
      if (whole) this.onSidecarMessage(ws, whole);
      return;
    }
    if (msg.type === "hello") {
      const c = this.sidecars.get(ws);
      if (c) { c.id = String(msg.id ?? c.id); c.host = String(msg.host ?? ""); }
      return;
    }
    if (msg.type === "event" && msg.sessionId) {
      this.owner.set(msg.sessionId, ws);
      if (msg.event?.type === "status") { if (msg.event.status?.busy) this.busy.set(msg.sessionId, ws); else this.busy.delete(msg.sessionId); }
      this.broadcast({ type: "event", sessionId: msg.sessionId, event: msg.event });
      try { this.onEvent(msg.sessionId, msg.event); } catch { /* push errors are not fatal */ }
      return;
    }
    if (msg.type === "api" && msg.requestId && msg.method) {
      this.api(msg.method, msg.params ?? {}).then(
        (result) => this.toSidecar(ws, { type: "api-result", requestId: msg.requestId, result }),
        (err) => this.toSidecar(ws, { type: "api-result", requestId: msg.requestId, error: err instanceof Error ? err.message : String(err) }),
      );
      return;
    }
    if (msg.type !== "forward-result" || !msg.requestId) return;
    const p = this.pending.get(msg.requestId);
    if (!p) return;
    // Learn session ownership from results.
    const sid = msg.result?.session?.id;
    if (typeof sid === "string") this.owner.set(sid, ws);
    if (Array.isArray(msg.result?.sessions)) for (const s of msg.result.sessions) if (s?.id) this.owner.set(s.id, ws);
    this.settle(msg.requestId, p, { result: msg.result, error: msg.error });
  }

  private settle(requestId: string, p: Pending, r: { result?: any; error?: string }, final = false): void {
    if (p.done) return;
    p.results.push(r);
    p.waiting--;
    const merged = MERGE_LISTS[p.method];
    const success = !r.error && !(r.result && r.result.ok === false);
    let reply: { result?: any; error?: string } | null = null;
    if (!merged && success) reply = r;                 // first sidecar that accepted it
    else if (p.waiting <= 0 || final) {
      if (merged) {
        const ok = p.results.filter((x) => !x.error);
        reply = ok.length ? { result: { [merged]: ok.flatMap((x) => x.result?.[merged] ?? []) } } : p.results[0];
      } else reply = p.results.find((x) => !x.error) ?? p.results[0];
    }
    if (!reply) return;
    p.done = true;
    this.pending.delete(requestId);
    this.phones.get(p.phoneId)?.ws.send(JSON.stringify({ type: "phone-result", requestId, result: reply.result, error: reply.error }));
  }
}
