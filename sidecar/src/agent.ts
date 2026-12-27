import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { contentText, type ChatMessage, type ContentPart, type Llm, type PromptProgress, type StreamResult } from "./llm.js";
import type { Journal } from "./journal.js";
import { Approvals, type Decision, type PendingApproval } from "./approvals.js";
import { meta, percent, PROGRESS_RULE, shortLabel, transcriptText, type Session, type SessionMeta, type SessionStore, type StatusEntry, type TranscriptItem } from "./sessions.js";
import { prepareCall, toolSpecs, Workspace, type ApprovalInfo, type ExtraTool, type PreparedCall, type ToolHost, type ToolOutput } from "./tools.js";
import { buildSystemPrompt } from "./prompt.js";
import { loadSkills } from "./skills.js";
import { assessCommand, sandboxEnv, shellKind } from "./shell.js";
import { MIN_STATUS_EVERY_MS, type Watch, type Watchers, type WatchKind } from "./watchers.js";
import { captureWindow, classifyWindow, classifyWindowFull, listWindows } from "./screenshot.js";
import type { RelayClient } from "./relayClient.js";
import { hash, type Snapshot, type Snapshots } from "./snapshots.js";
import { configLabel, configWhich, editConfigText, maskSecrets, MASK, type ConfigAccess } from "./configEdit.js";
import { lineDiff } from "./diff.js";
import { isTransient, sleep, withRetry } from "./retry.js";
import { judgeLoop, LoopCheck, type LoopSign } from "./loops.js";
import { SubagentQueue } from "./subagentQueue.js";
import type { BlobStore } from "./blobs.js";
import { clipOutput, hookLabel, hooksFor, matchesFile, runHook, type Hook, type HookEvent, type HookResult, type HookSet } from "./hooks.js";

export interface SessionStatus {
  busy: boolean;
  phase: "idle" | "reading" | "thinking" | "writing" | "tool" | "approval" | "compacting" | "waiting" | "checking" | "queued";
  line: string;
  ctx: { used: number; size: number; pct: number; threshold: number };
  tokPerSec: number | null;
  model: string | null;
  /** Phase "reading", once the engine reports it: the tokens it has to read (without cached ones) and how far it is. */
  reading?: { done: number; total: number; cached: number; pct: number; tokPerSec: number | null };
}

export type SessionEvent =
  | { type: "item"; item: TranscriptItem }
  | { type: "delta"; id: string; field: "text" | "detail"; text: string }
  | { type: "status"; status: SessionStatus }
  | { type: "approval"; approval: PendingApproval }
  | { type: "approval-done"; id: string; decision: Decision; by: string }
  | { type: "meta"; session: SessionMeta }
  | { type: "panel"; entries: StatusEntry[] }
  /** The transcript was shortened (rewind): load the session again. */
  | { type: "reset" }
  | { type: "turn-end"; text: string; ok: boolean };

export interface AgentDeps {
  store: SessionStore;
  approvals: Approvals;
  journal: Journal;
  /** Current model; `fresh` skips any discovery cache (after a failure). */
  getLlm: (fresh?: boolean) => Promise<Llm | null>;
  emit: (sessionId: string, ev: SessionEvent) => void;
  /** What happens in a subagent's own chat, for clients that opened it (its row in the parent's chat is told separately). */
  emitSub?: (sessionId: string, ev: SessionEvent) => void;
  memory: { get: () => Promise<string>; add: (note: string) => Promise<void> };
  /** Side model (titles, auto approval), resolved per use: through the relay or direct. */
  sideModel?: () => Promise<SideModel | null>;
  compactionPct?: number;
  /** A fixed limit of model rounds per turn (unset or 0: none; the loop check stops a stuck agent). */
  maxToolRounds?: number;
  /** Pauses before trying a failed turn again (default 5 s, 15 s, 30 s). */
  recoverDelaysMs?: number[];
  /** Workstation relay: MCP tools and the audit log. */
  relay?: RelayClient | null;
  watchers?: Watchers;
  isWorkspaceOpen?: (root: string) => boolean;
  /** File snapshots before approved writes (Undo). */
  snapshots?: Snapshots;
  maxParallelSubagents?: number;
  /** The user's hooks (config "hooks"). */
  hooks?: HookSet;
  /** First retry delay when the workstation is unreachable (doubles, capped at 30 s). */
  retryBaseMs?: number;
  /** Climber's config files (read_config, edit_config). */
  configs?: ConfigAccess;
  /** Pictures shown with tool rows (stored screenshots, attach_image). */
  blobs?: BlobStore;
}

/** What a rewind does to one file: put it back, delete it (it was created since), or leave it. */
export interface RewindFile { path: string; action: "restore" | "delete" | "keep"; reason?: string }

export interface SideModel { endpoint: string; id: string; timeoutMs: number; headers?: Record<string, string>; }

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const FIND_SKIP = new Set([".git", "node_modules", "dist", "out", "build", ".next", ".venv", "venv", "__pycache__", "target"]);
/** A file with this name (case-insensitive) somewhere in the workspace, breadth-first, bounded. */
function findWorkspaceFile(root: string, name: string): string | null {
  const want = name.toLowerCase().replace(/^.*[\\/]/, "");
  const queue = [root];
  let seen = 0;
  while (queue.length && seen < 20_000) {
    const dir = queue.shift()!;
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      seen++;
      if (e.isFile() && e.name.toLowerCase() === want) return join(dir, e.name);
      if (e.isDirectory() && !FIND_SKIP.has(e.name) && !e.isSymbolicLink()) queue.push(join(dir, e.name));
    }
  }
  return null;
}

/** "42s", "3m 05s"; nothing below a second. */
const duration = (ms: number) => { const s = Math.round(ms / 1000); return s < 1 ? "" : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`; };
const newId = (p: string) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
export { isTransient };

/** The request was too long for the engine: compact before trying again. */
const tooLong = (err: unknown) => /context (size|length|window)|too long|too many tokens|exceeds?\b/i.test(err instanceof Error ? err.message : String(err));
/**
 * A model error that ends the turn, worth trying again after a pause: engine errors, broken
 * streams, a request too long. Not a wrong key, model or URL, nor another bad request.
 */
function recoverable(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  if (/model 400\b/i.test(m)) return tooLong(err);
  return !/model 40[1345]\b|no model available/i.test(m);
}

interface Run { abort: AbortController; status: SessionStatus; /** Messages the user sent while the turn runs (steering). */ steer?: string[]; /** Applied edits, also of subagents (turnEnd hooks). */ edits?: number; /** A subagent stopped together with its chat, not on its own. */ withChat?: boolean }
/** "continue": go on with the turn as it stands (Resume after an error or a loop stop), no new message. */
type TurnKind = "user" | "wake" | "resume" | "subagent" | "steer" | "continue";
type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;
interface ToolRun { result: string; stop?: boolean; attach?: string; /** Title and summary in one line, and the short error of a failed call (loop check). */ line?: string; error?: string }

export class Agent {
  private runs = new Map<string, Run>();
  private workspaces = new Map<string, Workspace>();
  private lastStatus = new Map<string, SessionStatus>();
  private lastModel: { id: string; contextSize: number; vision: boolean; compactionPct?: number; maxParallelSubagents?: number } | null = null;
  /** Subagent sessions: their events are folded into the parent's tool row. */
  private redirect = new Map<string, (ev: SessionEvent) => void>();
  private childItem = new Map<string, { parentId: string; itemId: string }>();
  /** Streamed text not sent to clients yet, per chat (it is sent in batches). */
  private readonly unsent = new Map<string, () => void>();
  /** All subagents of all chats, within the engine's limit. */
  private readonly subagents: SubagentQueue;
  private mcpCache: { at: number; model: string; tools: any[]; instructions: string[] } | null = null;
  /** PIDs started by run_shell (free screenshot targets). */

  constructor(private readonly d: AgentDeps) { this.subagents = new SubagentQueue(this.subagentLimit()); }

  /** How many subagents may run at once with this model: its own setting, else the laptop's. */
  private subagentLimit(info?: { maxParallelSubagents?: number }): number {
    return SubagentQueue.valid(info?.maxParallelSubagents ?? this.d.maxParallelSubagents ?? 2);
  }

  private emit(sessionId: string, ev: SessionEvent): void {
    const r = this.redirect.get(sessionId);
    if (!r) { this.d.emit(sessionId, ev); return; }
    r(ev);
    if (ev.type === "item" || ev.type === "delta" || ev.type === "status") this.d.emitSub?.(sessionId, ev);
  }

  private audit(kind: string, detail: string): void {
    void this.d.relay?.audit(kind, detail).catch(() => {});
  }

  /** Before a client reads the chat: send what it already contains, so the client does not get that text twice. */
  sendPending(sessionId: string): void { this.unsent.get(sessionId)?.(); }

  isBusy(sessionId: string): boolean { return this.runs.has(sessionId); }

  /** The model changed (switch, or noticed by the periodic check): refresh idle sessions' status lines. */
  noteModel(info: { id: string; label?: string; contextSize: number; vision: boolean; compactionPct?: number; maxParallelSubagents?: number } | null): void {
    this.lastModel = info ? { id: info.label ?? info.id, contextSize: info.contextSize, vision: info.vision, compactionPct: info.compactionPct, maxParallelSubagents: info.maxParallelSubagents } : null;
    if (info) this.subagents.limit = this.subagentLimit(info); // no model answering: the limit stays
    for (const s of this.d.store.all()) {
      if (!s.parentId && !s.archived && !this.runs.has(s.id)) this.emit(s.id, { type: "status", status: this.status(s.id) });
    }
  }

  status(sessionId: string): SessionStatus {
    const run = this.runs.get(sessionId);
    if (run) return run.status;
    const s = this.d.store.get(sessionId);
    const prev = this.lastStatus.get(sessionId);
    return {
      busy: false, phase: "idle", line: "",
      ctx: this.ctx(s?.contextTokens ?? 0),
      tokPerSec: prev?.tokPerSec ?? null, model: this.lastModel?.id ?? null,
    };
  }

  private threshold(): number { return this.lastModel?.compactionPct ?? this.d.compactionPct ?? 80; }

  private ctx(used: number) {
    const size = this.lastModel?.contextSize ?? 0;
    return { used, size, pct: size ? Math.min(100, Math.round((used / size) * 100)) : 0, threshold: this.threshold() };
  }

  private ws(s: Session): Workspace {
    let w = this.workspaces.get(s.id);
    if (!w) {
      w = new Workspace(s.workspaceRoot);
      w.readHashes = (s.readHashes ??= {});
      const snaps = this.d.snapshots;
      if (snaps) w.snapshots = { save: (full, before, after) => snaps.save(s.id, full, before, after) };
      this.workspaces.set(s.id, w);
    }
    w.hostAccess = Boolean(s.hostAccess);
    return w;
  }

  /** Undo an applied write: restore the file from its snapshot and tell the model next turn. */
  undo(sessionId: string, itemId: string): { path: string } {
    const s = this.d.store.get(sessionId);
    if (!s) throw new Error("unknown session");
    if (this.runs.has(sessionId) || (s.parentId && this.runs.has(s.parentId))) throw new Error("the agent is working; wait for it to finish (or press Stop) before undoing");
    const item = s.items.find((i) => i.id === itemId);
    if (!item || item.kind !== "tool" || !item.undo) throw new Error("this change cannot be undone");
    if (item.undone) throw new Error("this change was already undone");
    if (!this.d.snapshots) throw new Error("undo is not available");
    const r = this.d.snapshots.restore(s.id, item.undo);
    const rel = this.ws(s).rel(r.path);
    item.undone = true;
    item.undoneAt = Date.now();
    item.summary = `${item.summary} · undone`;
    this.d.store.saveNow(s);
    // A subagent's edit: the main agent (and its row) learn about it, the finished subagent does not.
    const parent = s.parentId ? this.d.store.get(s.parentId) : undefined;
    const target = parent ?? s;
    if (parent) {
      for (const row of parent.items) {
        if (row.kind !== "tool") continue;
        const e = row.subEdits?.find((x) => x.sessionId === s.id && x.itemId === itemId);
        if (e) { e.undone = true; this.updateItem(parent, row); }
      }
    } else this.updateItem(s, item);
    const by = parent ? "a subagent's" : "your";
    this.notice(target, r.deleted ? `Undone: ${rel} was removed again.` : `Undone: ${rel} is back to its content before this change.`);
    target.pendingNotes = [...(target.pendingNotes ?? []), `[Climber: the user undid ${by} change to ${rel}${r.deleted ? " (the created file was removed)" : "; the file is back to its content before that change"}. Read it again before editing it.]`];
    this.d.store.saveNow(target);
    this.audit("undo", `${s.id}: ${rel}`);
    return { path: rel };
  }

  // ---------------------------------------------------------------- rewind

  private rewindPoint(s: Session, itemId: string) {
    if (this.runs.has(s.id) || [...this.childItem.values()].some((l) => l.parentId === s.id)) throw new Error("the agent is working; wait for it to finish (or press Stop) before rewinding");
    const index = s.items.findIndex((i) => i.id === itemId);
    const item = s.items[index];
    const cp = s.checkpoints?.[itemId];
    if (!item || item.kind !== "user" || !cp) throw new Error("the chat cannot go back to this message");
    const current = cp.epoch === (s.epoch ?? 0);
    const base = current ? { summary: s.summary, messages: s.messages } : this.d.store.readEpoch(s.id, cp.epoch);
    if (!base) throw new Error("the chat was compacted after this message, and its earlier part is not on this computer any more");
    return { index, item, cp, base };
  }

  /** Files Climber changed since that message, with what a rewind can do about each, and the commands run since. */
  private rewindEdits(s: Session, index: number, since: number) {
    type Edit = { sessionId: string; item: ToolItem; snap: Snapshot | null };
    const rows: { sessionId: string; item: ToolItem }[] = s.items.slice(index).flatMap((i) => (i.kind === "tool" ? [{ sessionId: s.id, item: i }] : []));
    for (const child of this.d.store.all()) {
      if (child.parentId === s.id) for (const i of child.items) if (i.kind === "tool" && i.at >= since) rows.push({ sessionId: child.id, item: i });
    }
    const ws = this.ws(s);
    const key = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const byFile = new Map<string, { path: string; edits: Edit[] }>();
    for (const { sessionId, item } of rows) {
      if (!item.undo || item.undone) continue;
      const snap = this.d.snapshots?.get(sessionId, item.undo) ?? null;
      const path = snap ? ws.rel(snap.path) : item.path ?? "?";
      const f = byFile.get(key(path)) ?? { path, edits: [] };
      f.edits.push({ sessionId, item, snap });
      byFile.set(key(path), f);
    }
    const files = [...byFile.values()].map(({ path, edits }) => {
      const keep = (reason: string) => ({ path, edits, full: "", before: null as string | null, action: "keep" as const, reason });
      if (edits.some((e) => !e.snap)) return keep("its earlier version is no longer stored (kept for 7 days)");
      const snaps = edits.map((e) => e.snap!).sort((a, b) => a.at - b.at);
      const first = snaps[0], full = first.path;
      let now: string | null;
      try { now = existsSync(full) ? readFileSync(full, "utf8") : null; } catch { return keep("it cannot be read"); }
      const action = first.before === null ? "delete" as const : "restore" as const;
      if (now === first.before) return { path, edits, full, before: first.before, action, reason: undefined };
      // Every step must follow from the one before; otherwise someone else's change would be lost.
      const linked = snaps.every((x, i) => i === 0 || (x.before !== null && hash(x.before) === snaps[i - 1].afterHash));
      if (!linked || now === null || hash(now) !== snaps[snaps.length - 1].afterHash) return keep("it was also changed outside Climber's edits");
      return { path, edits, full, before: first.before, action, reason: undefined };
    });
    const commands = rows.filter(({ item }) => item.name === "run_shell" && item.approvedBy && (item.status === "ok" || item.status === "error")).map(({ item }) => String(item.command ?? "").split("\n")[0].slice(0, 160));
    return { files, commands };
  }

  /** What going back to before this message would do (shown before the user confirms). */
  rewindInfo(sessionId: string, itemId: string): { text: string; files: RewindFile[]; commands: string[] } {
    const s = this.d.store.get(sessionId);
    if (!s) throw new Error("unknown session");
    const { index, item } = this.rewindPoint(s, itemId);
    const { files, commands } = this.rewindEdits(s, index, item.at);
    return { text: item.text, files: files.map(({ path, action, reason }) => ({ path, action, ...(reason ? { reason } : {}) })), commands };
  }

  /**
   * Take the chat back to before a user message and, with `withFiles`, the files Climber edited
   * since. Files that someone else changed too stay as they are; effects of commands stay.
   */
  rewind(sessionId: string, itemId: string, withFiles: boolean): { text: string; restored: string[]; kept: RewindFile[] } {
    const s = this.d.store.get(sessionId);
    if (!s) throw new Error("unknown session");
    const { index, item, cp, base } = this.rewindPoint(s, itemId);
    const { files, commands } = this.rewindEdits(s, index, item.at);
    const restored: string[] = [], kept: RewindFile[] = [];
    for (const f of files) {
      if (!withFiles) { kept.push({ path: f.path, action: "keep", reason: "only the chat was rewound" }); continue; }
      if (f.action === "keep") { kept.push({ path: f.path, action: "keep", reason: f.reason }); continue; }
      try { if (f.before === null) rmSync(f.full, { force: true }); else writeFileSync(f.full, f.before); }
      catch (e) { kept.push({ path: f.path, action: "keep", reason: (e as Error).message }); continue; }
      restored.push(f.path);
      for (const e of f.edits) { e.item.undone = true; this.d.snapshots?.remove(e.sessionId, e.item.undo!); }
    }

    // Edits from before this point that the user undid later: the model does not know that any more.
    const undone = s.items.slice(0, index).flatMap((i) => (i.kind === "tool" && i.undone && (i.undoneAt ?? 0) >= item.at ? [i.path ?? i.title] : []));
    for (const i of s.items.slice(index)) delete s.checkpoints![i.id];
    s.items = s.items.slice(0, index);
    s.messages = base.messages.slice(0, cp.index);
    s.summary = base.summary;
    this.d.store.dropEpochs(s.id, cp.epoch, s.epoch ?? 0);
    s.epoch = cp.epoch;
    s.contextTokens = cp.tokens;
    s.running = undefined;
    s.wakes = undefined;
    if (s.panel) s.panel = s.panel.filter((e) => e.at < item.at);
    for (const w of this.d.watchers?.list(s.id) ?? []) if (w.createdAt >= item.at) this.d.watchers!.cancel(w.id, s.id);
    const q = cp.question ? s.items.find((i) => i.id === cp.question) : undefined;
    s.pendingQuestion = q?.id;
    if (q?.kind === "question") delete q.answer;
    // What the agent read since is gone from the chat: it reads files again before changing them.
    for (const k of Object.keys(s.readHashes ?? {})) delete s.readHashes![k];
    const facts = [
      restored.length ? `files put back: ${restored.join(", ")}` : "",
      kept.length ? `files that still contain later changes of yours: ${kept.map((k) => k.path).join(", ")}` : "",
      undone.length ? `your changes the user undid: ${undone.join(", ")}` : "",
      commands.length ? `commands you ran after this point, whose effects remain: ${commands.slice(-10).join(" ; ")}` : "",
    ].filter(Boolean);
    const notes = [...(cp.notes ?? []), ...(facts.length ? [`[Climber: the user took this chat back to this point. ${facts.join(". ")}. Read files again before editing them.]`] : [])];
    s.pendingNotes = notes.length ? notes : undefined;

    const short = item.text.replace(/\s+/g, " ").slice(0, 60);
    s.items.push({ id: newId("n"), kind: "notice", at: Date.now(), level: "info", text: `Rewound to before "${short}${item.text.length > 60 ? "…" : ""}".`
      + (restored.length ? ` Files put back: ${restored.join(", ")}.` : "")
      + (kept.length ? ` Left as they are: ${kept.map((k) => `${k.path} (${k.reason})`).join(", ")}.` : "")
      + (commands.length ? ` Effects of ${commands.length} command(s) remain.` : "") });
    this.d.store.saveNow(s);
    this.audit("rewind", `${s.id}: ${withFiles ? "chat and files" : "chat only"}; restored ${restored.length}, kept ${kept.length}`);
    this.emit(s.id, { type: "reset" });
    this.emit(s.id, { type: "meta", session: meta(s) });
    this.emit(s.id, { type: "status", status: this.status(s.id) });
    return { text: item.text, restored, kept };
  }

  // ---------------------------------------------------------------- hooks

  private hookVars(s: Session, more: Record<string, string> = {}): Record<string, string> {
    const top = (s.parentId && this.d.store.get(s.parentId)) || s;
    return { workspace: s.workspaceRoot, title: top.title, session: top.id, ...more };
  }

  private execHook(s: Session, h: Hook, vars: Record<string, string>, signal?: AbortSignal): Promise<HookResult> {
    return runHook(h, vars, { cwd: s.workspaceRoot, env: s.hostAccess ? { ...process.env } : sandboxEnv(s.workspaceRoot), signal });
  }

  /** Run a hook with its own row in the chat. */
  private async showHook(s: Session, run: Run, event: HookEvent, h: Hook, vars: Record<string, string>, signal: AbortSignal): Promise<HookResult> {
    const item: ToolItem = { id: newId("hook"), kind: "tool", at: Date.now(), name: "hook", title: `Hook ${event}: ${hookLabel(h)}`.slice(0, 200), status: "running", summary: "" };
    this.addItem(s, item);
    this.setStatus(s, run, { phase: "tool", line: item.title });
    const r = await this.execHook(s, h, vars, signal);
    item.status = r.ok ? "ok" : "error";
    item.summary = r.summary;
    if (r.output.trim()) item.detail = r.output;
    this.updateItem(s, item);
    this.audit("hook", `${s.id}: ${event} ${hookLabel(h)} → ${r.summary}`);
    return r;
  }

  /** Before a shell command: a hook may refuse it, or (when it fails itself) make the user decide. */
  private async beforeCommand(s: Session, run: Run, command: string, info: ApprovalInfo, signal: AbortSignal): Promise<string | null> {
    for (const h of hooksFor(this.d.hooks, "beforeCommand", s.workspaceRoot)) {
      if (h.broken) { const why = `a beforeCommand hook in your config is not valid: ${h.broken}`; info.forceManual = [...(info.forceManual ?? []), why]; info.always = [...(info.always ?? []), why]; continue; }
      if (h.match && !h.match.test(command)) continue;
      if (h.block !== undefined) { this.audit("hook", `${s.id}: beforeCommand blocked ${command}`); return h.block || "not allowed"; }
      const r = await this.showHook(s, run, "beforeCommand", h, this.hookVars(s, { command }), signal);
      if (r.failed) { const why = `the hook "${hookLabel(h)}" did not finish: ${r.summary}`; info.forceManual = [...(info.forceManual ?? []), why]; info.always = [...(info.always ?? []), why]; }
      else if (!r.ok) return clipOutput(r.output, 2000);
    }
    return null;
  }

  /** After an applied edit: formatters, checkers. Returns text for the model. */
  private async afterEdit(s: Session, run: Run, item: ToolItem, path: string, signal: AbortSignal): Promise<string> {
    const ws = this.ws(s);
    const full = ws.resolve(path), rel = ws.rel(full);
    const hooks = hooksFor(this.d.hooks, "afterEdit", s.workspaceRoot).filter((h) => matchesFile(h, rel));
    if (!hooks.length) return "";
    const read = () => { try { return readFileSync(full, "utf8"); } catch { return null; } };
    const written = read();
    let text = "";
    for (const h of hooks) {
      if (signal.aborted) break;
      const r = await this.showHook(s, run, "afterEdit", h, this.hookVars(s, { file: full, path: rel }), signal);
      if (!r.ok) text += `\n\n[The user's check "${hookLabel(h)}" after this edit reports a problem (${r.summary}):]\n${clipOutput(r.output)}`;
    }
    const now = read();
    if (now !== null && now !== written) {
      ws.noteContent(full, now);
      if (item.undo) this.d.snapshots?.updateAfter(s.id, item.undo, now);
      text += `\n\n[A hook of the user (such as a formatter) changed ${rel} after your edit: read it again before you edit it.]`;
    }
    return text;
  }

  /** Tell the user's own channel that an approval or a question waits (fire and forget). */
  private needsYou(s: Session, summary: string): void {
    for (const h of hooksFor(this.d.hooks, "needsYou", s.workspaceRoot)) {
      void this.execHook(s, h, this.hookVars(s, { summary })).then((r) => { if (!r.ok) this.audit("hook", `${s.id}: needsYou ${hookLabel(h)} → ${r.summary}`); }).catch(() => {});
    }
  }

  cancel(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    let any = false;
    // Subagents go with their parent: running, queued, and in the background after its turn.
    for (const [child, link] of [...this.childItem]) {
      if (link.parentId !== sessionId) continue;
      const r = this.runs.get(child);
      if (r) { r.withChat = true; r.abort.abort(); }
      this.d.approvals.cancelSession(child);
      any = true;
    }
    if (!run) return any;
    run.abort.abort();
    this.d.approvals.cancelSession(sessionId);
    return true;
  }

  /** Pause (spec: VS Code closed): stop the turn but keep it marked, so it resumes on reopen. */
  pause(sessionId: string, reason: string): boolean {
    const s = this.d.store.get(sessionId);
    if (!s) return false;
    if (!this.runs.has(sessionId)) return this.cancel(sessionId); // background subagents only
    if (s.running) s.running.paused = reason;
    this.d.store.saveNow(s);
    return this.cancel(sessionId);
  }

  /** A message sent while the agent works: shown now, given to the model before its next step. */
  steer(sessionId: string, text: string): void {
    const s = this.d.store.get(sessionId);
    const run = this.runs.get(sessionId);
    if (!s || !run) throw new Error("the agent is not working on this session");
    this.addItem(s, { id: newId("u"), kind: "user", text, at: Date.now() });
    (run.steer ??= []).push(text);
    this.d.store.save(s);
  }

  /** Steering messages into the conversation (between tool results and the next model call). */
  private takeSteer(s: Session, run: Run): boolean {
    if (!run.steer?.length) return false;
    const texts = run.steer.splice(0);
    s.messages.push({ role: "user", content: `[Sent by the user while you were working; take it into account now:]\n${texts.join("\n\n")}` });
    return true;
  }

  /** The chat's thinking level for the current model: its choice when the model offers it, else the model's default. */
  async thinking(sessionId: string): Promise<{ level: string | null; levels: string[]; default: string | null; chosen: string | null }> {
    const s = this.d.store.get(sessionId);
    if (!s) throw new Error("unknown session");
    const info = (await this.d.getLlm().catch(() => null))?.info;
    const levels = info?.thinking?.levels ?? [];
    const def = info?.thinking?.default ?? null;
    const chosen = s.thinking ?? null;
    return { level: chosen && levels.includes(chosen) ? chosen : def, levels, default: def, chosen };
  }

  // ---------------------------------------------------------------- status timers

  private statusRuns = new Set<string>();

  /** A repeating status check (agent tool or /timer): one row in the chat shows its latest result. */
  async createStatusTimer(s: Session, o: { everyMin: number; forMin?: number; task: string; label?: string; by: "agent" | "user" }): Promise<Watch> {
    const watchers = this.d.watchers;
    if (!watchers) throw new Error("timers are not available");
    const task = o.task.trim().slice(0, 1000);
    if (!task) throw new Error("the timer needs a task (what each check does)");
    const everyMs = Math.max(MIN_STATUS_EVERY_MS, Math.round((Number.isFinite(o.everyMin) ? o.everyMin : 1) * 60_000));
    const forMs = Math.min(1440, Math.max(1, Number.isFinite(o.forMin as number) ? (o.forMin as number) : 120)) * 60_000;
    const now = Date.now();
    const label = (o.label ?? "").trim().slice(0, 40) || shortLabel(task);
    const w = await watchers.add({ sessionId: s.id, kind: "timer", target: `every ${everyMs / 60_000} min`, note: task, fireAt: now + everyMs, everyMs, status: true, until: now + forMs, by: o.by, checks: 0, label });
    const row = this.addItem(s, {
      id: newId("tool"), kind: "tool", at: now, name: "status_timer", title: `⏰ ${label}`,
      status: "ok", summary: `every ${everyMs / 60_000} min · first check at ${new Date(now + everyMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
      detail: `Task: ${task}\nUntil ${new Date(now + forMs).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}; results also go to the status panel.\n\n`,
      timer: { id: w.id, everyMin: everyMs / 60_000, until: w.until, task },
    }) as ToolItem;
    w.itemId = row.id;
    watchers.update(w);
    this.audit("timer", `${s.id}: ${w.id} every ${everyMs / 60_000} min until ${new Date(w.until!).toISOString()} (${o.by}): ${task}`);
    this.d.store.save(s);
    return w;
  }

  private timerRow(s: Session, w: Watch): ToolItem | undefined {
    const it = w.itemId ? s.items.find((i) => i.id === w.itemId) : undefined;
    return it && it.kind === "tool" ? it : undefined;
  }

  /** A status timer ended (time up, stopped, or its check said DONE): its row says so. */
  timerEnded(w: Watch, why: string): void {
    const s = this.d.store.get(w.sessionId);
    const row = s && this.timerRow(s, w);
    if (!s || !row || !row.timer) return;
    row.timer = { ...row.timer, ended: why };
    row.summary = `${why}${w.checks ? ` · ${w.checks} check(s)` : ""}${row.summary && !/first check at/.test(row.summary) ? ` · last: ${row.summary.replace(/ · \d+ check\(s\)$/, "")}` : ""}`.slice(0, 300);
    if (row.status === "running" || row.status === "waiting") row.status = "ok";
    this.updateItem(s, row);
    this.d.store.save(s);
  }

  /**
   * A status timer fired: run its check in a short-lived child session that sees the chat so far
   * (so it knows what "the download" is) but adds nothing to it; the one-line result goes to the
   * status panel and the timer's row. Skipped while the chat works, or while the last check runs.
   */
  async statusTick(w: Watch): Promise<void> {
    const watchers = this.d.watchers;
    const parent = this.d.store.get(w.sessionId);
    if (!watchers) return;
    if (!parent || parent.archived) { watchers.cancel(w.id); return; }
    if (this.runs.has(parent.id) || this.statusRuns.has(w.id) || (this.d.isWorkspaceOpen && !this.d.isWorkspaceOpen(parent.workspaceRoot))) {
      w.skipped = (w.skipped ?? 0) + 1; watchers.update(w); return;
    }
    const row = this.timerRow(parent, w);
    this.statusRuns.add(w.id);
    const child = this.d.store.create(parent.workspaceRoot, parent.workspaceId);
    child.parentId = parent.id; child.approvalMode = parent.approvalMode; child.hostAccess = parent.hostAccess; child.thinking = parent.thinking;
    child.title = `timer: ${w.note.slice(0, 50)}`; child.titled = true; child.timerId = w.id;
    child.messages = JSON.parse(JSON.stringify(parent.messages)); child.summary = parent.summary;
    if (row) this.childItem.set(child.id, { parentId: parent.id, itemId: row.id });
    const steps: string[] = [];
    this.redirect.set(child.id, (ev) => {
      if (ev.type === "item" && ev.item.kind === "tool" && ["ok", "error", "denied"].includes(ev.item.status)) steps.push(`${ev.item.status === "ok" ? "✓" : "✗"} ${ev.item.title}`);
      else if (ev.type === "approval" && row) {
        row.status = "waiting"; this.updateItem(parent, row);
        this.d.emit(parent.id, { type: "approval", approval: { ...ev.approval, toolItemId: row.id, title: `Timer: ${ev.approval.title}` } });
      } else if (ev.type === "approval-done" && row) { row.status = "running"; this.updateItem(parent, row); this.d.emit(parent.id, ev); }
    });
    const run: Run = { abort: new AbortController(), status: { busy: true, phase: "thinking", line: "status check…", ctx: this.ctx(0), tokPerSec: null, model: this.lastModel?.id ?? null } };
    this.runs.set(child.id, run);
    if (row) { row.status = "running"; this.updateItem(parent, row); }
    const prompt = `[Status check from your timer ${w.id} "${w.label ?? shortLabel(w.note)}" (every ${(w.everyMs ?? 60_000) / 60_000} min) — not typed by the user. Task: ${w.note}\n`
      + `Do only this check: use tools if needed, start nothing new, change nothing. Then answer with ONE short line for the status panel, at most 70 characters, `
      + `the key number first and no name or explanation (the panel shows the timer's name), e.g. "18.4/29.7 GB · 3.1 GB/s" or "build 3/5 · 4 tests failing". `
      + `If the job is finished or cannot continue, start the line with "DONE:" and the timer stops. `
      + `${PROGRESS_RULE} If you measured it, add a second line "PROGRESS: <percent>" with only the number; otherwise no second line.]`;
    let text = "";
    try { text = await this.turn(child, prompt, run, "subagent"); }
    catch (e) { text = `check failed: ${e instanceof Error ? e.message : String(e)}`; }
    finally {
      this.runs.delete(child.id); this.redirect.delete(child.id); this.childItem.delete(child.id); this.statusRuns.delete(w.id);
      this.d.store.remove(child.id);
      void this.d.relay?.call("history/delete", { id: child.id }).catch(() => {}); // in case an older version mirrored it
    }
    const lines = text.split("\n").map((l) => l.trim().replace(/^[*_`]+|[*_`]+$/g, "")).filter(Boolean);
    // The bar comes only from the check's own PROGRESS line, never from numbers in its status line.
    const marked = lines.map((l) => /^PROGRESS:\s*(\S+?)\s*%?$/i.exec(l)).find(Boolean);
    const progress = marked ? percent(marked[1]) : undefined;
    const first = lines.find((l) => !/^PROGRESS:/i.test(l)) ?? "no result";
    const done = /^DONE\b:?/i.test(first);
    const line = first.replace(/^DONE\b:?\s*/i, "").slice(0, 300) || "done";
    const live = watchers.get(w.id) ?? w;
    live.checks = (live.checks ?? 0) + 1;
    const entry: StatusEntry = { at: Date.now(), phase: `⏰ ${w.label ?? shortLabel(w.note)}`, text: line, ...(progress !== undefined ? { progress } : {}) };
    parent.panel = [...(parent.panel ?? []), entry].slice(-50);
    parent.lastStatusAt = entry.at;
    this.d.emit(parent.id, { type: "panel", entries: parent.panel });
    if (row) {
      row.status = "ok";
      row.summary = `${line} · ${live.checks} check(s)`.slice(0, 300);
      row.detail = `${row.detail ?? ""}${new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}  ${line}${steps.length ? `\n    ${steps.join("\n    ")}` : ""}\n`.slice(-20_000);
      this.updateItem(parent, row);
    }
    if (done) { watchers.cancel(w.id); this.timerEnded(live, "finished"); }
    else watchers.update(live);
    this.d.store.save(parent);
  }

  /** Start a turn. Resolves when it finishes; throws immediately if the session is busy. */
  prompt(sessionId: string, text: string, kind: TurnKind = "user"): Promise<string> {
    const s = this.d.store.get(sessionId);
    if (!s) throw new Error("unknown session");
    if (this.runs.has(sessionId)) throw new Error("the agent is still working on this session; wait or cancel");
    const run: Run = {
      abort: new AbortController(),
      status: { busy: true, phase: "thinking", line: "starting…", ctx: this.ctx(s.contextTokens), tokPerSec: null, model: this.lastModel?.id ?? null },
    };
    this.runs.set(sessionId, run);
    return this.turn(s, text, run, kind).finally(() => {
      this.runs.delete(sessionId);
      // Steering that came too late for this turn (after its last model call) starts the next one.
      const late = run.steer?.splice(0) ?? [];
      if (late.length) setImmediate(() => { void this.prompt(sessionId, late.join("\n\n"), "steer").catch(() => {}); });
      this.lastStatus.set(sessionId, run.status);
      if (s.running && !s.running.paused) s.running = undefined;
      this.d.store.saveNow(s);
      this.emit(s.id, { type: "status", status: this.status(s.id) });
      setImmediate(() => this.deliverWakes(s.id));
    });
  }

  // ---------------------------------------------------------------- wake-ups / resume

  /** A timer or watcher fired: queue it and deliver as a new turn when possible. */
  wake(sessionId: string, text: string): void {
    const s = this.d.store.get(sessionId);
    if (!s || s.archived) return;
    (s.wakes ??= []).push(text);
    this.d.store.saveNow(s);
    this.deliverWakes(sessionId);
  }

  deliverWakes(sessionId: string): void {
    const s = this.d.store.get(sessionId);
    if (!s || !s.wakes?.length || this.runs.has(sessionId) || s.archived || s.running) return;
    if (this.d.isWorkspaceOpen && !this.d.isWorkspaceOpen(s.workspaceRoot)) return;
    const text = s.wakes.join("\n");
    s.wakes = [];
    void this.prompt(sessionId, text, "wake").catch(() => {});
  }

  /** Resume turns interrupted by a crash or a closed VS Code (call when workspaces open). */
  resumeInterrupted(): string[] {
    const resumed: string[] = [];
    for (const s of this.d.store.all()) {
      if (!s.running || s.parentId || s.archived || this.runs.has(s.id)) continue;
      if (this.d.isWorkspaceOpen && !this.d.isWorkspaceOpen(s.workspaceRoot)) continue;
      const why = s.running.paused ?? "the sidecar stopped unexpectedly";
      const partial = this.interruptedTool(s.id);
      s.running = undefined;
      const text = `[Climber: your previous task was interrupted (${why}). Continue where you left off.` +
        (partial ? ` The last tool call (${partial}) did not report a result: it may have run partially, so check its effects before repeating it.` : "") + "]";
      resumed.push(s.id);
      void this.prompt(s.id, text, "resume").catch(() => {});
    }
    for (const s of this.d.store.all()) this.deliverWakes(s.id);
    return resumed;
  }

  /** From the journal: a checkpoint without a following tool result = interrupted tool. */
  private interruptedTool(sessionId: string): string | null {
    let last: string | null = null;
    for (const e of this.d.journal.entries()) {
      if (e.sessionId !== sessionId) continue;
      if (e.type === "checkpoint") last = e.beforeTool;
      else if (e.type === "tool") last = null;
    }
    return last;
  }

  // ---------------------------------------------------------------- items / status

  private addItem(s: Session, item: TranscriptItem): TranscriptItem {
    s.items.push(item);
    this.d.store.save(s);
    this.emit(s.id, { type: "item", item });
    return item;
  }

  private updateItem(s: Session, item: TranscriptItem): void {
    this.d.store.save(s);
    this.emit(s.id, { type: "item", item });
  }

  private setStatus(s: Session, run: Run, patch: Partial<SessionStatus>): void {
    Object.assign(run.status, patch);
    if (run.status.phase !== "reading") delete run.status.reading;
    this.emit(s.id, { type: "status", status: { ...run.status } });
  }

  private notice(s: Session, text: string, level: "info" | "warn" | "error" = "info", action?: "resume"): void {
    this.addItem(s, { id: newId("n"), kind: "notice", text, at: Date.now(), level, ...(action ? { action } : {}) });
  }

  /** A new turn starts: earlier Resume offers are done with. */
  private clearResume(s: Session): void {
    for (const it of s.items) if (it.kind === "notice" && it.action) { delete it.action; this.updateItem(s, it); }
  }

  /** A loop sign: ask the side model. Returns the reason to stop, or null to go on. */
  private async checkLoop(s: Session, run: Run, sign: LoopSign, loops: LoopCheck): Promise<string | null> {
    const side = await this.d.sideModel?.().catch(() => null);
    let verdict: { stuck: boolean; reason: string } | null = null;
    if (side) {
      this.setStatus(s, run, { phase: "checking", line: "checking with the side model whether the agent is stuck…" });
      const task = [...s.items].reverse().find((i) => i.kind === "user")?.text ?? s.running?.prompt ?? "";
      verdict = await judgeLoop(side, String(task), sign, loops.recent, this.d.retryBaseMs);
    }
    this.audit("loop-check", `${s.id}: ${sign.reason} → ${verdict ? (verdict.stuck ? `stuck: ${verdict.reason}` : "progress") : "no side model verdict"}`);
    if (verdict?.stuck) return verdict.reason || sign.reason;
    if (verdict || sign.kind === "quiet") {
      if (!verdict) this.notice(s, `${sign.reason}: the side model could not check whether the agent is stuck, so it goes on.`, "info");
      loops.clear(sign);
      return null;
    }
    return sign.reason; // the same call or error again and again, and no side model to say otherwise
  }

  /** Resume a stopped turn (the Resume button): the model goes on from where it stopped. */
  resume(sessionId: string): Promise<string> {
    return this.prompt(sessionId, "", "continue");
  }

  /** Get the model, waiting (with backoff) while the workstation is unreachable. */
  private async waitForLlm(s: Session, run: Run, signal: AbortSignal): Promise<Llm | null> {
    let noticeShown = false;
    for (let attempt = 0; !signal.aborted; attempt++) {
      const llm = await this.d.getLlm(attempt > 0).catch(() => null);
      if (llm) return llm;
      const wait = Math.min(30_000, (this.d.retryBaseMs ?? 1000) * 2 ** attempt);
      if (!noticeShown) { this.notice(s, "No model is answering on the workstation. Climber keeps retrying; start an engine in the panel or press Stop.", "warn"); noticeShown = true; }
      this.setStatus(s, run, { phase: "waiting", line: `waiting for the workstation model — retrying in ${Math.round(wait / 1000)} s` });
      await sleep(wait, signal);
    }
    return null;
  }

  // ---------------------------------------------------------------- the turn

  private async turn(s: Session, prompt: string, run: Run, kind: TurnKind): Promise<string> {
    const signal = run.abort.signal;
    if (kind !== "subagent") { s.running = { startedAt: Date.now(), prompt: prompt.slice(0, 500) }; this.d.store.saveNow(s); }
    const shown = kind === "wake" ? `⏰ ${prompt}` : kind === "resume" ? `↻ ${prompt}` : prompt;
    // A user message answers a pending ask_user question (buttons or free text).
    let question: string | undefined;
    if ((kind === "user" || kind === "steer") && s.pendingQuestion) {
      question = s.pendingQuestion;
      const q = s.items.find((i) => i.id === s.pendingQuestion);
      s.pendingQuestion = undefined;
      if (q && q.kind === "question") { q.answer = prompt.slice(0, 500); this.updateItem(s, q); }
    }
    if (kind === "user") {
      // Rewind: the conversation as it is before this message.
      const id = newId("u");
      (s.checkpoints ??= {})[id] = { epoch: s.epoch ?? 0, index: s.messages.length, tokens: s.contextTokens, ...(s.pendingNotes?.length ? { notes: s.pendingNotes } : {}), ...(question ? { question } : {}) };
      this.addItem(s, { id, kind: "user", text: shown, at: Date.now(), rewind: true });
    } else if (kind === "continue") this.notice(s, "Resumed.", "info");
    else if (kind !== "steer") this.addItem(s, { id: newId("u"), kind: "user", text: shown, at: Date.now() }); // steering: shown when sent
    if (kind !== "subagent") this.clearResume(s);
    const notes = kind !== "subagent" && s.pendingNotes?.length ? s.pendingNotes.join("\n") + "\n\n" : "";
    if (notes) s.pendingNotes = undefined;
    if (kind === "continue") {
      // The conversation goes on as it stands (it ends with tool results or the user's message);
      // only notes, or a finished answer, need a message to answer.
      const last = s.messages.at(-1);
      if (notes || !last || (last.role === "assistant" && !last.tool_calls?.length)) s.messages.push({ role: "user", content: `${notes}[Climber: the user pressed Resume; go on with the task.]` });
    } else s.messages.push({ role: "user", content: notes + (kind === "wake" ? `[Notification from your timers/watchers or background subagents — not typed by the user]\n${prompt}` : prompt) });
    this.emit(s.id, { type: "status", status: { ...run.status } });
    // Title from the first request right away (in parallel), not after a possibly long first turn.
    if (kind === "user") void this.maybeTitle(s, prompt);

    let llm = await this.waitForLlm(s, run, signal);
    let finalText = "";
    let ok = true;
    if (!llm) { this.notice(s, "Cancelled.", "warn"); this.emit(s.id, { type: "turn-end", text: "", ok: false }); return ""; }
    this.lastModel = { id: llm.info.label ?? llm.info.id, contextSize: llm.info.contextSize, vision: llm.info.vision, compactionPct: llm.info.compactionPct, maxParallelSubagents: llm.info.maxParallelSubagents };
    this.subagents.limit = this.subagentLimit(llm.info);
    run.status.model = llm.info.id;
    run.status.ctx = this.ctx(s.contextTokens);
    if (kind !== "subagent") s.model = llm.info.label ?? llm.info.id;

    const mcp = await this.mcpTools(llm.info.name ?? llm.info.id);
    const host: ToolHost = {
      ws: this.ws(s),
      skills: loadSkills(s.workspaceRoot),
      remember: (note) => this.d.memory.add(note),
      extra: [...mcp.extras, ...this.sessionTools(s, run, () => llm!, kind)],
    };
    const tools = toolSpecs(host);
    const maxRounds = this.d.maxToolRounds || Infinity;
    // The system prompt is the start of every request: if it changes, the engine has to process the
    // whole context again. So the memory is read once per turn (a note saved during the turn is in
    // the conversation anyway), and the status panel is not part of it (see maybeCompact).
    const memory = await this.d.memory.get().catch(() => "");
    const runStarted = Date.now();
    const endHooks = kind === "subagent" ? [] : hooksFor(this.d.hooks, "turnEnd", s.workspaceRoot);
    let retries = 0, checkedEdits = 0, failing = false;
    // Loop check (instead of a fixed limit of rounds) and recovery from failed model requests.
    const loops = new LoopCheck();
    const recoverDelays = this.d.recoverDelaysMs ?? [5_000, 15_000, 30_000];
    let recoveries = 0, round = 0, steered = false;

    for (;;) try {
      for (; ; round++) {
        if (signal.aborted) break;
        if (round >= maxRounds) {
          this.notice(s, `Stopped after ${maxRounds} tool rounds (maxToolRounds in the local config).`, "warn", kind === "subagent" ? undefined : "resume");
          break;
        }
        await this.maybeCompact(s, llm, run, signal);

        if (round > 0 && this.takeSteer(s, run)) steered = true;
        const system = buildSystemPrompt({
          workspaceRoot: s.workspaceRoot, modelId: llm.info.id, skills: host.skills, memory, summary: s.summary,
          extra: [
            ...mcp.instructions,
            ...(s.hostAccess ? ["Scope: the whole computer for this session (the user opted in; Climber calls it scope \"computer\"): file tools accept absolute paths outside the workspace, and shell commands are not sandboxed (full environment, no workspace boundary). Still work inside the workspace unless the task needs more, and say so when you touch anything outside it."] : []),
            ...(kind === "subagent" ? ["You are a subagent: do the task you were given and finish with a concise report for the agent that started you. You cannot ask the user questions."] : []),
          ],
        });
        const messages: ChatMessage[] = [{ role: "system", content: system }, ...s.messages];

        const res = await this.streamWithRetry(s, run, () => llm!, async () => { llm = (await this.d.getLlm(true)) ?? llm; }, messages, tools, signal);
        recoveries = 0; // the model answered: a later failure gets its three tries again
        s.contextTokens = res.promptTokens + res.completionTokens;
        this.setStatus(s, run, { ctx: this.ctx(s.contextTokens), tokPerSec: res.tokPerSec ?? run.status.tokPerSec });

        s.messages.push({ role: "assistant", content: res.content || null, ...(res.toolCalls.length ? { tool_calls: res.toolCalls } : {}) });
        this.d.store.save(s);

        if (!res.toolCalls.length) {
          if (run.steer?.length && !signal.aborted) continue; // the user sent something meanwhile: answer it too
          // turnEnd hooks with "retry": while they fail, the agent gets the output and goes on.
          const edits = run.edits ?? 0;
          const checks = endHooks.filter((h) => h.retry > 0 && (h.always ? edits > checkedEdits || !retries : edits > checkedEdits));
          if (checks.length && !signal.aborted) {
            checkedEdits = edits;
            const problems: string[] = [];
            let left = 0;
            for (const h of checks) {
              const r = await this.showHook(s, run, "turnEnd", h, this.hookVars(s, { summary: res.content.slice(0, 500) }), signal);
              if (r.ok || signal.aborted) continue;
              problems.push(`"${hookLabel(h)}" (${r.summary}):\n${clipOutput(r.output)}`);
              left = Math.max(left, h.retry - retries);
            }
            if (signal.aborted) break;
            failing = problems.length > 0;
            if (failing && left > 0) {
              retries++;
              s.messages.push({ role: "user", content: `[Automatic check of the user after your work, not typed by the user. It failed; fix the cause, then finish:]\n${problems.join("\n\n")}` });
              continue;
            }
          }
          if (failing) { failing = false; this.notice(s, `A turnEnd check still fails after ${retries} more attempt(s).`, "warn"); }
          finalText = res.content;
          for (const h of endHooks) {
            if (h.retry > 0 || (!h.always && !edits) || signal.aborted) continue;
            await this.showHook(s, run, "turnEnd", h, this.hookVars(s, { summary: finalText.slice(0, 500) }), signal);
          }
          if (run.steer?.length && !signal.aborted) continue; // sent while a hook ran
          if (!finalText.trim()) this.notice(s, res.finishReason === "length" ? "The model hit its output limit." : "The model returned an empty answer.", "warn");
          break;
        }

        // Run the calls. Consecutive spawn_subagent calls start together: the queue decides how many of
        // them work at once, and the main agent goes on when the last one is done.
        const results: ToolRun[] = new Array(res.toolCalls.length);
        for (let i = 0; i < res.toolCalls.length;) {
          const call = res.toolCalls[i];
          if (signal.aborted) { results[i++] = { result: "[cancelled by the user]" }; continue; }
          if (call.function.name === "spawn_subagent") {
            let j = i;
            while (j < res.toolCalls.length && res.toolCalls[j].function.name === "spawn_subagent") j++;
            const out = await Promise.all(res.toolCalls.slice(i, j).map((c) => this.runTool(s, run, host, c.function.name, c.function.arguments, signal)));
            for (const o of out) results[i++] = o;
          } else {
            results[i] = await this.runTool(s, run, host, call.function.name, call.function.arguments, signal);
            i++;
          }
        }
        const images: string[] = [];
        res.toolCalls.forEach((call, i) => {
          s.messages.push({ role: "tool", tool_call_id: call.id, content: results[i].result });
          if (results[i].attach) images.push(results[i].attach!);
        });
        if (images.length) {
          s.messages.push({ role: "user", content: [{ type: "text", text: "[Screenshot(s) from the tool call above — not typed by the user]" }, ...images.map((url): ContentPart => ({ type: "image_url", image_url: { url } }))] });
        }
        this.d.store.save(s);
        if (results.some((r) => r.stop)) break;

        // Going round in circles? A sign goes to the side model; without it, clear cases stop.
        const sign = loops.round(res.toolCalls.map((c, i) => ({ name: c.function.name, args: c.function.arguments, line: results[i].line ?? c.function.name, error: results[i].error })), run.edits ?? 0, steered);
        steered = false;
        const stuck = sign && !signal.aborted ? await this.checkLoop(s, run, sign, loops) : null;
        if (stuck) {
          this.notice(s, `Stopped: the agent seems to be stuck (${stuck}).`, "warn", kind === "subagent" ? undefined : "resume");
          s.pendingNotes = [...(s.pendingNotes ?? []), `[Climber stopped your previous turn: a check found you were probably stuck (${stuck}). If you go on, try a different approach instead of repeating the same steps.]`];
          if (kind === "subagent") finalText = `Stopped: the subagent seemed to be stuck (${stuck}).`;
          else this.needsYou(s, `stopped, seems stuck: ${stuck}`);
          break;
        }
      }
      break;
    } catch (err) {
      if (signal.aborted) break;
      const msg = err instanceof Error ? err.message : String(err);
      // The conversation is intact (a failed request adds nothing), so trying again repeats nothing.
      if (recoveries < recoverDelays.length && recoverable(err)) {
        const wait = recoverDelays[recoveries++];
        this.notice(s, `Model request failed: ${msg}. Trying again in ${Math.round(wait / 1000)} s (${recoveries} of ${recoverDelays.length}).`, "warn");
        this.setStatus(s, run, { phase: "waiting", line: `model request failed — trying again in ${Math.round(wait / 1000)} s` });
        await sleep(wait, signal);
        if (signal.aborted) break;
        llm = (await this.d.getLlm(true).catch(() => null)) ?? llm;
        if (tooLong(err)) await this.maybeCompact(s, llm, run, signal, true).catch(() => false);
        continue;
      }
      ok = false;
      this.notice(s, `Model request failed: ${msg}`, "error", kind === "subagent" ? undefined : "resume");
      if (kind !== "subagent") this.needsYou(s, `model request failed: ${msg}`);
      break;
    }
    if (signal.aborted) {
      ok = false;
      // Sent while working, then stopped: the model sees it with the next message.
      const left = run.steer?.splice(0) ?? [];
      if (left.length) s.pendingNotes = [...(s.pendingNotes ?? []), `[Sent by the user while you were working, before they stopped you:]\n${left.join("\n\n")}`];
      this.notice(s, s.running?.paused ? `Paused: ${s.running.paused}. It continues when the workspace is open again.` : "Cancelled.", "warn");
    }

    this.emit(s.id, { type: "turn-end", text: finalText, ok });
    return finalText;
  }

  /** One model call; network failures pause and retry with backoff (spec: workstation down). */
  private async streamWithRetry(
    s: Session, run: Run, llm: () => Llm, rediscover: () => Promise<void>,
    messages: ChatMessage[], tools: ReturnType<typeof toolSpecs>, signal: AbortSignal,
  ): Promise<StreamResult> {
    // Context while the call runs: the last exact count, or an estimate of what is sent, if larger.
    let promptEstimate = Math.max(s.contextTokens, approxTokens(messages, tools));
    this.setStatus(s, run, { ctx: this.ctx(promptEstimate) });
    for (let attempt = 0; ; attempt++) {
      type TextItem = Extract<TranscriptItem, { kind: "thinking" | "assistant" }>;
      const live: { thinking: TextItem | null; answer: TextItem | null } = { thinking: null, answer: null };
      let reasoningTail = "";
      const pending = { text: "", think: "" };
      let flushTimer: NodeJS.Timeout | null = null;
      const flush = () => {
        flushTimer = null;
        if (pending.think && live.thinking) { this.emit(s.id, { type: "delta", id: live.thinking.id, field: "text", text: pending.think }); pending.think = ""; }
        if (pending.text && live.answer) { this.emit(s.id, { type: "delta", id: live.answer.id, field: "text", text: pending.text }); pending.text = ""; }
        const line = run.status.phase === "thinking" ? reasoningTail.replace(/\s+/g, " ").trim().slice(-140) : run.status.line;
        this.setStatus(s, run, { line });
      };
      const schedule = () => { if (!flushTimer) flushTimer = setTimeout(flush, 80); };
      const flushNow = () => { if (flushTimer) { clearTimeout(flushTimer); flush(); } };
      this.unsent.set(s.id, flushNow);
      let preparing = "";
      // Until the first token: the engine is busy with another request or reads the prompt (all of it
      // after a restart or a model switch, which can take minutes). It only counts as thinking when it does.
      this.setStatus(s, run, { phase: "reading", line: "waiting for the model…", reading: undefined });
      try {
        const res = await llm().stream(messages, tools, {
          onPrompt: (p) => {
            if (run.status.phase !== "reading") return;
            const r = run.status.reading = readingState(p);
            promptEstimate = p.total; // the exact count
            run.status.ctx = this.ctx(p.total);
            run.status.line = ["reading the prompt… " + r.pct + "%", r.tokPerSec ? `${Math.round(r.tokPerSec).toLocaleString("en-US")} tokens/s` : "", `${shortCount(r.done)} of ${shortCount(r.total)} tokens`].filter(Boolean).join(" · ");
            schedule();
          },
          onReasoning: (t) => {
            if (run.status.phase === "reading") run.status.phase = "thinking";
            if (!live.thinking) live.thinking = this.addItem(s, { id: newId("t"), kind: "thinking", text: "", at: Date.now() }) as TextItem;
            live.thinking.text += t; pending.think += t;
            reasoningTail = (reasoningTail + t).slice(-400);
            schedule();
          },
          onContent: (t) => {
            if (!live.answer) {
              live.answer = this.addItem(s, { id: newId("a"), kind: "assistant", text: "", at: Date.now() }) as TextItem;
              run.status.phase = "writing"; run.status.line = "writing…";
            }
            live.answer.text += t; pending.text += t;
            schedule();
          },
          onToolCallStart: (name) => { preparing = name; run.status.phase = "tool"; run.status.line = `preparing ${name}…`; schedule(); },
          onProgress: (n, rate) => {
            run.status.tokPerSec = rate;
            run.status.ctx = this.ctx(promptEstimate + n); // live: estimated prompt + generated so far
            // A long tool call (e.g. writing a big file) shows that it is still moving.
            if (run.status.phase === "tool" && preparing) run.status.line = `preparing ${preparing}… ${n.toLocaleString("en-US")} tokens`;
            schedule();
          },
        }, signal, { thinking: s.thinking });
        flushNow();
        if (live.thinking || live.answer) this.d.store.save(s);
        return res;
      } catch (err) {
        flushNow();
        if (signal.aborted || !isTransient(err)) throw err;
        // Drop the half-streamed output of the failed attempt.
        for (const it of [live.thinking, live.answer]) if (it) it.text += " [interrupted: connection lost]";
        if (live.thinking || live.answer) { for (const it of [live.thinking, live.answer]) if (it) this.updateItem(s, it); }
        const wait = Math.min(30_000, (this.d.retryBaseMs ?? 1000) * 2 ** attempt);
        if (attempt === 0) this.notice(s, `Lost the connection to the workstation (${err instanceof Error ? err.message : err}). Retrying until it is back.`, "warn");
        this.setStatus(s, run, { phase: "waiting", line: `workstation unreachable — retrying in ${Math.round(wait / 1000)} s` });
        await sleep(wait, signal);
        if (signal.aborted) throw err;
        await rediscover();
      } finally { this.unsent.delete(s.id); }
    }
  }

  private async runTool(s: Session, run: Run, host: ToolHost, name: string, rawArgs: string, signal: AbortSignal): Promise<ToolRun> {
    const item: ToolItem = { id: newId("tool"), kind: "tool", at: Date.now(), name, title: name, status: "running", summary: "" };
    const r = await this.execTool(item, s, run, host, name, rawArgs, signal);
    // For the loop check: one line per call, and the error of a failed one.
    r.line = `${item.title}${item.summary ? ` → ${item.summary}` : ""}`.replace(/\s+/g, " ").slice(0, 200);
    if (item.status === "error") r.error = (item.summary || "error").slice(0, 200);
    return r;
  }

  private async execTool(item: ToolItem, s: Session, run: Run, host: ToolHost, name: string, rawArgs: string, signal: AbortSignal): Promise<ToolRun> {
    let args: Record<string, any>;
    try { args = rawArgs.trim() ? JSON.parse(rawArgs) : {}; }
    catch (e) {
      item.status = "error"; item.summary = "invalid arguments";
      this.addItem(s, item);
      return { result: `Error: the tool arguments were not valid JSON (${(e as Error).message}). Call the tool again with valid JSON.` };
    }
    item.title = toolTitle(name, args);
    if (typeof args.command === "string") item.command = args.command;
    if (typeof args.path === "string") item.path = args.path;
    if (name === "spawn_subagent") item.subagent = { id: "", task: String(args.task ?? "") };
    this.addItem(s, item);
    this.setStatus(s, run, { phase: "tool", line: item.title });
    this.d.journal.checkpoint(s.id, name);

    let prepared: PreparedCall;
    try { prepared = await prepareCall(name, args, host, item); }
    catch (e) {
      const msg = (e as Error).message;
      item.status = "error"; item.summary = msg;
      this.updateItem(s, item);
      this.d.journal.append({ type: "tool", sessionId: s.id, tool: name, ok: false, atMs: Date.now() });
      return { result: `Error: ${msg}` };
    }

    if (name === "run_shell" && prepared.approval) {
      const refused = await this.beforeCommand(s, run, String(args.command), prepared.approval, signal);
      if (refused !== null) {
        item.status = "denied"; item.summary = `blocked by a hook: ${refused.split("\n")[0].slice(0, 120)}`;
        this.updateItem(s, item);
        this.d.journal.append({ type: "tool", sessionId: s.id, tool: name, ok: false, atMs: Date.now() });
        return { result: `A rule of the user (hook) blocked this command: ${refused}\nDo not work around it; explain what you wanted to do or ask how to proceed.` };
      }
    }

    let hunks: boolean[] | undefined;
    if (prepared.approval) {
      item.diff = prepared.approval.diff;
      const answer = await this.approve(s, run, item, prepared.approval);
      if (answer.decision !== "approved") {
        item.status = "denied";
        item.summary = answer.decision === "expired" ? "no answer within 5 minutes — task paused" : answer.decision === "cancelled" ? "cancelled" : "denied by the user";
        this.updateItem(s, item);
        this.d.journal.append({ type: "tool", sessionId: s.id, tool: name, ok: false, atMs: Date.now() });
        if (answer.decision === "expired") {
          this.notice(s, "An approval expired after 5 minutes, so the task is paused. Send a message to continue.", "warn");
          return { result: "The approval request expired (no answer within 5 minutes). The task is paused.", stop: true };
        }
        return { result: "The user denied this action. Do not retry it; explain what you wanted to do or ask how to proceed." };
      }
      hunks = answer.hunks;
    }

    item.status = "running";
    this.updateItem(s, item);
    this.setStatus(s, run, { phase: "tool", line: item.title });
    let out: ToolOutput & { attach?: string; image?: string };
    try {
      let pendingOut = "";
      let t: NodeJS.Timeout | null = null;
      out = await prepared.execute(signal, (chunk) => {
        pendingOut += chunk;
        if (!t) t = setTimeout(() => {
          t = null;
          this.emit(s.id, { type: "delta", id: item.id, field: "detail", text: pendingOut });
          const last = pendingOut.trim().split(/\r?\n/).pop() ?? "";
          if (last) this.setStatus(s, run, { line: `${item.title} · ${last.slice(0, 100)}` });
          pendingOut = "";
        }, 150);
      }, { hunks });
      if (t) clearTimeout(t);
    } catch (e) {
      out = { result: `Error: ${(e as Error).message}`, summary: (e as Error).message, isError: true };
    }
    if (out.background) {
      this.d.journal.append({ type: "tool", sessionId: s.id, tool: name, ok: true, atMs: Date.now() });
      return { result: out.result };
    }
    item.status = out.isError ? "error" : "ok";
    item.summary = out.summary;
    if (out.detail !== undefined) item.detail = out.detail.length > 200_000 ? out.detail.slice(-200_000) : out.detail;
    if (out.image) {
      // The picture is stored once as a blob; the row refers to it (clients fetch it when shown).
      try { item.imageRef = this.d.blobs ? this.d.blobs.putDataUrl(out.image) : undefined; } catch { /* not a data URL: not kept */ }
    }
    if (out.snapshot) item.undo = out.snapshot;
    this.updateItem(s, item);
    this.d.journal.append({ type: "tool", sessionId: s.id, tool: name, ok: !out.isError, atMs: Date.now() });
    if (!out.isError && (name === "write_file" || name === "edit_file")) {
      this.audit("diff-applied", `${s.id}: ${out.summary}`);
      run.edits = (run.edits ?? 0) + 1;
      out.result += await this.afterEdit(s, run, item, String(args.path), signal);
    }
    if (name === "run_shell") this.audit("shell", `${s.id}: ${args.command} → ${out.summary}`);
    return { result: out.result, attach: out.attach, stop: out.stop };
  }

  private async approve(s: Session, run: Run, item: ToolItem, info: ApprovalInfo): Promise<{ decision: Decision; hunks?: boolean[] }> {
    // "Allow all" (the user's explicit choice): everything runs without asking, except what guards the
    // user's own rules (Climber's settings, a failed beforeCommand hook).
    if (s.approvalMode === "all" && !info.always?.length) { this.record(s, "approved", "allow-all", info); item.approvedBy = "all"; return { decision: "approved" }; }
    if (s.approvalMode === "all") info = { ...info, forceManual: info.always };
    // A status timer's check: what the user approved for an earlier check of this timer runs again.
    const timer = s.timerId ? this.d.watchers?.get(s.timerId) : undefined;
    const timerKey = timer ? `${info.kind}\n${info.command ?? info.path ?? info.title}` : "";
    if (timer && !info.always?.length && timer.approved?.includes(timerKey)) { this.record(s, "approved", "timer (approved before)", info); item.approvedBy = "timer"; return { decision: "approved" }; }
    if (s.approvalMode === "auto" && !info.forceManual?.length && info.kind !== "status") {
      // Edits apply directly; screenshots only go to the user's own model and are not kept unless stored.
      if (info.kind === "edit" || info.kind === "screenshot") { this.record(s, "approved", "auto-mode", info); item.approvedBy = "auto"; return { decision: "approved" }; }
      const side = info.kind === "shell" && info.command ? await this.d.sideModel?.().catch(() => null) : null;
      if (side && info.command) {
        this.setStatus(s, run, { phase: "approval", line: `checking command with the side model…` });
        const verdict = await assessCommand(info.command, `${side.endpoint.replace(/\/$/, "")}/chat/completions`, side.timeoutMs, fetch, side.id, side.headers, { workspaceRoot: s.workspaceRoot, shell: shellKind() }, this.d.retryBaseMs);
        if (verdict === "approve") { this.record(s, "approved", "side-model", info); item.approvedBy = "side-model"; return { decision: "approved" }; }
        info = { ...info, forceManual: [verdict === "deny" ? "the side model flagged this command" : "the side model was unsure"] };
      }
    }
    item.status = "waiting";
    this.updateItem(s, item);
    const { approval, decision, decidedBy, hunks } = this.d.approvals.request(s.id, item.id, info);
    this.setStatus(s, run, { phase: "approval", line: `waiting for approval: ${info.summary}` });
    this.emit(s.id, { type: "approval", approval });
    this.needsYou(s, `approval: ${info.summary}`);
    const d = await decision;
    this.record(s, d, decidedBy(), info);
    if (d === "approved") item.approvedBy = "user";
    if (timer && d === "approved" && !info.always?.length && !timer.approved?.includes(timerKey)) {
      timer.approved = [...(timer.approved ?? []), timerKey];
      this.d.watchers?.update(timer);
    }
    this.emit(s.id, { type: "approval-done", id: approval.id, decision: d, by: decidedBy() });
    return { decision: d, hunks: hunks() };
  }

  private record(s: Session, d: Decision, by: string, info: ApprovalInfo): void {
    const text = `approval ${d} by ${by}: ${info.summary}`;
    this.d.journal.append({ type: "intent", sessionId: s.id, description: text, atMs: Date.now() });
    this.audit(`approval-${d}`, `${s.id}: ${info.kind} ${info.summary} (by ${by})`);
  }

  /** Pending approvals of a session, including those of its subagents (shown on the subagent's row). */
  pendingApprovals(sessionId: string): PendingApproval[] {
    const own = this.d.approvals.forSession(sessionId);
    const children = [...this.childItem.entries()].filter(([, l]) => l.parentId === sessionId)
      .flatMap(([child, l]) => this.d.approvals.forSession(child).map((a) => ({ ...a, toolItemId: l.itemId, subItemId: a.toolItemId, title: `Subagent: ${a.title}` })));
    return [...own, ...children];
  }

  // ---------------------------------------------------------------- session tools

  private async mcpTools(modelId: string): Promise<{ extras: ExtraTool[]; instructions: string[] }> {
    const relay = this.d.relay;
    if (!relay) return { extras: [], instructions: [] };
    try {
      if (!this.mcpCache || this.mcpCache.model !== modelId || Date.now() - this.mcpCache.at > 120_000) {
        const r = await relay.call<{ tools: any[]; instructions: string[] }>("mcp/tools", { model: modelId }, 15_000);
        this.mcpCache = { at: Date.now(), model: modelId, tools: r.tools ?? [], instructions: r.instructions ?? [] };
      }
    } catch { if (!this.mcpCache) return { extras: [], instructions: [] }; }
    const extras = this.mcpCache.tools.map((t): ExtraTool => ({
      spec: { type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } },
      prepare: (args) => {
        const exec = async (): Promise<ToolOutput> => {
          const r = await relay.call<{ text: string; isError?: boolean }>("mcp/call", { server: t.server, tool: t.tool, args }, 120_000);
          const text = r.text.length > 30_000 ? r.text.slice(0, 30_000) + "\n… [truncated]" : r.text;
          const first = r.text.split("\n").find((l) => l.trim()) ?? "";
          return { result: text, summary: `${r.isError ? "error: " : ""}${first.slice(0, 100)}`, detail: text, isError: r.isError };
        };
        if (t.readOnly) return { execute: exec };
        const argText = JSON.stringify(args);
        return {
          approval: { kind: "mcp", title: `Use ${t.name}`, summary: `${t.name} ${argText.slice(0, 100)}`, command: `${t.name} ${argText}`, detail: JSON.stringify(args, null, 2) },
          execute: exec,
        };
      },
    }));
    return { extras, instructions: this.mcpCache.instructions };
  }

  private sessionTools(s: Session, run: Run, llm: () => Llm, kind: TurnKind): ExtraTool[] {
    const tools: ExtraTool[] = [];
    const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[], prepare: ExtraTool["prepare"]): ExtraTool =>
      ({ spec: { type: "function", function: { name, description, parameters: { type: "object", properties, required } } }, prepare });

    // Clarifying questions (spec: questionnaire flows in VS Code and on the device, with push).
    if (kind !== "subagent") {
      tools.push(fn("ask_user", "Ask the user a question when you need a decision or clarification you cannot get from the workspace — instead of guessing. Give `options` when there are a few clear choices (shown as buttons; the user can still type something else). Your turn ends after the question; the answer arrives as the next user message. Ask one question at a time.",
        { question: { type: "string", description: "The question, short and self-contained" }, options: { type: "array", items: { type: "string" }, description: "Optional answer choices (2–6, short)" } }, ["question"],
        (a) => ({ execute: async () => {
          const text = String(a.question ?? "").trim().slice(0, 2000);
          if (!text) throw new Error("question is empty");
          const options = Array.isArray(a.options) ? a.options.map((o: unknown) => String(o).trim().slice(0, 120)).filter(Boolean).slice(0, 6) : [];
          const item = this.addItem(s, { id: newId("q"), kind: "question", text, at: Date.now(), ...(options.length ? { options } : {}) });
          s.pendingQuestion = item.id;
          this.d.store.saveNow(s);
          this.needsYou(s, `question: ${text.slice(0, 300)}`);
          return { result: "The question is shown to the user. Your turn ends now; their answer arrives as the next user message.", summary: "waiting for your answer", stop: true };
        } })));
    }

    // Status panel (separate from the transcript).
    tools.push(fn("update_status", "Write the session's status panel (shown above the chat, separate from the transcript). Use it at meaningful progress or phase changes in long tasks, or when the user asks for status — not after every step.",
      { phase: { type: "string", description: "Short phase name, e.g. \"benchmarking 3/8\"" }, text: { type: "string", description: "One or two sentences of clean progress status" },
        progress: { type: "number", description: `Optional: overall progress in percent (0-100), shown as a bar. ${PROGRESS_RULE}` } }, ["phase", "text"],
      (a) => ({ execute: async () => {
        const text = String(a.text ?? "").slice(0, 1000);
        // A bar only for a percentage the agent gives on purpose, never one guessed from the text.
        const progress = percent(a.progress);
        const entry: StatusEntry = { at: Date.now(), phase: String(a.phase ?? "").slice(0, 80), text, ...(progress !== undefined ? { progress } : {}) };
        s.panel = [...(s.panel ?? []), entry].slice(-50);
        s.lastStatusAt = entry.at;
        this.d.store.save(s);
        this.d.emit(s.parentId ?? s.id, { type: "panel", entries: s.panel });
        return { result: "status panel updated", summary: `${entry.phase}: ${entry.text.slice(0, 80)}` };
      } })));
    // Timers and watchers (notify only).
    const watchers = this.d.watchers;
    if (watchers && kind !== "subagent") {
      tools.push(fn("set_timer", "Set a timer that wakes this session with your note after some minutes (notify only: any action still needs approval).",
        { minutes: { type: "number" }, note: { type: "string", description: "What to do or check when it fires" }, repeat: { type: "boolean", description: "Fire again every `minutes`" } }, ["minutes", "note"],
        (a) => ({ execute: async () => {
          const ms = Math.max(0.1, Number(a.minutes) || 1) * 60_000;
          const w = await watchers.add({ sessionId: s.id, kind: "timer", target: `${a.minutes} min`, note: String(a.note ?? ""), fireAt: Date.now() + ms, everyMs: a.repeat ? ms : undefined });
          return { result: `timer ${w.id} set for ${a.minutes} min${a.repeat ? " (repeating)" : ""}`, summary: `timer ${w.id}: ${a.minutes} min` };
        } })));
      tools.push(fn("status_timer", "Repeating status check, e.g. for a long download, build or job: every `every_minutes` (at least 1) a short check runs the `task` (it may use tools) and its one-line result goes to the status panel, not the chat. Checks are skipped while this chat is working. A check that answers \"DONE: …\" ends the timer; cancel_watcher ends it too.",
        { label: { type: "string", description: "Short name shown in the status panel, 2-4 words, e.g. \"Qwen3-8B download\"" },
          every_minutes: { type: "number", description: "Interval, at least 1" }, for_minutes: { type: "number", description: "Stop after this long (default 120, at most 1440)" },
          task: { type: "string", description: "What each check does and reports, self-contained, e.g. \"Report the size of models/qwen5.gguf against 29.7 GB and the download speed\"" } }, ["every_minutes", "task"],
        (a) => ({ execute: async () => {
          const w = await this.createStatusTimer(s, { everyMin: Number(a.every_minutes), forMin: a.for_minutes === undefined ? undefined : Number(a.for_minutes), task: String(a.task ?? ""), label: typeof a.label === "string" ? a.label : undefined, by: "agent" });
          return { result: `status timer ${w.id}: every ${w.everyMs! / 60_000} min until ${new Date(w.until!).toLocaleTimeString()}; results go to the status panel`, summary: `${w.id}: every ${w.everyMs! / 60_000} min` };
        } })));
      tools.push(fn("watch", "Watch a file (in the workspace), a process (name or PID) or a URL, and wake this session when it changes (file modified, process started/exited, URL status changed).",
        { kind: { type: "string", enum: ["file", "process", "url"] }, target: { type: "string" }, note: { type: "string" }, repeat: { type: "boolean", description: "Keep watching after the first change" } }, ["kind", "target", "note"],
        (a) => {
          const k = String(a.kind) as WatchKind;
          if (!["file", "process", "url"].includes(k)) throw new Error("kind must be file, process or url");
          const target = k === "file" ? this.ws(s).resolve(String(a.target)) : String(a.target);
          if (k === "url" && !/^https?:\/\//i.test(target)) throw new Error("url must start with http:// or https://");
          return { execute: async () => {
            const w = await watchers.add({ sessionId: s.id, kind: k, target, note: String(a.note ?? ""), repeat: Boolean(a.repeat) });
            return { result: `watcher ${w.id} on ${k} ${target} (now: ${w.state})`, summary: `watching ${k} ${String(a.target)} (${w.state})` };
          } };
        }));
      tools.push(fn("list_watchers", "List this session's timers and watchers.", {}, [],
        () => ({ execute: async () => {
          const list = watchers.list(s.id);
          return { result: list.length ? list.map((w) => `${w.id}: ${w.kind} ${w.target}${w.fireAt ? ` at ${new Date(w.fireAt).toLocaleTimeString()}` : ""} — ${w.note}`).join("\n") : "none", summary: `${list.length} active` };
        } })));
      tools.push(fn("cancel_watcher", "Cancel a timer or watcher by id.", { id: { type: "string" } }, ["id"],
        (a) => ({ execute: async () => {
          const w = watchers.get(String(a.id));
          const ok = watchers.cancel(String(a.id), s.id);
          if (ok && w?.status) this.timerEnded(w, "stopped by the agent");
          return { result: ok ? "cancelled" : "no such timer/watcher in this session", summary: ok ? `cancelled ${a.id}` : "not found", isError: !ok };
        } })));
    }

    // Subagents (same sandbox and approvals; nested display).
    if (kind !== "subagent") {
      // The workstation decides per model whether the main agent waits for subagents (default) or continues.
      const background = llm().info.subagentMode === "continue";
      const n = this.subagentLimit(llm().info);
      const queue = `At most ${n} subagent${n === 1 ? " works" : "s work"} at the same time; you may start more in one turn: the others wait in a queue and run in the order you started them`;
      tools.push(fn("spawn_subagent", "Start a subagent with its own context for a well-defined subtask (research, a self-contained change, a review). It has the same tools and approval rules. " + (background
        ? `It runs in the background: you continue right away, and its report arrives later as a notification message. ${queue}. Do not redo its task meanwhile, and avoid editing the same files.`
        : `It returns a report. ${queue}, and you continue with all their reports once the last one is done. Subagents do not see each other's reports.`),
        { task: { type: "string", description: "Complete, self-contained instructions" } }, ["task"],
        (a, row) => ({ execute: async (signal) => {
          const task = String(a.task ?? "");
          if (!background) return this.runSubagent(s, run, task, row!, signal);
          void this.backgroundSubagent(s, run, task, row!);
          return { result: "The subagent runs in the background; its report arrives later as a notification message. Continue with other work.", summary: "", background: true };
        } })));
    }

    // Read another chat by its ID (/id): chats of the same project freely; chats of other projects
    // only with approval per request, also in auto mode (spec).
    if (kind !== "subagent") {
      tools.push(fn("read_chat", "Read another Climber chat (session) by its ID, e.g. one the user copied with /id (looks like s-xxxxxxxx-xxxxxx): its messages, your replies there, questions and answers, and one line per tool call. Chats of this project are read directly; a chat of another project needs the user's approval. Use it when the user refers to another chat or session.",
        { id: { type: "string", description: "The chat's session ID" }, max_chars: { type: "integer", description: "Limit (default 30000); longer transcripts keep the start and the end" } }, ["id"],
        async (a) => {
          const id = String(a.id ?? "").trim().replace(/^["'`]|["'`]$/g, "");
          if (!/^s-[a-z0-9]+-[a-z0-9]+$/i.test(id)) throw new Error(`"${id}" is not a chat ID (they look like s-xxxxxxxx-xxxxxx; /id shows one)`);
          let other: Session | undefined = this.d.store.get(id);
          if (!other && this.d.relay) {
            const r = await this.d.relay.call<{ data: string | null }>("history/get", { id }).catch(() => null);
            if (r?.data) try { other = JSON.parse(r.data) as Session; } catch { /* unreadable */ }
          }
          if (!other) throw new Error(`no chat with the ID ${id} on this laptop or in the workstation history`);
          const target = other;
          const limit = Math.max(2000, Math.min(200_000, Number(a.max_chars) || 30_000));
          const norm = (p: string) => resolve(p).replace(/[\\/]+$/, "").toLowerCase();
          const sameProject = norm(target.workspaceRoot) === norm(s.workspaceRoot);
          const execute = async (): Promise<ToolOutput> => {
            const text = transcriptText(target, limit);
            if (target.id !== s.id) this.audit("chat-read", `${s.id} read ${target.id}${sameProject ? "" : " (other project, approved)"}`);
            return { result: text, summary: `"${target.title}" · ${target.items.filter((i) => i.kind === "user").length} message(s)` };
          };
          if (sameProject) return { execute };
          const where = basename(target.workspaceRoot) || target.workspaceRoot;
          return {
            approval: {
              kind: "read", title: `Read the chat "${target.title}"`, summary: `read the chat "${target.title}" (${target.id})`,
              command: `read_chat ${target.id}`,
              detail: `${target.id} · ${where} · ${target.items.filter((i) => i.kind === "user").length} message(s)${target.archived ? " · archived" : ""}`,
              forceManual: ["reads a chat from another project"],
            },
            execute,
          };
        }));
    }

    // Climber's own config files: read with secrets masked; every change is a human decision (also in
    // allow-all mode and for timers), checked before it is saved.
    const configs = this.d.configs;
    if (kind !== "subagent" && configs) {
      const whichProp = { type: "string", enum: ["local", "relay"], description: '"local": the laptop\'s config; "relay": the workstation relay\'s config' };
      tools.push(fn("read_config", `Read Climber's own configuration. "local" is the laptop's config (~/.climber/config.json: relay address, models, side model, shell, hooks, limits); "relay" is the workstation relay's config (relay.config.json: model engines with their context sizes and thinking levels, the switch hook, the side model, MCP tool servers). Secret values (API keys, tokens, passwords) show as ${MASK}. Use it when the user asks about the configuration or wants it changed; change it with edit_config, never with write_file or run_shell.`,
        { which: whichProp }, ["which"],
        (a) => ({ execute: async () => {
          const w = configWhich(a.which);
          const c = await configs.get(w);
          const text = c.exists ? maskSecrets(c.text) : "(the file does not exist yet)";
          return { result: `${c.path}\n\n${text}`, summary: `${configLabel(w)} · ${c.text.split("\n").length} lines` };
        } })));
      tools.push(fn("edit_config", `Propose a change to Climber's configuration (see read_config). Each edit replaces old_text, which must occur exactly once in the file as read_config shows it, with new_text; keep comments and layout. The user always approves it as a diff (also in allow-all mode), it is checked before it is saved, and the old file is kept as a backup. Values shown as ${MASK} cannot be part of an edit: the user changes those with /config-local or /config-relay. Local changes apply when the laptop's sidecar restarts (automatically, once no chat is working); relay changes apply live once no chat is working.`,
        { which: whichProp, edits: { type: "array", description: "Replacements, applied in order", items: { type: "object", properties: { old_text: { type: "string" }, new_text: { type: "string" } }, required: ["old_text", "new_text"] } } }, ["which", "edits"],
        async (a) => {
          const w = configWhich(a.which);
          const cur = await configs.get(w);
          const next = editConfigText(cur.text, a.edits);
          if (next === cur.text) throw new Error("the edits change nothing");
          await configs.check(w, next);
          const label = configLabel(w);
          const reason = "changes Climber's own settings";
          return {
            approval: {
              // No path: there is no workspace file to open a side-by-side diff for; the row shows the diff.
              kind: "edit", title: `Change the ${label}`, summary: `change the ${label}`,
              command: `edit_config ${w}`,
              diff: lineDiff(maskSecrets(cur.text), maskSecrets(next)),
              forceManual: [reason], always: [reason],
            },
            execute: async () => {
              const r = await configs.set(w, next, cur.hash, `the agent in ${s.id}`);
              return { result: r.note, summary: `${label} saved${r.applied === "when-idle" ? " · applies when no chat works" : r.applied === "restart" ? " · sidecar restarts when idle" : ""}` };
            },
          };
        }));
    }

    // Show an image file from the workspace in the chat (and to the model, when it has vision).
    const attachImage = async (full: string, captionIn: string, note = ""): Promise<ToolOutput> => {
      const ws = this.ws(s);
      const mime = IMAGE_TYPES[extname(full).toLowerCase()];
      if (!mime) throw new Error("attach_image supports PNG, JPEG, GIF and WebP files");
      const size = statSync(full).size;
      if (size > 5 * 1024 * 1024) throw new Error(`the image is ${(size / 1048576).toFixed(1)} MB; scale it below 5 MB first`);
      const dataUrl = `data:${mime};base64,${readFileSync(full).toString("base64")}`;
      const rel = ws.rel(full);
      const caption = captionIn.trim() ? captionIn.trim().slice(0, 200) : rel;
      this.audit("image-attached", `${s.id}: ${rel}`);
      const vision = llm().info.vision;
      return {
        result: `${note}${rel} is shown to the user in the chat${vision ? "; the image follows" : " (you cannot see it: the current model has no vision)"}.`,
        summary: `${caption} · ${Math.round(size / 1024)} KB`,
        image: dataUrl,
        ...(vision ? { attach: dataUrl } : {}),
      };
    };
    if (kind !== "subagent") {
      tools.push(fn("attach_image", "Show an image file (PNG, JPEG, GIF, WebP) in the chat, e.g. a screenshot you rendered with a headless browser or a generated chart. The user sees it in VS Code and on their other devices; you see it too when the model has vision. Use this instead of opening the file in a window to capture it.",
        { path: { type: "string", description: "Image file, relative to the workspace" }, caption: { type: "string", description: "Short caption shown with the image" } }, ["path"],
        (a) => ({ execute: async () => attachImage(this.ws(s).resolve(String(a.path ?? "")), typeof a.caption === "string" ? a.caption : "") })));
    }

    // Screenshots (vision models only).
    tools.push(fn("screenshot", "Capture a running window and look at it. No approval for project windows: this workspace's VS Code window (the default), a program started from inside the workspace, and a browser showing a localhost page (put the page in the active tab first); in auto mode no approval at all. To show an image FILE (e.g. a PNG you rendered), do not open it in a window: use attach_image. Screenshots are not kept unless store is true.",
      { window: { type: "string", description: "Part of the window title; omit for this workspace's VS Code window" }, store: { type: "boolean", description: "Keep it in the chat (visible on the user's other devices)" } }, [],
      async (a) => {
        const want = typeof a.window === "string" ? a.window.toLowerCase() : "";
        // Asking for a window that shows an image file of the workspace ("shot.png"): attach the
        // file itself; no window, no approval (models tend to open images just to capture them).
        const asFile = want && IMAGE_TYPES[extname(want.trim()).toLowerCase()] ? findWorkspaceFile(s.workspaceRoot, want.trim()) : null;
        if (asFile) return { execute: () => attachImage(asFile, "", "That is an image file in the workspace, so it was attached directly (next time use attach_image; no window needed). ") };
        if (!llm().info.vision) throw new Error(`the current model (${llm().info.id}) has no vision, so screenshots are blocked`);
        if (process.platform !== "win32") throw new Error("screenshots are only supported on Windows");
        const wins = await listWindows();
        const w = want ? wins.find((x) => x.title.toLowerCase().includes(want)) : wins.find((x) => classifyWindow(x, s.workspaceRoot) === "vscode-workspace");
        if (!w) throw new Error(want ? `no window title contains "${a.window}"; open windows: ${wins.map((x) => x.title).slice(0, 15).join(" | ")}` : "the VS Code window of this workspace was not found");
        const kind = want ? await classifyWindowFull(w, s.workspaceRoot) : "vscode-workspace";
        // The approval names this exact window (pid), and the capture takes that window.
        const shoot = async (): Promise<ToolOutput & { attach: string; image?: string }> => {
          const shot = await captureWindow(w.pid);
          this.audit("screenshot", `${s.id}: ${w.title} [${kind}]${a.store ? " (stored)" : ""}`);
          return { result: `captured "${w.title}" (${shot.width}x${shot.height}); the image follows`, summary: `${w.title} · ${shot.width}×${shot.height}${a.store ? " · stored" : " · not stored"}`, attach: shot.dataUrl, image: a.store ? shot.dataUrl : undefined };
        };
        if (kind !== "other") return { execute: shoot };
        return {
          approval: { kind: "screenshot", title: `Capture the window "${w.title}"`, summary: `screenshot of "${w.title}" (${w.process})${a.store ? " (kept in chat)" : ""}`, command: `screenshot pid ${w.pid} ${w.title}` },
          execute: shoot,
        };
      }));
    return tools;
  }

  /** subagentMode "continue": run after the tool returned, through the same queue; report via wake. */
  private async backgroundSubagent(parent: Session, parentRun: Run, task: string, row: ToolItem): Promise<void> {
    // Recorded in the session, so a restart can tell the agent which ones were lost.
    const entry = { itemId: row.id, task: task.slice(0, 2000), startedAt: Date.now() };
    (parent.backgroundTasks ??= []).push(entry);
    this.d.store.saveNow(parent);
    try {
      const out = await this.runSubagent(parent, parentRun, task, row);
      row.status = out.isError ? "error" : "ok";
      row.summary = out.summary;
      if (out.detail) row.detail = out.detail;
      this.updateItem(parent, row);
      // Stopped with the whole chat: nobody waits for a report.
      if (!out.withChat) this.wake(parent.id, `Background subagent ${out.isError ? "stopped" : "finished"} — task: ${task.split("\n")[0].slice(0, 200)}\n${out.result}`);
    } catch (e) {
      row.status = "error"; row.summary = `failed: ${(e as Error).message}`.slice(0, 160); this.updateItem(parent, row);
    } finally {
      parent.backgroundTasks = (parent.backgroundTasks ?? []).filter((x) => x !== entry);
      if (!parent.backgroundTasks.length) parent.backgroundTasks = undefined;
      this.d.store.saveNow(parent);
    }
  }

  /**
   * After a (re)start: no subagent works or waits any more. Mark the rows that still say so, and tell
   * the main agent about lost background subagents with a notification turn, so nothing is lost silently.
   */
  recoverBackground(): number {
    let n = 0;
    for (const s of this.d.store.all()) {
      const cut = s.items.filter((i): i is ToolItem => i.kind === "tool" && i.name === "spawn_subagent" && ["queued", "running", "waiting"].includes(i.status));
      for (const item of cut) { item.status = "error"; item.summary = "interrupted: Climber restarted before it finished"; }
      if (cut.length) this.d.store.saveNow(s);
      if (s.parentId || !s.backgroundTasks?.length) continue;
      for (const t of s.backgroundTasks) {
        const item = s.items.find((i) => i.id === t.itemId);
        if (item && item.kind === "tool") { item.status = "error"; item.summary = "interrupted: Climber restarted before it finished"; }
        this.wake(s.id, `Background subagent interrupted — Climber restarted before it finished. Task: ${t.task.split("\n")[0].slice(0, 300)}\nStart it again with spawn_subagent if it is still needed.`);
        n++;
      }
      s.backgroundTasks = undefined;
      this.d.store.saveNow(s);
    }
    return n;
  }

  /**
   * One subagent, from its place in the queue to its report. Its own chat exists from the start, so
   * clients can open it, and stop it alone, while it still waits.
   */
  private async runSubagent(parent: Session, parentRun: Run, task: string, row: ToolItem, signal?: AbortSignal): Promise<ToolOutput & { withChat?: boolean }> {
    const child = this.d.store.create(parent.workspaceRoot, parent.workspaceId);
    child.parentId = parent.id;
    child.title = `subagent: ${task.slice(0, 50)}`;
    child.titled = true;
    const inherit = () => {
      child.approvalMode = parent.approvalMode;
      child.hostAccess = parent.hostAccess; // same sandbox as the parent (spec)
      child.thinking = parent.thinking;     // and the same thinking level
    };
    inherit();
    row.subagent = { id: child.id, task };
    this.childItem.set(child.id, { parentId: parent.id, itemId: row.id });
    let log = "", steps = 0, lastStep = "";
    const append = (line: string) => {
      log += line + "\n";
      row.detail = log;
      this.d.emit(parent.id, { type: "delta", id: row.id, field: "detail", text: line + "\n" });
    };
    this.redirect.set(child.id, (ev) => {
      if (ev.type === "item" && ev.item.kind === "tool" && ev.item.status === "running" && ev.item.id !== lastStep) {
        // The row says what the subagent does right now.
        lastStep = ev.item.id;
        row.summary = `step ${++steps} · ${ev.item.title}`.slice(0, 160);
        this.updateItem(parent, row);
      } else if (ev.type === "item" && ev.item.kind === "tool" && ["ok", "error", "denied"].includes(ev.item.status)) {
        const edited = ev.item;
        if (edited.undo && !row.subEdits?.some((e) => e.itemId === edited.id)) {
          // The subagent's applied edit, undoable from the parent's row.
          (row.subEdits ??= []).push({ sessionId: child.id, itemId: edited.id, summary: edited.summary });
          this.updateItem(parent, row);
        }
        if (edited.undone) return;
        append(`${ev.item.status === "ok" ? "✓" : "✗"} ${ev.item.title} — ${ev.item.summary}`);
      } else if (ev.type === "approval") {
        row.status = "waiting"; this.updateItem(parent, row);
        this.d.emit(parent.id, { type: "approval", approval: { ...ev.approval, toolItemId: row.id, subItemId: ev.approval.toolItemId, title: `Subagent: ${ev.approval.title}` } });
      } else if (ev.type === "approval-done") {
        row.status = "running"; this.updateItem(parent, row);
        this.d.emit(parent.id, ev);
      } else if (ev.type === "status" && ev.status.busy && ev.status.phase !== "queued") {
        // Only while the parent's turn runs (a background subagent must not mark an idle parent busy).
        if (this.runs.get(parent.id) === parentRun) this.setStatus(parent, parentRun, { line: `subagent: ${ev.status.line}`.slice(0, 160) });
      } else if (ev.type === "panel") {
        this.d.emit(parent.id, ev);
      }
    });
    const childRun: Run = { abort: new AbortController(), status: { ...parentRun.status, busy: true, phase: "thinking", line: "subagent starting…", ctx: this.ctx(0), tokPerSec: null } };
    const onAbort = () => { childRun.withChat = true; childRun.abort.abort(); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
    this.runs.set(child.id, childRun);
    const stopped = (started: boolean): ToolOutput & { withChat?: boolean } => ({
      result: childRun.withChat ? "[cancelled by the user]"
        : started ? `The user stopped this subagent before it finished. Do not start it again unless the user asks for it. What it did until then:\n${log.slice(-4000)}`
        : "The user removed this subagent from the queue; it did nothing. Do not start it again unless the user asks for it.",
      summary: childRun.withChat ? "cancelled" : started ? "stopped by you" : "removed from the queue by you",
      detail: log, isError: true, withChat: childRun.withChat,
    });
    try {
      const leave = await this.subagents.enter(childRun.abort.signal, (n) => {
        const line = n === 1 ? "queued · next" : `queued · number ${n} in line`;
        row.status = "queued"; row.summary = line;
        this.updateItem(parent, row);
        this.setStatus(child, childRun, { phase: "queued", line });
      });
      if (!leave) {
        this.addItem(child, { id: newId("u"), kind: "user", text: task, at: Date.now() });
        this.notice(child, "Stopped while it was still in the queue: it did nothing.", "warn");
        return stopped(false);
      }
      const t0 = Date.now();
      let text: string;
      try {
        inherit(); // the user may have changed the chat's mode or scope while it waited
        row.status = "running"; row.summary = "starting…";
        this.updateItem(parent, row);
        this.setStatus(child, childRun, { phase: "thinking", line: "subagent starting…" });
        append(`▶ ${task.split("\n")[0].slice(0, 160)}`);
        text = await this.turn(child, task, childRun, "subagent");
      } finally { leave(); }
      parentRun.edits = (parentRun.edits ?? 0) + (childRun.edits ?? 0);
      if (childRun.abort.signal.aborted && !text) return stopped(true);
      return {
        result: text ? `Subagent report:\n${text}` : "The subagent finished without a report.",
        summary: ["done", duration(Date.now() - t0), (text.split("\n").map((l) => l.replace(/^[\s#>*-]+/, "").trim()).find(Boolean) ?? "no report").slice(0, 90)].filter(Boolean).join(" · "),
        detail: log + (text ? `\n${text}` : ""),
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.runs.delete(child.id);
      this.lastStatus.set(child.id, childRun.status);
      this.emit(child.id, { type: "status", status: this.status(child.id) }); // idle, for whoever has it open
      this.redirect.delete(child.id);
      this.childItem.delete(child.id);
      this.d.store.saveNow(child);
    }
  }

  // ---------------------------------------------------------------- compaction / titles

  /** Summarize older messages into the system prompt once usage crosses the threshold (or on /compact). */
  async maybeCompact(s: Session, llm: Llm, run: Run | null, signal?: AbortSignal, force = false): Promise<boolean> {
    const size = llm.info.contextSize;
    const pct = llm.info.compactionPct ?? this.d.compactionPct ?? 80;
    if (!force && (!size || s.contextTokens < (size * pct) / 100)) return false;
    const msgs = s.messages;
    let split = -1;
    for (let i = msgs.length - 1; i > 0; i--) if (msgs[i].role === "user") { split = i; break; }
    if (split <= 0) {
      split = Math.max(1, msgs.length - 8);
      while (split < msgs.length && msgs[split].role === "tool") split++;
      if (split >= msgs.length) return false;
    }
    const older = msgs.slice(0, split);
    if (!older.length) return false;
    if (run) this.setStatus(s, run, { phase: "compacting", line: "compacting context…" });
    const transcript = older.map((m) => {
      if (m.role === "tool") return `[tool result] ${m.content.slice(0, 1500)}`;
      if (m.role === "assistant") return `assistant: ${m.content ?? ""}${m.tool_calls ? `\n[called ${m.tool_calls.map((c) => `${c.function.name}(${c.function.arguments.slice(0, 300)})`).join(", ")}]` : ""}`;
      return `${m.role}: ${contentText(m.content)}`;
    }).join("\n");
    // Like every model call of a turn, it waits out a network drop (in a turn until the connection is
    // back; /compact tries three times).
    const summary = await withRetry(() => {
      if (run) this.setStatus(s, run, { phase: "compacting", line: "compacting context…" });
      return llm.complete([
        { role: "system", content: "You compress coding-agent conversations. Write a dense summary that lets the agent continue: the user's goals and requests, decisions, files created or changed (with paths), commands run and their results, open problems and next steps. Use bullet points." },
        { role: "user", content: `${s.summary ? `Earlier summary:\n${s.summary}\n\n` : ""}Conversation to summarize:\n${transcript.slice(-150_000)}` },
      ], signal);
    }, {
      signal, baseMs: this.d.retryBaseMs, attempts: run ? Infinity : 3,
      onWait: (ms, attempt, err) => {
        if (!run) return;
        if (attempt === 0) this.notice(s, `Lost the connection to the workstation while compacting (${err instanceof Error ? err.message : err}). Retrying until it is back.`, "warn");
        this.setStatus(s, run, { phase: "waiting", line: `workstation unreachable — retrying in ${Math.round(ms / 1000)} s` });
      },
    });
    this.d.store.closeEpoch(s); // keep the full messages for rewind
    // The update_status calls may be among the summarized messages: keep the panel's last entry.
    const panel = s.panel?.at(-1);
    s.summary = summary.trim() + (panel ? `\n\nStatus panel at this point (written by you): ${panel.phase} — ${panel.text}` : "");
    s.messages = msgs.slice(split);
    if (s.messages[0]?.role !== "user") s.messages.unshift({ role: "user", content: "(Continue the task from the summary above.)" });
    s.contextTokens = Math.round(s.contextTokens * 0.3);
    this.notice(s, "Context compacted: older messages were summarized.", "info");
    this.d.store.saveNow(s);
    return true;
  }

  async compactNow(sessionId: string): Promise<boolean> {
    const s = this.d.store.get(sessionId);
    if (!s) throw new Error("unknown session");
    if (this.runs.has(sessionId)) throw new Error("the agent is working; compact after the turn");
    const llm = await this.d.getLlm();
    if (!llm) throw new Error("no model available");
    const done = await this.maybeCompact(s, llm, null, undefined, true);
    this.emit(s.id, { type: "status", status: this.status(s.id) });
    return done;
  }

  private async maybeTitle(s: Session, prompt: string): Promise<void> {
    if (s.titled) return;
    s.titled = true;
    const side = await this.d.sideModel?.().catch(() => null);
    if (!side) return;
    try {
      const res = await withRetry(() => fetch(`${side.endpoint.replace(/\/$/, "")}/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json", ...side.headers },
        body: JSON.stringify({
          model: side.id, temperature: 0, max_tokens: 24,
          messages: [{ role: "user", content: `Write a short title (2-5 words, no quotes, no punctuation at the end) for a coding chat that starts with this request:\n\n${prompt.slice(0, 2000)}` }],
        }),
        signal: AbortSignal.timeout(side.timeoutMs),
      }), { attempts: 3, baseMs: (this.d.retryBaseMs ?? 1000) * 2 });
      if (!res.ok) return;
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const title = String(data.choices?.[0]?.message?.content ?? "").split("\n")[0].trim().replace(/^["'#*\s]+|["'.*\s]+$/g, "").slice(0, 60);
      if (title) {
        s.title = title;
        this.d.store.saveNow(s);
        this.emit(s.id, { type: "meta", session: meta(s) });
      }
    } catch { /* placeholder title stays (spec: fail silently) */ }
  }
}

/** Progress of what the engine really has to read: cached tokens count neither as work nor as speed. */
function readingState(p: PromptProgress): NonNullable<SessionStatus["reading"]> {
  const total = Math.max(0, p.total - p.cached), done = Math.min(total, Math.max(0, p.processed - p.cached));
  return { done, total, cached: p.cached, pct: total ? Math.floor((done / total) * 100) : 100, tokPerSec: done && p.ms > 0 ? done / (p.ms / 1000) : null };
}

const shortCount = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Rough token count of a request (about 3.5 characters per token; images about 1000 each). */
function approxTokens(messages: ChatMessage[], tools: unknown): number {
  let chars = JSON.stringify(tools ?? []).length, images = 0;
  for (const m of messages) {
    if (typeof m.content === "string") chars += m.content.length;
    else if (Array.isArray(m.content)) for (const p of m.content) { if (p.type === "text") chars += p.text.length; else images++; }
    if (m.role === "assistant" && m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.round(chars / 3.5) + images * 1000;
}

function toolTitle(name: string, a: Record<string, any>): string {
  switch (name) {
    case "list_dir": return `List ${a.path || "."}`;
    case "read_file": return `Read ${a.path ?? ""}`;
    case "find_files": return `Find ${a.pattern ?? ""}`;
    case "search": return `Search /${a.pattern ?? ""}/${a.glob ? ` in ${a.glob}` : ""}`;
    case "write_file": return `Write ${a.path ?? ""}`;
    case "edit_file": return `Edit ${a.path ?? ""}`;
    case "run_shell": return `Run ${String(a.command ?? "").split("\n")[0].slice(0, 80)}`;
    case "remember": return "Remember";
    case "load_skill": return `Skill ${a.name ?? ""}`;
    case "web_search": return `Web search: ${a.query ?? ""}`;
    case "fetch_url": return `Fetch ${a.url ?? ""}`;
    case "knowledge_search": return `Knowledge: ${a.query ?? ""}`;
    case "knowledge_read_page": return `Knowledge page ${a.id ?? ""}`;
    case "spawn_subagent": return `Subagent: ${String(a.task ?? "").split("\n")[0].slice(0, 70)}`;
    case "update_status": return `Status: ${a.phase ?? ""}`;
    case "set_timer": return `Timer ${a.minutes ?? "?"} min`;
    case "watch": return `Watch ${a.kind ?? ""} ${a.target ?? ""}`;
    case "screenshot": return `Screenshot ${a.window ?? "VS Code"}`;
    case "read_chat": return `Read chat ${a.id ?? ""}`;
    case "attach_image": return `Image ${a.path ?? ""}`;
    default: return name;
  }
}
