// Relay (workstation): device PWA + phone/sidecar bridge + store + MCP gateway.
//
// Trust model
// - Sidecars: /dial-ws from the LAN, or with the relay key (?key=) when they
//   come through the public endpoint. Everything a sidecar needs from the relay
//   goes over that socket (`api` messages). POST /api offers the same on the LAN.
// - Devices: must be paired (QR from VS Code -> one-time token -> device secret).
//   /phone-ws?device=<secret>; history and push endpoints need the secret too.
//   Revoking a device closes its sockets immediately.
// - Static PWA files, /vapid and /pair/redeem are public (the token is the secret).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer } from "ws";
import { VERSION } from "./version.js";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { basename, join, normalize, extname } from "node:path";
import { generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { RelayStore, type HistorySync } from "./store.js";
import { PairingManager } from "./pairing.js";
import { Gateway } from "./gateway.js";
import { loadRelayConfig, relayConfigPath, type RelayConfig } from "./config.js";
import { checkRelayConfigText, readConfigText, writeConfigText } from "./configFile.js";
import { McpRegistry } from "./mcp.js";
import { Bridge } from "./bridge.js";
import { sendPush } from "./push.js";
import { MIN_PROTOCOL, PROTOCOL } from "./protocol.js";

export interface RelayDeps {
  store: RelayStore;
  pairing: PairingManager;
  gateway: Gateway;
  mcp: McpRegistry;
  /** Public base URL the device opens (pairing links); from the config. */
  publicUrl?: string;
  /** Treat this address as LAN too (tests). */
  trustLoopback?: boolean;
  /** The config file (/config-relay edits it) and the config the relay started with. */
  configFile?: string;
  config?: RelayConfig;
  /** Largest WebSocket message taken in (default 50 MB; tests set less). */
  maxPayload?: number;
}

/** What this relay offers a sidecar (relay-hello): long messages in frames, history as rows. */
export const RELAY_FEATURES = ["frames", "history-sync"];

/** A history/sync request, checked: every row must be JSON, since the relay puts the chat together from them. */
function historySync(p: Record<string, any>): HistorySync {
  const str = (v: unknown, what: string) => { if (typeof v !== "string") throw new Error(`history/sync: ${what} must be a string`); return v; };
  const jsonText = (v: unknown, what: string) => { const s = str(v, what); JSON.parse(s); return s; };
  const id = str(p.id, "id");
  const m = p.meta ?? {};
  const out: HistorySync = { id, meta: { title: String(m.title ?? ""), workspaceRoot: String(m.workspaceRoot ?? ""), archived: Boolean(m.archived) } };
  if (p.state !== undefined) {
    out.state = jsonText(p.state, "state");
    if (!out.state.trim().startsWith("{")) throw new Error("history/sync: state must be a JSON object");
  }
  if (p.remove !== undefined) out.remove = (Array.isArray(p.remove) ? p.remove : []).map((x: unknown) => str(x, "remove[]"));
  if (p.upsert !== undefined) {
    out.upsert = (Array.isArray(p.upsert) ? p.upsert : []).map((r: any) => {
      if (!Number.isInteger(r?.seq)) throw new Error("history/sync: upsert[].seq must be an integer");
      return { id: str(r.id, "upsert[].id"), seq: r.seq, data: jsonText(r.data, "upsert[].data"), image: typeof r.image === "string" ? r.image : null };
    });
  }
  if (p.messagesFrom !== undefined) {
    if (!Number.isInteger(p.messagesFrom) || p.messagesFrom < 0) throw new Error("history/sync: messagesFrom must be a whole number");
    out.messagesFrom = p.messagesFrom;
    out.messages = (Array.isArray(p.messages) ? p.messages : []).map((x: unknown) => jsonText(x, "messages[]"));
  }
  if (p.final === true) { out.final = true; out.syncHash = str(p.syncHash, "syncHash"); }
  return out;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 20_000_000): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) throw new Error("body too large"); chunks.push(c as Buffer); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

/** Private network addresses. The public tunnel arrives as loopback, so loopback is NOT LAN. */
export function isLanAddress(addr: string | undefined): boolean {
  const a = (addr ?? "").replace(/^::ffff:/, "");
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) || /^f[cd][0-9a-f]{2}:/i.test(a);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function vapidKeys(store: RelayStore): { privateKeyPem: string; publicKey: string } {
  const raw = store.ensureMeta("vapid", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");
    return JSON.stringify({ privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), publicKey: pub });
  });
  return JSON.parse(raw);
}

export function createRelayServer(deps: RelayDeps): ReturnType<typeof createServer> & { bridge: Bridge } {
  const { store } = deps;
  const sidecarKey = store.ensureMeta("sidecar_key", () => randomBytes(32).toString("hex"));
  let publicUrl = deps.publicUrl ?? process.env.CLIMBER_PUBLIC_URL ?? "";
  const bridge = new Bridge();
  deps.gateway.busy = () => bridge.busyCount();
  deps.gateway.onSwitched = (name) => { store.audit("model-switched", name); bridge.notifySidecar("model-switched", { name }); };
  const lan = (req: IncomingMessage) => isLanAddress(req.socket.remoteAddress) || (!!deps.trustLoopback && /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress ?? ""));
  const deviceFrom = (req: IncomingMessage, url: URL) => {
    const secret = String(req.headers["x-climber-device"] ?? url.searchParams.get("device") ?? "");
    const d = store.deviceBySecret(secret);
    if (d) store.touchDevice(d.id);
    return d;
  };

  /**
   * Push to every subscribed device. `silent` pushes (closing a notification) skip Apple's
   * push service: iOS revokes subscriptions whose pushes show nothing; there the app closes
   * notifications itself when it is opened.
   */
  async function pushAll(payload: Record<string, unknown>, opts: { ttl?: number; silent?: boolean } = {}): Promise<number> {
    const keys = vapidKeys(store);
    let sent = 0;
    const subs = store.pushSubscriptions().filter((s) => !(opts.silent && /\.push\.apple\.com\//i.test(String(s.endpoint))));
    await Promise.allSettled(subs.map(async (s) => {
      try { await sendPush(s, payload, { ...keys, subject: process.env.CLIMBER_VAPID_SUBJECT ?? "mailto:climber@localhost" }, fetch, opts.ttl); sent++; }
      catch (e) { if (/\b(404|410)\b/.test(String(e))) store.removePushSubscription(s.endpoint); }
    }));
    return sent;
  }

  // The relay config, edited from Climber (/config-relay, the agent's edit_config): checked before
  // it is saved; engines, the switch hook, the side model and MCP servers then apply live, once no
  // chat is working (a turn in progress keeps the tools it started with). Port and data file need
  // a restart of the relay.
  let pendingConfig: RelayConfig | null = null;
  let applyTimer: NodeJS.Timeout | null = null;
  const applyConfig = (cfg: RelayConfig) => {
    deps.gateway.reconfigure(cfg.models);
    deps.mcp.reconfigure(cfg.mcp);
    publicUrl = cfg.publicUrl ?? process.env.CLIMBER_PUBLIC_URL ?? "";
    store.audit("relay-config-applied", `${cfg.models.engines.length} engine(s), ${cfg.mcp.length} MCP server(s)`);
    bridge.notifySidecar("relay-config-changed", {});
  };
  const applyWhenIdle = () => {
    if (applyTimer) return;
    applyTimer = setInterval(() => {
      if (bridge.busyCount() || !pendingConfig) return;
      const cfg = pendingConfig; pendingConfig = null;
      clearInterval(applyTimer!); applyTimer = null;
      applyConfig(cfg);
    }, 3000);
    applyTimer.unref();
  };
  async function configApi(method: string, p: Record<string, any>, by: string): Promise<unknown> {
    const file = deps.configFile;
    if (!file) throw new Error("this relay was started without a config file");
    if (method === "config/get") { const r = readConfigText(file); return { which: "relay", path: file, ...r }; }
    const text = String(p.text ?? "");
    const cfg = checkRelayConfigText(text);
    if (method === "config/check") return { ok: true };
    const w = writeConfigText(file, text, typeof p.baseHash === "string" && p.baseHash ? p.baseHash : undefined);
    store.audit("relay-config-edit", `by ${by}${w.backup ? ` (backup ${basename(w.backup)})` : ""}`);
    const started = deps.config;
    const restart = started ? [cfg.port !== started.port ? "port" : "", cfg.dataFile !== started.dataFile ? "dataFile" : ""].filter(Boolean) : [];
    const busy = bridge.busyCount();
    if (busy) { pendingConfig = cfg; applyWhenIdle(); } else { pendingConfig = null; applyConfig(cfg); }
    const note = [
      busy ? `Saved on the workstation. It applies once no chat is working (${busy} working now).` : "Saved on the workstation and applied.",
      restart.length ? `${restart.join(" and ")} only change${restart.length > 1 ? "" : "s"} when the relay restarts.` : "",
      w.backup ? `The previous version is kept as ${basename(w.backup)}.` : "",
    ].filter(Boolean).join(" ");
    return { ok: true, which: "relay", hash: w.hash, backup: w.backup ? basename(w.backup) : null, applied: busy ? "when-idle" : "now", restartNeeded: restart, note };
  }
  const CONFIG_METHODS = new Set(["config/get", "config/check", "config/set"]);
  // Paired devices edit the relay config directly (it works while the laptop is offline).
  bridge.deviceApi = (method, p, deviceId) => {
    if (!CONFIG_METHODS.has(method)) throw new Error(`unknown device api ${method}`);
    const name = store.devices().find((d: any) => d.id === deviceId)?.name ?? deviceId;
    return configApi(method, p, `device ${name}`);
  };

  /** Relay services for sidecars (over the dial-out socket, or POST /api on the LAN). */
  bridge.api = async (method, p) => {
    switch (method) {
      case "relay/key": return { key: sidecarKey };
      case "relay/version": return { version: VERSION, protocol: PROTOCOL };
      case "sessions/register": store.upsertSession(String(p.id), String(p.workspaceId ?? ""), String(p.title ?? ""), String(p.workspaceRoot ?? "")); return { ok: true };
      // Session history: sidecars from 0.5 send only new or changed rows (history/digest, history/sync)
      // and each picture once (history/blob/*); older ones send the whole chat (history/put).
      case "history/put": store.putHistory(String(p.id), String(p.data), { title: String(p.title ?? ""), workspaceRoot: String(p.workspaceRoot ?? ""), archived: Boolean(p.archived) }); return { ok: true };
      case "history/list": return { sessions: store.listHistory() };
      case "history/get": return { data: store.getHistory(String(p.id)) };
      case "history/digest": return store.historyDigest(String(p.id));
      case "history/sync": store.syncHistory(historySync(p)); return { ok: true };
      case "history/blobs/missing": return { missing: store.missingBlobs(Array.isArray(p.hashes) ? p.hashes.map(String) : []) };
      case "history/blob/put": store.putBlob(String(p.hash), String(p.mime ?? "application/octet-stream"), Buffer.from(String(p.data ?? ""), "base64")); return { ok: true };
      case "history/blob/get": {
        const b = store.getBlob(String(p.hash));
        return b ? { mime: b.mime, data: b.data.toString("base64") } : { missing: true };
      }
      case "history/delete": store.deleteHistory(String(p.id)); store.audit("session-deleted", String(p.id)); return { ok: true };
      case "memory/get": return { content: store.getMemory() };
      case "memory/set": store.setMemory(String(p.content ?? "")); store.audit("memory-edit", `${String(p.content ?? "").length} chars`); return { ok: true };
      case "journal/append": store.appendJournal(String(p.sessionId ?? ""), p.entry ?? {}); return { ok: true };
      case "audit/append": store.audit(String(p.kind ?? "event"), String(p.detail ?? "")); return { ok: true };
      case "audit/list": return { entries: store.auditLog(Number(p.limit) || 500) };
      case "mcp/tools": return deps.mcp.listTools(String(p.model ?? "*"));
      case "mcp/call": return deps.mcp.callTool(String(p.server), String(p.tool), p.args ?? {});
      case "models/list": return deps.gateway.status(Boolean(p.fresh));
      case "models/switch": {
        const r = await deps.gateway.switchTo(String(p.name ?? ""));
        store.audit("model-switch", `${p.name}: ${r.ok ? "ok" : r.reason}`);
        return r;
      }
      case "pair/issue": {
        const t = deps.pairing.issue(String(p.name ?? "device"));
        store.audit("pairing-issued", `token for ${t.deviceId}, valid 5 min`);
        return { token: t.token, url: publicUrl ? `${publicUrl.replace(/\/$/, "")}/#pair=${t.token}` : null, expiresAtMs: t.createdAtMs + 5 * 60_000 };
      }
      case "devices/list": return { devices: store.devices() };
      case "devices/revoke": {
        const ok = store.revokeDevice(String(p.id));
        const closed = bridge.disconnectDevice(String(p.id));
        store.audit("pairing-revoked", `${p.id} (${closed} connection(s) closed)`);
        return { ok, closed };
      }
      case "push/send": return { sent: await pushAll({ title: String(p.title ?? "Climber"), body: String(p.body ?? "") }) };
      case "config/get": case "config/check": case "config/set": return configApi(method, p, `the laptop (${String(p.by ?? "sidecar")})`);
      default: throw new Error(`unknown relay api ${method}`);
    }
  };

  // Web Push for approvals and questions (spec: push for approvals/questions); once answered
  // (anywhere: device, VS Code, auto mode, expiry), a silent push closes the notification.
  const pushed = new Set<string>();
  const remember = (tag: string) => { pushed.add(tag); if (pushed.size > 500) pushed.delete(pushed.values().next().value as string); };
  const dismiss = (tag: string) => { if (pushed.delete(tag)) void pushAll({ dismiss: tag }, { ttl: 600, silent: true }); };
  bridge.onEvent = (sessionId, ev) => {
    if (ev?.type === "approval") {
      const a = ev.approval ?? {};
      remember(String(a.id ?? ""));
      // An approval expires after 5 minutes: a device that was offline longer gets nothing stale.
      void pushAll({ title: "Climber: approval needed", body: String(a.summary ?? a.title ?? ""), tag: String(a.id ?? ""), sessionId }, { ttl: 300 });
    } else if (ev?.type === "approval-done") {
      dismiss(String(ev.id ?? ""));
    } else if (ev?.type === "item" && ev.item?.kind === "question") {
      if (ev.item.answer === undefined) {
        remember(String(ev.item.id ?? ""));
        void pushAll({ title: "Climber asks", body: String(ev.item.text ?? "").slice(0, 200), tag: String(ev.item.id ?? ""), sessionId });
      } else dismiss(String(ev.item.id ?? ""));
    }
  };

  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".png": "image/png",
  };
  const sidecarAllowed = (req: IncomingMessage, url: URL) => {
    // Header first; ?key= is still accepted for sidecars of the previous release (deprecated:
    // URLs end up in proxy access logs), to be removed in the next one.
    const key = String(req.headers["x-climber-key"] ?? url.searchParams.get("key") ?? "");
    return lan(req) || (!!key && safeEqual(key, sidecarKey));
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://relay");
      const path = url.pathname;

      // Device PWA (static).
      if (req.method === "GET" && (path === "/" || (/^\/[\w.-]+$/.test(path) && types[extname(path)]))) {
        const dir = normalize(join(process.cwd(), "phone"));
        const file = normalize(join(dir, path === "/" ? "index.html" : path.slice(1)));
        if (file.startsWith(dir)) {
          try {
            const data = readFileSync(file);
            res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
            res.end(data);
            return;
          } catch { /* fall through */ }
        }
      }

      // Model gateway for sidecars (LAN or relay key): OpenAI-compatible, streamed.
      if (path.startsWith("/gateway/")) {
        if (!sidecarAllowed(req, url)) return json(res, 401, { error: { message: "relay key required" } });
        if (path === "/gateway/models") return json(res, 200, await deps.gateway.status());
        if (path.startsWith("/gateway/v1/") || path === "/gateway/props" || path.startsWith("/gateway/side/v1/")) return deps.gateway.proxy(req, res, path);
        return json(res, 404, { error: "not found" });
      }

      // Public.
      if (req.method === "GET" && path === "/vapid") return json(res, 200, { publicKey: vapidKeys(store).publicKey });
      if (req.method === "POST" && path === "/pair/redeem") {
        const body = await readBody(req, 10_000);
        const t = deps.pairing.redeem(String(body.token ?? ""));
        if (!t) { store.audit("pairing-failed", "invalid or expired token"); return json(res, 401, { error: "this pairing code is invalid or expired; create a new one in VS Code" }); }
        const name = String(body.name ?? "device").slice(0, 60);
        const d = store.addDevice(name);
        store.audit("pairing-redeemed", `${d.id} (${name})`);
        return json(res, 200, { deviceId: d.id, secret: d.secret });
      }

      // Paired devices.
      if (path === "/me" || path.startsWith("/history") || path === "/push/subscribe") {
        const device = deviceFrom(req, url);
        if (!device) return json(res, 401, { error: "device not paired" });
        if (req.method === "GET" && path === "/me") return json(res, 200, { device });
        if (req.method === "GET" && path === "/history") return json(res, 200, { sessions: store.listHistory() });
        if (req.method === "GET" && path.startsWith("/history/blob/")) {
          // A chat's picture: named by its content, so it never changes.
          const b = store.getBlob(path.slice("/history/blob/".length));
          if (!b) return json(res, 404, { error: "not found" });
          res.writeHead(200, { "content-type": b.mime, "content-length": b.data.length, "cache-control": "private, max-age=31536000, immutable" });
          return res.end(b.data);
        }
        if (req.method === "GET" && path.startsWith("/history/")) {
          const data = store.getHistory(decodeURIComponent(path.slice(9)));
          return data ? (res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }), res.end(data)) : json(res, 404, { error: "not found" });
        }
        if (req.method === "POST" && path === "/push/subscribe") {
          store.addPushSubscription(await readBody(req, 10_000), device.id);
          return json(res, 200, { ok: true });
        }
      }

      // Sidecar services on the LAN.
      if (lan(req)) {
        if (req.method === "POST" && path === "/api") {
          const body = await readBody(req);
          return json(res, 200, { result: await bridge.api(String(body.method), body.params ?? {}) });
        }
        if (req.method === "GET" && path === "/models") return json(res, 200, await deps.gateway.status());
      }
      json(res, 404, { error: "not found" });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ server, maxPayload: deps.maxPayload ?? 50_000_000 });
  // A link that breaks (a message over maxPayload, a bad frame, a reset) ends only that link:
  // ws closes it (1009 when too large), and the others go on. Without a listener it ended the relay.
  wss.on("error", (err) => console.error(`relay: websocket server error: ${err.message}`));
  wss.on("connection", (socket, req) => {
    const url = new URL(req.url ?? "/", "http://relay");
    socket.on("error", (err) => console.error(`relay: ${url.pathname.slice(1)} link closed: ${err.message}`));
    if (url.pathname === "/phone-ws") {
      const device = deviceFrom(req, url);
      if (!device) { socket.send(JSON.stringify({ type: "unpaired" })); socket.close(4401, "device not paired"); return; }
      // The app is served by this relay; a mismatch means a stale cached copy.
      const pp = Number(url.searchParams.get("proto") ?? 2);
      if (!(pp >= MIN_PROTOCOL && pp <= PROTOCOL)) { socket.send(JSON.stringify({ type: "outdated", protocol: PROTOCOL })); socket.close(4426, "reload the app"); return; }
      const phoneId = `phone-${Math.random().toString(36).slice(2, 10)}`;
      bridge.attachPhone(phoneId, socket, device.id);
      socket.send(JSON.stringify({ type: "phone-hello", phoneId, device: { id: device.id, name: device.name } }));
      socket.on("message", (data) => bridge.onPhoneMessage(phoneId, data.toString()));
      return;
    }
    if (url.pathname === "/dial-ws") {
      if (!sidecarAllowed(req, url)) { socket.close(4401, "sidecar key required"); return; }
      const sp = Number(req.headers["x-climber-protocol"] ?? 2);
      if (!(sp >= MIN_PROTOCOL && sp <= PROTOCOL)) {
        // Close reasons are limited to 123 bytes: short and actionable.
        socket.close(4426, sp > PROTOCOL ? `update the relay (relay protocol ${PROTOCOL}, laptop ${sp})` : `update Climber in VS Code (laptop protocol ${sp}, relay needs ${MIN_PROTOCOL}+)`);
        return;
      }
      // What this relay offers; the sidecar says what it takes in x-climber-features.
      socket.send(JSON.stringify({ type: "relay-hello", version: VERSION, protocol: PROTOCOL, features: RELAY_FEATURES }));
      const features = String(req.headers["x-climber-features"] ?? "").split(",").map((f) => f.trim()).filter(Boolean);
      bridge.attachSidecar(socket, { id: url.searchParams.get("id") ?? undefined, host: url.searchParams.get("host") ?? undefined, protocol: sp, features });
      return;
    }
    socket.close(4404, "unknown endpoint");
  });

  return Object.assign(server, { bridge });
}

export function defaultDeps(dbPath?: string, config: RelayConfig = loadRelayConfig()): RelayDeps {
  return {
    store: new RelayStore(dbPath ?? config.dataFile),
    pairing: new PairingManager(),
    gateway: new Gateway(config.models),
    mcp: new McpRegistry(config.mcp),
    publicUrl: config.publicUrl,
    config,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const config = loadRelayConfig();
  const port = Number(process.env.CLIMBER_RELAY_PORT ?? config.port);
  createRelayServer({ ...defaultDeps(undefined, config), configFile: relayConfigPath() }).listen(port, () =>
    console.log(`relay listening on :${port} · ${config.models.engines.length} engine(s) · ${config.mcp.length} MCP server(s)${config.publicUrl ? ` · public ${config.publicUrl}` : ""}`));
}
