import { createServer, type Server, type Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { encodeMessage, NdjsonDecoder } from "./ndjson.js";
import { Agent, type SessionEvent, type SideModel } from "./agent.js";
import { Approvals } from "./approvals.js";
import { Journal, journalPath } from "./journal.js";
import { meta, SessionStore, type Session } from "./sessions.js";
import type { Llm, ModelInfo } from "./llm.js";
import { RelayClient } from "./relayClient.js";
import { addMemory } from "./memory.js";
import { buildSystemPrompt } from "./prompt.js";
import { loadContext } from "./context.js";
import { loadSkills } from "./skills.js";
import { Watchers } from "./watchers.js";
import { Snapshots } from "./snapshots.js";
import { hookLabel, HOOK_EVENTS, normalizeHooks } from "./hooks.js";
import { MIN_PROTOCOL, PROTOCOL } from "./protocol.js";
import { CONFIG_FILE } from "./config.js";
import { ConfigAccess, configWhich } from "./configEdit.js";
import { BelayMigration } from "./belay.js";
import { BlobStore } from "./blobs.js";
import { HistoryMirror } from "./mirror.js";

export interface RpcRequest { id?: number | string; method: string; params?: Record<string, any>; }

export type ClientKind = "vscode" | "relay" | "mcp" | "test";

export interface Client {
  id: string;
  kind: ClientKind;
  /** When it connected (diagnostics). */
  since?: number;
  /** Session ids this client follows, or "all" (relay: devices see every session). */
  subs: Set<string> | "all";
  /** Working subagents whose own chat a device has open (relay client: it follows all chats, but not every subagent). */
  subViews?: Set<string>;
  workspaces: Set<string>;
  sendEvent: (sessionId: string, ev: SessionEvent) => void;
  /** Messages outside any session (the model changed). */
  notify?: (method: string, params: unknown) => void;
}

export interface SidecarOptions {
  dataDir: string;
  version: string;
  build: string;
  getLlm: (fresh?: boolean) => Promise<Llm | null>;
  modelCandidates?: string[];
  sideModel?: () => Promise<SideModel | null>;
  /** Model list and switching (through the relay's gateway, or the configured direct endpoints). */
  models?: { list: (fresh?: boolean) => Promise<unknown>; switchTo: (name: string) => Promise<{ ok: boolean; reason?: string }> };
  /** Base URL for pairing links when the relay has no public URL. */
  pairBaseUrl?: string;
  /** Relay link (calls go over the dial-out socket when connected, else LAN HTTP). */
  relay?: RelayClient | null;
  /** Back-compat: create a relay link from this LAN URL. */
  relayUrl?: string;
  compactionPct?: number;
  /** Local copy of the memory (default ~/.climber/memory.md; tests must not touch the user's). */
  memoryFile?: string;
  /** "hooks" from the personal config. */
  hooks?: unknown;
  maxParallelSubagents?: number;
  /** Config "maxToolRounds": a fixed limit of rounds per turn (unset or 0: none, the loop check decides). */
  maxToolRounds?: number;
  retryBaseMs?: number;
  /** Pauses before a failed turn is tried again (tests: short). */
  recoverDelaysMs?: number[];
  /** Wait after a save before the relay's copy is updated (tests: short). */
  mirrorDebounceMs?: number;
  /** Called when the last VS Code window has gone (spec: sidecar exits after pausing). */
  onIdle?: () => void;
  /**
   * Keep working with no VS Code window open (config "runWithoutVsCode", off by default):
   * the sidecar stays up, turns keep running, and the device may use every workspace a
   * VS Code window has opened before, plus `workspaces`.
   */
  runWithoutEditor?: boolean;
  /** Extra workspace folders the device may use when running without VS Code. */
  workspaces?: string[];
  idleGraceMs?: number;
  /** Delay before resuming interrupted turns after a VS Code window connects. */
  resumeDelayMs?: number;
  /** How often to look for a model change made outside Climber. */
  modelCheckMs?: number;
  /** Timers/watchers poll interval; null disables the poller (tests drive it by hand). */
  watcherIntervalMs?: number | null;
  /** Why the relay refused this sidecar (protocol mismatch), for the clients. */
  relayProblem?: () => string | null;
  /** Diagnostics log (window connects/disconnects with their folders). */
  log?: (...a: unknown[]) => void;
  /** The laptop's config file for /config-local (default: CLIMBER_CONFIG or ~/.climber/config.json). */
  configFile?: string;
  /** A valid local config was saved from Climber: restart onto it once no chat works. */
  onConfigSaved?: () => void;
}

export interface Sidecar {
  server: Server;
  store: SessionStore;
  agent: Agent;
  watchers: Watchers;
  relay: RelayClient | null;
  /** Pictures of chats, and the chats' copy on the relay. */
  blobs: BlobStore;
  mirror: HistoryMirror | null;
  handle: (client: Client, req: RpcRequest) => Promise<unknown>;
  addClient: (kind: ClientKind, sendEvent: Client["sendEvent"]) => Client;
  removeClient: (client: Client) => void;
  lastModel: () => ModelInfo | null;
  /** Pull sessions from the relay mirror that are missing locally. */
  syncFromRelay: () => Promise<number>;
  shutdown: () => void;
}

const norm = (p: string) => resolve(p).toLowerCase();

export function createSidecar(opts: SidecarOptions): Sidecar {
  mkdirSync(opts.dataDir, { recursive: true });
  const blobs = new BlobStore(join(opts.dataDir, "blobs"));
  const store = new SessionStore(opts.dataDir, blobs);
  const relay = opts.relay ?? (opts.relayUrl ? new RelayClient(opts.relayUrl) : null);
  const journal = new Journal(journalPath(opts.dataDir), relay
    ? (entry) => { void relay.appendJournal(entry.sessionId, entry).catch(() => {}); }
    : undefined);
  const approvals = new Approvals();
  const clients = new Set<Client>();
  let clientSeq = 0;
  let model: ModelInfo | null = null;
  let everHadEditor = false;
  let idleTimer: NodeJS.Timeout | null = null;

  // The copy of each chat on the workstation (spec: history lives on the relay): only what changed.
  const mirror = relay ? new HistoryMirror({ relay, store, blobs, log: opts.log, debounceMs: opts.mirrorDebounceMs }) : null;
  if (mirror) store.onSaved = (s) => mirror.changed(s);

  const localMemory = opts.memoryFile ?? join(homedir(), ".climber", "memory.md");
  const memory = {
    async get(): Promise<string> {
      if (relay) { try { return String((await relay.getMemory())?.content ?? ""); } catch { /* relay down: local copy */ } }
      return existsSync(localMemory) ? readFileSync(localMemory, "utf8") : "";
    },
    async set(content: string): Promise<void> {
      mkdirSync(dirname(localMemory), { recursive: true });
      writeFileSync(localMemory, content);
      if (relay) { try { await relay.setMemory(content); } catch { /* local copy kept */ } }
    },
    async add(note: string): Promise<void> { await memory.set(addMemory(await memory.get(), note)); },
  };

  const emit = (sessionId: string, ev: SessionEvent) => {
    for (const c of clients) {
      // Session list changes (new, renamed, archived, deleted) go to every client, so each
      // window's session list and the device's drawer update whoever made the change.
      if (c.subs === "all" || c.subs.has(sessionId) || ev.type === "meta") {
        try { c.sendEvent(sessionId, ev); } catch { /* client gone */ }
      }
    }
  };

  /** A subagent's own chat goes only to clients that opened it: its row in the parent's chat is enough for the rest. */
  const emitSub = (sessionId: string, ev: SessionEvent) => {
    for (const c of clients) {
      if (!(c.subs === "all" ? c.subViews?.has(sessionId) : c.subs.has(sessionId))) continue;
      try { c.sendEvent(sessionId, ev); } catch { /* client gone */ }
      if (ev.type === "status" && !ev.status.busy) c.subViews?.delete(sessionId); // finished
    }
  };

  // Tell every window when the model changes, whoever switched it (Climber, the device, the
  // workstation's own panel); a periodic check notices switches made outside Climber.
  let modelKey = "";
  const getLlm = async (fresh?: boolean) => {
    const llm = await opts.getLlm(fresh);
    model = llm?.info ?? null;
    const key = model ? `${model.baseUrl}|${model.id}` : "";
    if (key !== modelKey) {
      modelKey = key;
      const info = model ? { ...model, headers: undefined } : null;
      for (const c of clients) { try { c.notify?.("model", { model: info }); } catch { /* gone */ } }
      agent?.noteModel(model);
    }
    return llm;
  };
  const modelCheck = setInterval(() => { if (clients.size) void getLlm(true).catch(() => null); }, opts.modelCheckMs ?? 30_000);
  modelCheck.unref();

  // Workspaces VS Code windows have opened, remembered for running without VS Code.
  const knownFile = join(opts.dataDir, "workspaces.json");
  const known = new Map<string, string>();
  try { for (const w of JSON.parse(readFileSync(knownFile, "utf8"))) if (typeof w === "string") known.set(norm(w), w); } catch { /* none yet */ }
  const remember = (ws: Iterable<string>) => {
    let changed = false;
    for (const w of ws) if (w !== "*" && !known.has(norm(w))) { known.set(norm(w), w); changed = true; }
    if (changed) { try { writeFileSync(knownFile, JSON.stringify([...known.values()], null, 2)); } catch { /* best effort */ } }
  };
  const openWorkspaces = () => {
    const m = new Map<string, string>();
    for (const c of clients) if (c.kind === "vscode") for (const w of c.workspaces) m.set(w === "*" ? "*" : norm(w), w);
    if (opts.runWithoutEditor) {
      for (const w of [...known.values(), ...(opts.workspaces ?? [])]) if (!m.has(norm(w)) && existsSync(w)) m.set(norm(w), w);
    }
    return [...m.values()];
  };
  const isOpen = (root: string) => openWorkspaces().some((w) => w === "*" || norm(w) === norm(root));

  // A bar shows only a percentage given on purpose. Status timer entries saved by older versions carry a bar
  // guessed from their text (or a full one on DONE): take those away, once, so later deliberate ones stay.
  const barsFixed = join(opts.dataDir, "status-bars-deliberate");
  if (!existsSync(barsFixed)) {
    for (const s of store.all()) {
      let changed = false;
      for (const e of s.panel ?? []) if (e.progress !== undefined && e.phase.startsWith("⏰")) { delete e.progress; changed = true; }
      if (changed) store.saveNow(s);
    }
    writeFileSync(barsFixed, `Status timer bars guessed by older versions were removed on ${new Date().toISOString()}.\n`);
  }

  const watchers = new Watchers(opts.dataDir,
    (w, detail) => { if (w.status) void agent.statusTick(w); else agent.wake(w.sessionId, `${detail}\nYour note: ${w.note}`); },
    undefined,
    (w) => agent.timerEnded(w, "time is up"));
  if (opts.watcherIntervalMs !== null) watchers.start(opts.watcherIntervalMs ?? 3000);

  const { hooks, problems: hookProblems } = normalizeHooks(opts.hooks);
  for (const x of hookProblems) opts.log?.(`config: ${x}`);

  const snapshots = new Snapshots(join(opts.dataDir, "snapshots"));
  const configs = new ConfigAccess({
    file: opts.configFile ?? CONFIG_FILE, relay,
    onLocalSaved: () => opts.onConfigSaved?.(),
    audit: (kind, detail) => { if (relay) void relay.audit(kind, detail).catch(() => {}); },
  });

  const agent = new Agent({
    store, approvals, journal, emit, emitSub, memory, getLlm, relay, watchers, snapshots, hooks, configs, blobs,
    isWorkspaceOpen: isOpen,
    sideModel: opts.sideModel, compactionPct: opts.compactionPct,
    maxParallelSubagents: opts.maxParallelSubagents, retryBaseMs: opts.retryBaseMs,
    maxToolRounds: opts.maxToolRounds, recoverDelaysMs: opts.recoverDelaysMs,
  });
  const belay = new BelayMigration({ file: join(opts.dataDir, "belay.json"), getLlm: () => getLlm(), retryBaseMs: opts.retryBaseMs, userHome: homedir() });

  agent.recoverBackground();

  const registerWithRelay = (s: Session) => {
    if (relay) void relay.registerSession({ id: s.id, workspaceId: s.workspaceId, title: s.title, workspaceRoot: s.workspaceRoot }).catch(() => {});
  };

  const requireSession = (id: unknown): Session => {
    const s = store.get(String(id ?? ""));
    if (!s) throw new Error("unknown session");
    return s;
  };
  const requireRelay = () => { if (!relay) throw new Error("the workstation relay is not configured"); return relay; };

  /** Device rules (spec): only sessions in workspaces with an open VS Code window (or any known one with runWithoutVsCode). */
  const editorCount = () => [...clients].filter((c) => c.kind === "vscode").length;
  const requireOpenForRemote = (client: Client, root: string) => {
    if (client.kind !== "relay" || isOpen(root)) return;
    if (opts.runWithoutEditor) throw new Error("this workspace folder is not available on the laptop");
    // Say what to do: no window at all (closed, or disconnected and in need of a reload) vs. another folder.
    if (!editorCount()) throw new Error("no VS Code window is connected to Climber on the laptop. Open VS Code there, or run \"Developer: Reload Window\" in it, to continue");
    throw new Error(`the folder "${root.split(/[\\/]/).pop()}" is not open in VS Code on the laptop. Open it there (or reload its window) to continue`);
  };
  const vscodeOnly = (client: Client, what: string) => { if (client.kind === "relay") throw new Error(`${what} from VS Code`); };

  /** One short request to the current model, outside any session (after a switch). */
  async function quickTest(): Promise<{ model: string | null; test: { ok: boolean; reply?: string; seconds?: number; error?: string } }> {
    const llm = await getLlm(true).catch(() => null);
    if (!llm) return { model: null, test: { ok: false, error: "the new model does not answer" } };
    const name = llm.info.label ?? llm.info.id;
    const t0 = Date.now();
    try {
      const reply = await llm.complete([{ role: "user", content: "Connection test. Reply with exactly: OK" }], AbortSignal.timeout(120_000));
      const text = reply.trim();
      return { model: name, test: { ok: /\bok\b/i.test(text), reply: text.slice(0, 80), seconds: Math.round((Date.now() - t0) / 100) / 10 } };
    } catch (e) {
      return { model: name, test: { ok: false, error: e instanceof Error ? e.message : String(e) } };
    }
  }

  /** Whether a chat waits for the user: an approval (also of its subagents) or a question. */
  function waiting(id: string): { waiting?: "approval" | "question" } {
    if (agent.pendingApprovals(id).length) return { waiting: "approval" };
    return store.get(id)?.pendingQuestion ? { waiting: "question" } : {};
  }

  async function handle(client: Client, req: RpcRequest): Promise<unknown> {
    const p = req.params ?? {};
    switch (req.method) {
      case "ping": return { pong: true, version: opts.version, build: opts.build, protocol: PROTOCOL };
      case "climber/version": {
        // Versions of the laptop side and the relay, for /version (compatibility itself is the protocol number).
        const r = relay ? await relay.call<{ version: string; protocol: number }>("relay/version", {}).catch(() => null) : null;
        return { sidecar: { version: opts.version, build: opts.build, protocol: PROTOCOL }, relay: r, relayConfigured: !!relay };
      }
      case "initialize": {
        // Protocol check (no number = protocol 2). A newer client is fine here: VS Code replaces an older sidecar by build.
        const cp = typeof p.protocol === "number" ? p.protocol : 2;
        if (cp < MIN_PROTOCOL) throw new Error(`Climber in VS Code is too old for this sidecar (protocol ${cp}, needs ${MIN_PROTOCOL}–${PROTOCOL}): update the Climber extension`);
        if (p.kind === "vscode" || p.kind === "mcp" || p.kind === "test") client.kind = p.kind;
        if (Array.isArray(p.workspaces)) {
          // A window sends its full folder list (again when folders are added or removed).
          const before = [...client.workspaces];
          client.workspaces.clear();
          for (const w of p.workspaces) if (typeof w === "string") client.workspaces.add(w);
          if (client.kind === "vscode") pauseClosed(before.filter((w) => ![...client.workspaces].some((x) => norm(x) === norm(w))), "the folder was removed from VS Code");
        }
        if (client.kind === "vscode") {
          opts.log?.(`VS Code window ${client.id} connected with ${client.workspaces.size} folder(s)${client.workspaces.size ? "" : " (a window without a folder: devices cannot use it)"}; now ${describe()}`);
          everHadEditor = true;
          remember(client.workspaces);
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          // Resume interrupted turns a moment later, and only if this window is still connected
          // (an outdated sidecar is replaced right after the handshake and must not start them).
          setTimeout(() => { if (clients.has(client)) agent.resumeInterrupted(); }, opts.resumeDelayMs ?? 2000);
        }
        return { version: opts.version, build: opts.build, protocol: PROTOCOL, model, relayProblem: opts.relayProblem?.() ?? null };
      }
      case "sidecar/shutdown": vscodeOnly(client, "the sidecar is restarted"); setTimeout(() => shutdown(), 50); return { ok: true };
      // Climber's own config files (/config-local, /config-relay): VS Code and paired devices edit both.
      case "config/get": return configs.get(configWhich(p.which));
      case "config/check": return { ok: true, ...(await configs.check(configWhich(p.which), String(p.text ?? ""))) };
      case "config/set": {
        const by = client.kind === "relay" ? "a device" : client.kind === "vscode" ? "VS Code" : client.kind;
        return configs.set(configWhich(p.which), String(p.text ?? ""), typeof p.baseHash === "string" && p.baseHash ? p.baseHash : undefined, by);
      }
      case "clients/list": {
        // Diagnostics: who is connected (e.g. why devices see no open folder).
        return {
          clients: [...clients].map((x) => ({ id: x.id, kind: x.kind, since: x.since, folders: [...x.workspaces] })),
          openWorkspaces: openWorkspaces().filter((w) => w !== "*"), runWithoutVsCode: Boolean(opts.runWithoutEditor),
        };
      }
      case "workspaces/list": return { workspaces: openWorkspaces().filter((w) => w !== "*"), editors: editorCount(), runWithoutVsCode: Boolean(opts.runWithoutEditor) };
      case "model/info": {
        const llm = await getLlm(true).catch(() => null);
        const side = await opts.sideModel?.().catch(() => null);
        const info = llm?.info ? { ...llm.info, headers: undefined } : null;
        return { model: info, sideModel: side ? { id: side.id } : null, relay: relay?.connected ?? false };
      }
      case "model/list": {
        if (!opts.models) throw new Error("no model list available");
        return opts.models.list(Boolean(p.fresh));
      }
      case "model/switch": {
        if (!opts.models) throw new Error("switching models is not available");
        const working = store.all().filter((x) => agent.isBusy(x.id));
        if (working.length) return { ok: false, reason: `an agent is working (${working.map((x) => x.title).join(", ")}); switch when it is idle` };
        const r = await opts.models.switchTo(String(p.name ?? ""));
        if (!r.ok) return r;
        return { ...r, ...(await quickTest()) };
      }
      case "model/test": return quickTest();

      case "session/list": {
        const list = store.list({ workspaceRoot: p.workspaceRoot, includeArchived: Boolean(p.includeArchived), archivedOnly: Boolean(p.archivedOnly) });
        return { sessions: list.map((m) => ({ ...m, busy: agent.isBusy(m.id), open: isOpen(m.workspaceRoot), ...waiting(m.id) })) };
      }
      case "session/search": {
        const roots = Array.isArray(p.workspaceRoots) ? p.workspaceRoots.map(String) : null;
        return { sessions: store.search(String(p.query ?? ""), roots).map((m) => ({ ...m, busy: agent.isBusy(m.id), ...waiting(m.id) })) };
      }
      case "session/new": {
        const root = String(p.workspaceRoot ?? "");
        if (!root) throw new Error("workspaceRoot is required");
        requireOpenForRemote(client, root);
        const s = store.create(root, String(p.workspaceId ?? root));
        if (p.approvalMode === "auto" || p.approvalMode === "all") s.approvalMode = p.approvalMode;
        if (client.subs !== "all") client.subs.add(s.id);
        registerWithRelay(s);
        emit(s.id, { type: "meta", session: meta(s) });
        const ctx = loadContext(s.workspaceRoot, homedir());
        return { session: meta(s), legacyFiles: ctx.workspace ? [] : ctx.legacyFiles };
      }
      case "session/open": {
        const s = requireSession(p.sessionId);
        agent.sendPending(s.id);
        if (client.subs !== "all") client.subs.add(s.id);
        else if (s.parentId && agent.isBusy(s.id)) (client.subViews ??= new Set()).add(s.id);
        return {
          session: meta(s), items: s.items, status: agent.status(s.id), panel: s.panel ?? [],
          approvals: agent.pendingApprovals(s.id), workspaceOpen: isOpen(s.workspaceRoot),
          watchers: watchers.list(s.id), queuedWakes: s.wakes?.length ?? 0,
        };
      }
      case "session/close": {
        if (client.subs !== "all") client.subs.delete(String(p.sessionId));
        return { ok: true };
      }
      case "session/prompt": {
        const s = requireSession(p.sessionId);
        requireOpenForRemote(client, s.workspaceRoot);
        if (s.archived) throw new Error("this session is archived; restore it from VS Code first");
        const text = String(p.text ?? p.prompt ?? "").trim();
        if (!text) throw new Error("empty prompt");
        if (client.subs !== "all") client.subs.add(s.id);
        // While the agent works, a new message steers the running turn instead of failing.
        if (agent.isBusy(s.id)) { agent.steer(s.id, text); return { ok: true, steered: true }; }
        s.running = undefined; // a new prompt supersedes an interrupted turn
        const done = agent.prompt(s.id, text);
        done.catch(() => {});
        if (p.wait) return { text: await done };
        return { ok: true };
      }
      case "session/image": {
        // A row's picture, fetched when it is shown (chats carry only references to their pictures).
        const s = requireSession(p.sessionId);
        const it = s.items.find((i) => i.id === p.itemId);
        const ref = it && it.kind === "tool" ? it.imageRef : undefined;
        if (!ref) throw new Error("this row has no picture");
        let url = blobs.dataUrl(ref);
        if (!url && relay?.has("history-sync")) {
          // A chat restored from the relay: its pictures come from there the first time.
          const r = await relay.call<{ mime?: string; data?: string; missing?: boolean }>("history/blob/get", { hash: ref.hash }, 120_000);
          if (r.data) { blobs.put(Buffer.from(r.data, "base64"), ref.mime); url = blobs.dataUrl(ref); }
        }
        if (!url) throw new Error("this picture is no longer stored");
        return { dataUrl: url };
      }
      case "session/resume": {
        // The Resume button of a stopped turn: it goes on as it stands, without a new message.
        const s = requireSession(p.sessionId);
        requireOpenForRemote(client, s.workspaceRoot);
        if (s.archived) throw new Error("this session is archived; restore it from VS Code first");
        if (agent.isBusy(s.id)) return { ok: true, busy: true };
        if (client.subs !== "all") client.subs.add(s.id);
        s.running = undefined;
        const done = agent.resume(s.id);
        done.catch(() => {});
        if (p.wait) return { text: await done };
        return { ok: true };
      }
      // BELAY.md from other tools' instruction files: asked once per workspace, written outside any chat.
      case "belay/offer": return belay.offer(requireSession(p.sessionId).workspaceRoot, p.force === true);
      case "belay/decline": belay.decline(requireSession(p.sessionId).workspaceRoot); return { ok: true };
      case "belay/draft": {
        const s = requireSession(p.sessionId);
        if (p.cancel === true) { belay.drop(s.workspaceRoot); return { state: "none", files: [] }; }
        requireOpenForRemote(client, s.workspaceRoot);
        return p.start === true ? belay.draft(s.workspaceRoot) : belay.state(s.workspaceRoot);
      }
      case "belay/save": {
        const s = requireSession(p.sessionId);
        requireOpenForRemote(client, s.workspaceRoot);
        const r = belay.save(s.workspaceRoot, String(p.text ?? ""));
        if (relay) void relay.audit("belay-created", `${s.workspaceRoot} (by ${client.kind === "relay" ? "device" : client.kind})`).catch(() => {});
        return r;
      }
      case "session/cancel": {
        const s = store.get(String(p.sessionId));
        if (s) s.running = undefined;
        return { ok: agent.cancel(String(p.sessionId)) };
      }
      case "session/status": {
        const s = requireSession(p.sessionId);
        return { session: meta(s), status: agent.status(s.id), panel: s.panel ?? [] };
      }
      case "session/setMode": {
        const s = requireSession(p.sessionId);
        s.approvalMode = p.mode === "auto" || p.mode === "all" ? p.mode : "manual";
        store.saveNow(s);
        emit(s.id, { type: "meta", session: meta(s) });
        return { session: meta(s) };
      }
      case "session/thinking": return agent.thinking(requireSession(p.sessionId).id);
      case "session/setThinking": {
        // A level name the current model offers (relay config), or null/"default" for the model's default.
        const s = requireSession(p.sessionId);
        const want = p.level === null || p.level === undefined || p.level === "" || p.level === "default" ? null : String(p.level);
        if (want) {
          const t = await agent.thinking(s.id);
          if (!t.levels.length) throw new Error("the current model has no thinking levels configured (relay config: models.engines[].thinking)");
          if (!t.levels.includes(want)) throw new Error(`unknown thinking level "${want}": this model offers ${t.levels.join(", ")}`);
        }
        s.thinking = want ?? undefined;
        store.saveNow(s);
        emit(s.id, { type: "meta", session: meta(s) });
        return agent.thinking(s.id);
      }
      case "session/setHostAccess": {
        // Per-session opt-in (spec): the clients confirm before turning it on.
        const s = requireSession(p.sessionId);
        requireOpenForRemote(client, s.workspaceRoot);
        s.hostAccess = p.on === true ? true : undefined;
        store.saveNow(s);
        emit(s.id, { type: "meta", session: meta(s) });
        if (relay) void relay.audit(s.hostAccess ? "host-access-on" : "host-access-off", `${s.id} (by ${client.kind === "relay" ? "device" : client.kind})`).catch(() => {});
        return { session: meta(s) };
      }
      case "session/setStatusInterval":
        // Replaced by status timers; older device apps may still send it.
        throw new Error("periodic status updates are now status timers: /timer every 5m <what to check>");
      case "session/rename": {
        const s = requireSession(p.sessionId);
        s.title = String(p.title ?? s.title).slice(0, 80); s.titled = true;
        store.saveNow(s); registerWithRelay(s);
        emit(s.id, { type: "meta", session: meta(s) });
        return { session: meta(s) };
      }
      case "session/archive": {
        const s = requireSession(p.sessionId);
        agent.cancel(s.id);
        s.running = undefined;
        watchers.cancelSession(s.id);
        s.archived = true; store.saveNow(s);
        emit(s.id, { type: "meta", session: meta(s) });
        return { ok: true };
      }
      case "session/clear": {
        // /clear (spec): archive this session and start a fresh one in the same workspace.
        const old = requireSession(p.sessionId);
        requireOpenForRemote(client, old.workspaceRoot);
        agent.cancel(old.id);
        old.running = undefined;
        watchers.cancelSession(old.id);
        old.archived = true; store.saveNow(old);
        emit(old.id, { type: "meta", session: meta(old) });
        const s = store.create(old.workspaceRoot, old.workspaceId);
        s.approvalMode = old.approvalMode;
        if (client.subs !== "all") { client.subs.delete(old.id); client.subs.add(s.id); }
        registerWithRelay(s);
        emit(s.id, { type: "meta", session: meta(s) });
        return { session: meta(s), archived: old.id };
      }
      case "session/delete": {
        const s = requireSession(p.sessionId);
        agent.cancel(s.id);
        watchers.cancelSession(s.id);
        const gone = [...store.all().filter((x) => x.parentId === s.id).map((x) => x.id), s.id]; // its subagents too
        emit(s.id, { type: "meta", session: { ...meta(s), deleted: true } as any });
        for (const id of gone) {
          store.remove(id);
          snapshots.removeSession(id);
          mirror?.forget(id);
          if (relay) void relay.call("history/delete", { id }).catch(() => {});
        }
        return { ok: true };
      }
      case "session/restore": {
        const s = requireSession(p.sessionId);
        s.archived = false; store.saveNow(s);
        emit(s.id, { type: "meta", session: meta(s) });
        return { session: meta(s) };
      }
      case "edit/undo": {
        const s = requireSession(p.sessionId);
        requireOpenForRemote(client, s.workspaceRoot);
        return agent.undo(s.id, String(p.itemId ?? ""));
      }
      case "session/rewindInfo": {
        const s = requireSession(p.sessionId);
        return agent.rewindInfo(s.id, String(p.itemId ?? ""));
      }
      case "session/rewind": {
        const s = requireSession(p.sessionId);
        requireOpenForRemote(client, s.workspaceRoot);
        if (s.archived) throw new Error("this session is archived; restore it first");
        return agent.rewind(s.id, String(p.itemId ?? ""), p.files === true);
      }
      case "hooks/list": return {
        hooks: HOOK_EVENTS.flatMap((event) => hooks[event].filter((h) => !h.broken).map((h) => ({
          event, run: hookLabel(h), ...(h.match ? { match: h.match.source } : {}), ...(h.files ? { files: h.files } : {}),
          ...(h.workspace ? { workspace: h.workspace } : {}), ...(h.retry ? { retry: h.retry } : {}),
        }))),
        problems: hookProblems,
      };
      case "session/compact": return { compacted: await agent.compactNow(String(p.sessionId)) };
      case "session/context": {
        const s = requireSession(p.sessionId);
        const ctx = loadContext(s.workspaceRoot, homedir());
        const prompt = buildSystemPrompt({
          workspaceRoot: s.workspaceRoot, modelId: model?.id ?? "?", skills: loadSkills(s.workspaceRoot),
          memory: await memory.get().catch(() => ""), summary: s.summary,
        });
        return {
          files: [
            ctx.user !== null ? "~/.climber/BELAY.md" : null,
            ctx.workspace !== null ? "BELAY.md" : null,
            ...ctx.climberFiles.map((f) => `.climber/${f.name}`),
            ...(ctx.workspace ? [] : ctx.legacyFiles.map((f) => `${f} (legacy)`)),
          ].filter(Boolean),
          legacyFiles: ctx.legacyFiles, systemPrompt: prompt, summary: s.summary,
        };
      }
      case "session/watchers": return { watchers: watchers.list(String(p.sessionId)) };
      case "watcher/cancel": {
        const w = watchers.get(String(p.id));
        const ok = watchers.cancel(String(p.id));
        if (ok && w?.status) agent.timerEnded(w, "stopped");
        return { ok };
      }
      case "timer/create": {
        // A status timer set by the user (/timer): every N minutes a check whose result goes to the status panel.
        const s = requireSession(p.sessionId);
        requireOpenForRemote(client, s.workspaceRoot);
        const w = await agent.createStatusTimer(s, { everyMin: Number(p.everyMinutes), forMin: p.forMinutes === undefined ? undefined : Number(p.forMinutes), task: String(p.task ?? ""), by: "user" });
        return { timer: w };
      }
      case "status/dismiss": {
        // Remove one status entry (at) or all of a chat's entries from its status panel.
        const s = requireSession(p.sessionId);
        const old = s.panel ?? [];
        let left: typeof old = [];
        if (typeof p.at === "number") {
          // Exactly one entry (two can share a millisecond): the first with this time (and text, if given).
          const i = old.findIndex((e) => e.at === p.at && (typeof p.text !== "string" || e.text === p.text));
          left = i >= 0 ? [...old.slice(0, i), ...old.slice(i + 1)] : old;
        }
        if (left.length !== old.length) { s.panel = left; store.saveNow(s); emit(s.id, { type: "panel", entries: left }); }
        return { removed: old.length - left.length };
      }
      case "status/overview": {
        // Every chat of these folders with status entries or a running status timer, newest first.
        const roots = Array.isArray(p.workspaceRoots) ? p.workspaceRoots.map((r: unknown) => norm(String(r))) : null;
        const out = store.all()
          .filter((x) => !x.parentId && !x.archived && (!roots || roots.includes(norm(x.workspaceRoot))))
          .map((x) => ({ x, timers: watchers.list(x.id).filter((w) => w.status) }))
          // A running timer, or a status from the last 24 hours (old one-off entries would pile up).
          .filter(({ x, timers }) => timers.length > 0 || (x.panel?.at(-1)?.at ?? 0) > Date.now() - 86_400_000)
          .map(({ x, timers }) => ({
            ...meta(x), busy: agent.isBusy(x.id), ...waiting(x.id),
            entries: (x.panel ?? []).slice(-10),
            timers: timers.map((w) => ({ id: w.id, label: w.label, everyMin: (w.everyMs ?? 60_000) / 60_000, until: w.until, task: w.note, checks: w.checks ?? 0, skipped: w.skipped ?? 0, nextAt: w.fireAt })),
          }))
          .sort((a, b) => (b.entries.at(-1)?.at ?? b.updatedAtMs) - (a.entries.at(-1)?.at ?? a.updatedAtMs));
        return { sessions: out };
      }

      case "approval/respond": {
        const by = client.kind === "relay" ? "device" : client.kind;
        return approvals.respond(String(p.id ?? req.id), Boolean(p.approved), p.contentHash, by, Array.isArray(p.hunks) ? p.hunks : undefined);
      }

      case "memory/get": return { content: await memory.get() };
      case "memory/set": await memory.set(String(p.content ?? "")); return { ok: true };

      // Workstation services. Pairing and devices are managed from VS Code only.
      case "audit/list": return requireRelay().call("audit/list", { limit: p.limit ?? 300 });
      case "pairing/issue": {
        vscodeOnly(client, "pairing is started");
        const r = await requireRelay().call<{ token: string; url: string | null; expiresAtMs: number }>("pair/issue", { name: p.name ?? "device" });
        if (!r.url && opts.pairBaseUrl) r.url = `${opts.pairBaseUrl.replace(/\/+$/, "")}/#pair=${r.token}`;
        return r;
      }
      case "devices/list": vscodeOnly(client, "devices are managed"); return requireRelay().call("devices/list", {});
      case "devices/revoke": vscodeOnly(client, "devices are managed"); return requireRelay().call("devices/revoke", { id: p.id });

      default: throw new Error(`unknown method: ${req.method} (the laptop's sidecar may be older than this client: update Climber in VS Code)`);
    }
  }

  function addClient(kind: ClientKind, sendEvent: Client["sendEvent"]): Client {
    const c: Client = { id: `c${++clientSeq}`, kind, since: Date.now(), subs: kind === "relay" ? "all" : new Set(), workspaces: new Set(), sendEvent };
    clients.add(c);
    return c;
  }

  /** Pause running turns in workspaces no VS Code window has open any more (they resume on reopen). */
  function pauseClosed(workspaces: string[], why: string): void {
    if (opts.runWithoutEditor) return;
    for (const w of workspaces) {
      if (w === "*" || isOpen(w)) continue;
      for (const m of store.list({ workspaceRoot: w })) agent.pause(m.id, why);
    }
  }

  const describe = () => {
    const ed = [...clients].filter((x) => x.kind === "vscode");
    return `${ed.length} VS Code window(s), folders: ${openWorkspaces().filter((w) => w !== "*").map((w) => w.split(/[\\/]/).pop()).join(", ") || "none"}`;
  };

  function removeClient(c: Client): void {
    if (!clients.delete(c)) return;
    if (c.kind === "vscode") opts.log?.(`VS Code window ${c.id} disconnected (${[...c.workspaces].length} folder(s)); now ${describe()}`);
    if (c.kind !== "vscode") return;
    if (opts.runWithoutEditor) return; // keep running: nothing is paused, the sidecar stays up
    pauseClosed([...c.workspaces], "VS Code was closed");
    const editors = [...clients].filter((x) => x.kind === "vscode").length;
    if (editors === 0 && everHadEditor && opts.onIdle) {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (![...clients].some((x) => x.kind === "vscode")) opts.onIdle!();
      }, opts.idleGraceMs ?? 20_000);
    }
  }

  async function syncFromRelay(): Promise<number> {
    if (!relay) return 0;
    const { sessions } = await relay.call<{ sessions: { id: string; workspace_root?: string }[] }>("history/list", {});
    let n = 0;
    for (const h of sessions) {
      if (store.get(h.id)) continue;
      // Only sessions of workspaces on this machine (other laptops mirror theirs too).
      if (!(h as any).workspace_root || !existsSync((h as any).workspace_root)) continue;
      const r = await relay.call<{ data: string | null }>("history/get", { id: h.id });
      if (!r.data) continue;
      try {
        const s = JSON.parse(r.data);
        // A status timer's check session (mirrored by an older version): drop it instead of restoring it.
        if (s.timerId) { void relay.call("history/delete", { id: h.id }).catch(() => {}); continue; }
        store.adopt(s); n++;
      } catch { /* skip bad record */ }
    }
    // Check sessions left over from a crash mid-check: remove them here and on the relay.
    for (const s of store.all()) {
      if (s.timerId && !agent.isBusy(s.id)) { store.remove(s.id); void relay.call("history/delete", { id: s.id }).catch(() => {}); }
    }
    return n;
  }

  const server = createServer((socket: Socket) => {
    const decoder = new NdjsonDecoder();
    const write = (obj: unknown) => { if (!socket.destroyed) socket.write(encodeMessage(obj)); };
    const client = addClient("test", (sessionId, ev) => write({ method: "event", params: { sessionId, ...ev } }));
    client.notify = (method, params) => write({ method, params });
    socket.on("data", (chunk) => {
      let msgs: unknown[];
      try { msgs = decoder.push(chunk.toString("utf8")); } catch { return; }
      for (const raw of msgs) {
        const req = raw as RpcRequest;
        handle(client, req).then(
          (result) => { if (req.id !== undefined) write({ id: req.id, result }); },
          (err) => { if (req.id !== undefined) write({ id: req.id, error: { message: err instanceof Error ? err.message : String(err) } }); },
        );
      }
    });
    socket.on("close", () => removeClient(client));
    socket.on("error", () => removeClient(client));
  });

  // Running without VS Code: resume interrupted turns when the sidecar starts, too (no window may come).
  if (opts.runWithoutEditor) {
    const t = setTimeout(() => agent.resumeInterrupted(), Math.max(opts.resumeDelayMs ?? 5000, 0));
    t.unref();
  }

  function shutdown(): void {
    for (const s of store.all()) agent.pause(s.id, "the sidecar was restarted");
    watchers.stop();
    clearInterval(modelCheck);
    store.flush();
    opts.onIdle?.();
  }

  return { server, store, agent, watchers, relay, blobs, mirror, handle, addClient, removeClient, lastModel: () => model, syncFromRelay, shutdown };
}

export function listenOnPipe(sidecar: Sidecar, pipe: string): Promise<void> {
  return new Promise((resolveP, reject) => {
    sidecar.server.once("error", reject);
    sidecar.server.listen(pipe, () => resolveP());
  });
}
