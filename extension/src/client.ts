import { connect, type Socket } from "node:net";
import { spawn, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "./version.js";

export const PIPE = process.env.CLIMBER_PIPE || (process.platform === "win32" ? "\\\\.\\pipe\\climber-sidecar" : join(homedir(), ".climber", "sidecar.sock"));
export const DATA_DIR = process.env.CLIMBER_DATA_DIR || join(homedir(), ".climber", "sidecar");
export const LOG_FILE = join(DATA_DIR, "sidecar.log");

export interface SidecarConfig {
  sidecarDir: string;
  nodePath: string;
  env: Record<string, string>;
  workspaces: string[];
}

type EventHandler = (sessionId: string, ev: any) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wire protocol (keep in sync with sidecar/src/protocol.ts). */
export const PROTOCOL = 3;

/**
 * A build for people: "0.5.0+20261225.1553-a73e97" (built at that UTC time, from that content).
 * Builds are "<ms timestamp>-<hash>"; others ("dev", "test") are shown as they are.
 */
export function versionLabel(version: string, build: string | undefined): string {
  const m = /^(\d{10,})-([0-9a-f]+)$/.exec(build ?? "");
  if (!m) return build ? `${version}+${build}` : version;
  const t = new Date(Number(m[1])).toISOString();
  return `${version}+${t.slice(0, 10).replace(/-/g, "")}.${t.slice(11, 16).replace(":", "")}-${m[2].slice(0, 6)}`;
}

/** Builds are "<timestamp>-<hash>"; restart only a sidecar older than ours. */
export function isOlder(running: string, want: string): boolean {
  if (running === want || want === "dev") return false;
  const ts = (b: string) => { const m = /^(\d{10,})-/.exec(b); return m ? Number(m[1]) : NaN; };
  const a = ts(running), b = ts(want);
  if (Number.isNaN(a)) return true; // unknown/legacy build
  return Number.isNaN(b) ? false : a < b;
}

/**
 * Connection to the shared local sidecar (spec: the extension connects to a
 * running sidecar or launches one). Detects a stale build and restarts it;
 * after two failed restarts it stops and asks the user (spec).
 */
export class SidecarClient {
  private socket: Socket | null = null;
  private buf = "";
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private seq = 0;
  private connecting: Promise<void> | null = null;
  private restartFailures = 0;
  private closedByUs = false;
  onEvent: EventHandler = () => {};
  onModel: (model: any) => void = () => {};
  onConnection: (ok: boolean, info?: { model?: any; error?: string; relayProblem?: string | null }) => void = () => {};
  model: any = null;

  constructor(private readonly cfg: () => SidecarConfig, private readonly log: (s: string) => void) {}

  get connected(): boolean { return !!this.socket && !this.socket.destroyed; }

  /** The build of the sidecar this extension ships, and the one running (they differ until it is replaced). */
  get bundledBuild(): string { return this.build(); }
  runningBuild: string | null = null;

  private build(): string {
    const f = join(this.cfg().sidecarDir, "build.json");
    try { return JSON.parse(readFileSync(f, "utf8")).build; } catch { return "dev"; }
  }

  ensure(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (!this.connecting) {
      this.connecting = this.doEnsure().finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }

  private async doEnsure(): Promise<void> {
    const want = this.build();
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!(await this.tryConnect())) {
        this.spawnSidecar(want);
        let ok = false;
        for (let i = 0; i < 50 && !ok; i++) { await sleep(200); ok = await this.tryConnect(); }
        if (!ok) { this.restartFailures++; if (this.restartFailures >= 2) throw new Error(`the sidecar did not start (see ${LOG_FILE})`); continue; }
      }
      const init = await this.call<any>("initialize", { clientVersion: VERSION, protocol: PROTOCOL, kind: "vscode", workspaces: this.cfg().workspaces });
      this.runningBuild = typeof init.build === "string" ? init.build : null;
      if (isOlder(init.build, want)) {
        // Never interrupt a working agent for an update: use the running sidecar and replace it
        // once no session is busy (a window opened mid-task would otherwise pause that task).
        const busy = await this.call<any>("session/list", {}).then((r) => (r.sessions ?? []).some((x: any) => x.busy)).catch(() => false);
        if (busy) {
          this.log(`sidecar build ${init.build} is older than ${want}, but an agent is working; replacing it once it is idle`);
          this.replaceWhenIdle(want);
          this.restartFailures = 0;
          this.model = init.model;
          this.onConnection(true, { model: init.model, relayProblem: init.relayProblem });
          return;
        }
        this.log(`sidecar build ${init.build} is stale (want ${want}); restarting it`);
        await this.call("sidecar/shutdown", {}).catch(() => {});
        this.drop();
        for (let i = 0; i < 25 && (await this.tryConnect(true)); i++) await sleep(200);
        this.restartFailures++;
        if (this.restartFailures > 2) throw new Error("the old sidecar would not stop; run \"Climber: Restart Sidecar\"");
        continue;
      }
      this.restartFailures = 0;
      this.model = init.model;
      this.onConnection(true, { model: init.model, relayProblem: init.relayProblem });
      return;
    }
    throw new Error("could not connect to the sidecar");
  }

  /** Connect to the pipe; with probeOnly, close again and just report whether it answered. */
  private tryConnect(probeOnly = false): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = connect(PIPE);
      sock.once("connect", () => {
        if (probeOnly) { sock.destroy(); resolve(true); return; }
        this.attach(sock);
        resolve(true);
      });
      sock.once("error", () => resolve(false));
    });
  }

  private attach(sock: Socket): void {
    this.socket = sock;
    this.buf = "";
    this.closedByUs = false;
    sock.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
        } else if (msg.method === "model" && msg.params) {
          this.model = msg.params.model;
          this.onModel(this.model);
        } else if (msg.method === "event" && msg.params) {
          const { sessionId, ...ev } = msg.params;
          this.onEvent(sessionId, ev);
        }
      }
    });
    const onClose = () => {
      if (this.socket !== sock) return;
      this.socket = null;
      for (const p of this.pending.values()) p.reject(new Error("sidecar connection closed"));
      this.pending.clear();
      if (!this.closedByUs) {
        this.onConnection(false, { error: "sidecar connection lost" });
        // Reconnect (starts a new sidecar if needed); panels resync on success.
        setTimeout(() => this.reconnect(), 500);
      }
    };
    sock.on("close", onClose);
    sock.on("error", onClose);
  }

  private drop(): void {
    this.closedByUs = true;
    this.socket?.destroy();
    this.socket = null;
  }

  private spawnSidecar(build: string): void {
    const cfg = this.cfg();
    const entry = resolve(cfg.sidecarDir, "index.js");
    if (!existsSync(entry)) throw new Error(`sidecar not found at ${entry}`);
    mkdirSync(DATA_DIR, { recursive: true });
    const out = openSync(LOG_FILE, "a");
    const env: NodeJS.ProcessEnv = { ...process.env, ...cfg.env, CLIMBER_BUILD: build };
    const opts: SpawnOptions = { detached: true, windowsHide: true, stdio: ["ignore", out, out], env, cwd: DATA_DIR };
    const tryNode = cfg.nodePath || "node";
    this.log(`starting sidecar: ${tryNode} ${entry}`);
    let child = spawn(tryNode, [entry], opts);
    child.on("error", () => {
      // No node on PATH: run the sidecar on VS Code's own runtime.
      this.log("node not found; using VS Code's runtime for the sidecar");
      child = spawn(process.execPath, [entry], { ...opts, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } });
      child.unref();
    });
    child.unref();
  }

  private retryTimer: NodeJS.Timeout | null = null;
  /**
   * Reconnect after a lost connection, and keep trying every 15 s if that fails (e.g. another
   * window starts the sidecar a moment later, or this window's own copy could not start one):
   * never give up silently while the window is open.
   */
  private reconnect(): void {
    this.ensure().then(
      () => { if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; } },
      (e) => {
        this.onConnection(false, { error: String(e.message ?? e) });
        if (!this.retryTimer && !this.closedByUs) this.retryTimer = setTimeout(() => { this.retryTimer = null; this.reconnect(); }, 15_000);
      },
    );
  }

  private idleWatch: NodeJS.Timeout | null = null;
  /** Poll until no agent is working, then restart onto the newer build. */
  private replaceWhenIdle(want: string): void {
    if (this.idleWatch) return;
    this.idleWatch = setInterval(async () => {
      if (!this.connected) return;
      const r = await this.call<any>("session/list", {}).catch(() => null);
      if (!r || (r.sessions ?? []).some((x: any) => x.busy)) return;
      const ping = await this.call<any>("ping", {}).catch(() => null);
      if (this.idleWatch) { clearInterval(this.idleWatch); this.idleWatch = null; }
      if (ping && !isOlder(ping.build, want)) return; // someone else already updated it
      this.log("agents are idle; restarting the sidecar onto the newer build");
      await this.restart().catch((e) => this.log(`restart failed: ${e.message ?? e}`));
    }, 15_000);
  }

  async restart(): Promise<void> {
    if (this.connected) { await this.call("sidecar/shutdown", {}).catch(() => {}); this.drop(); }
    for (let i = 0; i < 25 && (await this.tryConnect(true)); i++) await sleep(200);
    this.restartFailures = 0;
    await this.ensure();
  }

  async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.connected && method !== "initialize") await this.ensure();
    const sock = this.socket;
    if (!sock) throw new Error("sidecar not connected");
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      sock.write(JSON.stringify({ id, method, params: params ?? {} }) + "\n");
    });
  }

  dispose(): void {
    if (this.idleWatch) { clearInterval(this.idleWatch); this.idleWatch = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.drop();
  }
}
