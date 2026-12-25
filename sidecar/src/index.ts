// Sidecar entry: singleton + named-pipe server + relay dial-out.
// Started by the VS Code extension (detached); exits after the last VS Code
// window is gone (spec: no orphaned processes) unless "runWithoutVsCode" is set.
// Configuration: ~/.climber/config.json.
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { existsSync, openSync, readFileSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createSidecar, listenOnPipe, type Client } from "./server.js";
import { acquireSingleton, releaseSingleton } from "./singleton.js";
import { DialOut } from "./dialout.js";
import { RelayClient, SIDECAR_FEATURES } from "./relayClient.js";
import { sendFramed } from "./frames.js";
import { CONFIG_FILE, loadConfig } from "./config.js";
import { checkLocalConfigText } from "./configEdit.js";
import { modelAccess } from "./connect.js";
import { setShell } from "./shell.js";
import { PROTOCOL } from "./protocol.js";
import { VERSION } from "./version.js";

export { VERSION };
export const PIPE = process.env.CLIMBER_PIPE ?? (process.platform === "win32" ? "\\\\.\\pipe\\climber-sidecar" : join(homedir(), ".climber", "sidecar.sock"));
export const DATA_DIR = process.env.CLIMBER_DATA_DIR ?? join(homedir(), ".climber", "sidecar");
const BUILD = process.env.CLIMBER_BUILD ?? "dev";

function log(...a: unknown[]): void { console.log(new Date().toISOString(), ...a); }

const toWs = (u: string) => u.replace(/^http/i, "ws").replace(/\/+$/, "") + "/dial-ws";

export async function main(): Promise<void> {
  const claim = acquireSingleton(DATA_DIR, `${VERSION}+${BUILD}`, PIPE);
  if (!claim.claimed) {
    log(`sidecar already running (pid ${claim.existing?.pid}, ${claim.existing?.version})`);
    return;
  }

  const cfg = loadConfig();
  const readText = () => { try { return readFileSync(CONFIG_FILE, "utf8"); } catch { return ""; } };
  const startedWith = readText();
  setShell(cfg.shell);
  if (!cfg.relay && !cfg.models?.length) log(`no models configured: edit ${CONFIG_FILE} (VS Code: "Climber: Open Config")`);
  const relay = cfg.relay ? new RelayClient(cfg.relay.url ?? null) : null;
  const access = modelAccess(cfg, DATA_DIR, relay, log);

  let exiting = false;
  let relayProblem: string | null = null;
  let dial: DialOut | null = null;
  /** Start a fresh sidecar once this one is gone (the config changed). */
  let respawn = false;
  const exit = () => {
    if (exiting) return;
    exiting = true;
    log(respawn ? "restarting with the changed config" : "no VS Code window left (or shutdown requested): pausing and exiting");
    sidecar.store.flush();
    releaseSingleton(DATA_DIR);
    dial?.stop();
    unwatchFile(CONFIG_FILE);
    const finish = () => {
      if (respawn) {
        respawn = false;
        // Same runtime, entry and environment (the extension's CLIMBER_CONFIG, ELECTRON_RUN_AS_NODE), same log.
        try {
          const out = openSync(join(DATA_DIR, "sidecar.log"), "a");
          spawn(process.execPath, process.argv.slice(1), { detached: true, windowsHide: true, stdio: ["ignore", out, out], env: process.env, cwd: process.cwd() }).unref();
        } catch (e) { log(`could not start the new sidecar: ${(e as Error).message}`); }
      }
      process.exit(0);
    };
    // Let the pipe server and sockets finish closing before exiting (libuv asserts otherwise).
    const done = () => setImmediate(finish);
    try { sidecar.server.close(done); } catch { done(); }
    setTimeout(finish, 2000).unref();
  };

  // The config is read once, at the start: after a change (saved from Climber, or in an editor) the
  // sidecar restarts onto it, but never while a chat is working. An invalid file is not applied.
  let restartTimer: NodeJS.Timeout | null = null;
  const restartWhenIdle = () => {
    if (restartTimer || exiting) return;
    log("the config changed: the sidecar restarts once no chat is working");
    restartTimer = setInterval(() => {
      if (sidecar.store.all().some((s) => sidecar.agent.isBusy(s.id))) return;
      clearInterval(restartTimer!); restartTimer = null;
      respawn = true;
      exit();
    }, 2000);
  };
  let lastSeen = startedWith;
  watchFile(CONFIG_FILE, { interval: 2000 }, () => {
    const text = readText();
    if (text === lastSeen) return;
    lastSeen = text;
    if (text === startedWith) return;
    try { checkLocalConfigText(text); } catch (e) { log(`${CONFIG_FILE} is not valid, keeping the current settings: ${(e as Error).message}`); return; }
    restartWhenIdle();
  });

  const sidecar = createSidecar({
    dataDir: DATA_DIR,
    version: VERSION,
    build: BUILD,
    getLlm: access.getLlm,
    sideModel: access.sideModel,
    models: access.models,
    pairBaseUrl: cfg.relay?.publicUrl ?? cfg.relay?.url,
    relay,
    maxParallelSubagents: cfg.maxParallelSubagents,
    maxToolRounds: cfg.maxToolRounds,
    compactionPct: cfg.compactionThreshold,
    hooks: cfg.hooks,
    onIdle: exit,
    log,
    relayProblem: () => relayProblem,
    runWithoutEditor: cfg.runWithoutVsCode === true,
    workspaces: Array.isArray(cfg.workspaces) ? cfg.workspaces.filter((w) => typeof w === "string") : undefined,
    configFile: CONFIG_FILE,
    onConfigSaved: () => restartWhenIdle(),
  });
  await listenOnPipe(sidecar, PIPE);
  log(`climber sidecar ${VERSION} (${BUILD}) listening on ${PIPE}, data in ${DATA_DIR}, config ${CONFIG_FILE}`);
  if (cfg.runWithoutVsCode === true) log("runWithoutVsCode: keeps running when no VS Code window is open");
  void access.getLlm();

  // Relay dial-out (LAN first, public URL with the relay key as fallback): the
  // device reaches this sidecar through it, and relay services are called over it.
  if (cfg.relay && relay) {
    const keyFile = join(DATA_DIR, "relay.key");
    const id = process.env.CLIMBER_SIDECAR_ID || `${hostname()}-${userInfo().username}`.toLowerCase();
    const withParams = (u: string) => {
      const url = new URL(u);
      url.searchParams.set("id", id);
      url.searchParams.set("host", hostname());
      return url.toString();
    };
    const key = existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "";
    const primary = cfg.relay.url ?? cfg.relay.publicUrl!;
    const fallback = cfg.relay.url && cfg.relay.publicUrl ? cfg.relay.publicUrl : undefined;
    // The relay key travels as a header only (never in the URL, which proxies log).
    const proto = { "x-climber-protocol": String(PROTOCOL), "x-climber-features": SIDECAR_FEATURES.join(",") };
    const keyHeader = key ? { ...proto, "x-climber-key": key } : proto;
    dial = new DialOut({
      lanUrl: withParams(toWs(primary)),
      lanHeaders: primary === cfg.relay.publicUrl ? keyHeader : proto,
      fallbackUrl: fallback && key ? withParams(toWs(fallback)) : undefined,
      fallbackHeaders: fallback ? keyHeader : undefined,
    });
    if (fallback && !key) log("the public relay URL needs the relay key, which this sidecar gets on its first LAN connection");
    const relayClients = new Map<WebSocket, Client>();
    // To the relay: long messages in frames when it takes them (its relay-hello says so).
    const toRelay = (ws: WebSocket, message: unknown) => { if (ws.readyState === 1) sendFramed(ws, message, relay.has("frames")); };
    let synced = false;
    void dial.run({
      onOpen: (ws, url) => {
        log(`relay connected: ${url}`);
        relayProblem = null;
        relay.attach(ws);
        relayClients.set(ws, sidecar.addClient("relay", (sessionId, ev) => toRelay(ws, { type: "event", sessionId, event: ev })));
        // Keep the relay key for the public fallback (only handed out to trusted sidecars).
        void relay.call<{ key: string }>("relay/key", {}).then((r) => {
          if (r.key && r.key !== key) { writeFileSync(keyFile, r.key); log("relay key saved (enables the public fallback)"); }
        }).catch(() => {});
        if (!synced) { synced = true; void sidecar.syncFromRelay().then((n) => { if (n) log(`restored ${n} session(s) from the relay history`); }).catch(() => {}); }
      },
      onClose: (ws, code, reason) => {
        if (code === 4426) relayProblem = `The relay refused this laptop: ${reason}`;
        log(`relay disconnected (${code}${reason ? `: ${reason}` : ""})`);
        const c = relayClients.get(ws);
        if (c) sidecar.removeClient(c);
        relayClients.delete(ws);
        relay.attach(null);
      },
      onMessage: (text, ws) => {
        // Frames, the relay's hello and results of our calls are handled by the relay client.
        const msg = relay.receive(text);
        if (!msg) return;
        if (msg.type === "model-switched") { log(`model switched to ${msg.name}`); access.invalidate(); return; }
        if (msg.type === "relay-config-changed") { log("the relay config changed"); access.invalidate(); return; }
        const client = relayClients.get(ws);
        if (msg.type !== "forward" || !msg.requestId || !msg.method || !client) return;
        sidecar.handle(client, { id: msg.requestId, method: msg.method, params: msg.params ?? {} }).then(
          (result) => toRelay(ws, { type: "forward-result", requestId: msg.requestId, result }),
          (err) => toRelay(ws, { type: "forward-result", requestId: msg.requestId, error: err instanceof Error ? err.message : String(err) }),
        );
      },
    });
  }

  process.on("SIGINT", exit);
  process.on("SIGTERM", exit);
  process.on("uncaughtException", (err) => log("uncaught:", err));
  process.on("unhandledRejection", (err) => log("unhandled:", err));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void main();
}
