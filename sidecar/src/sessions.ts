import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ChatMessage } from "./llm.js";
import { placeholderTitle } from "./titles.js";
import type { DiffLine } from "./diff.js";
import type { BlobStore, ImageRef } from "./blobs.js";
import { dropEphemeral, inlineImage } from "./historyRows.js";

export type ApprovalMode = "manual" | "auto" | "all";

export type TranscriptItem =
  /** `rewind`: the chat can go back to before this message. */
  | { id: string; kind: "user"; text: string; at: number; rewind?: boolean }
  | { id: string; kind: "assistant"; text: string; at: number }
  | { id: string; kind: "thinking"; text: string; at: number }
  /** `action: "resume"`: the turn stopped (an error, a possible loop) and the chat offers to resume it. */
  | { id: string; kind: "notice"; text: string; at: number; level?: "info" | "warn" | "error"; action?: "resume" }
  /** ask_user: a question with optional answer choices; `answer` once the user replied. */
  | { id: string; kind: "question"; text: string; options?: string[]; at: number; answer?: string }
  | {
      id: string; kind: "tool"; at: number; name: string; title: string;
      /** `queued`: a subagent waiting for its turn (the engine's limit of parallel subagents). */
      status: "queued" | "running" | "waiting" | "ok" | "error" | "denied";
      summary: string; detail?: string; command?: string; path?: string; diff?: DiffLine[];
      /** A picture shown with the row (a stored screenshot, attach_image): a blob, fetched on demand. */
      imageRef?: ImageRef;
      /** Older sessions kept the picture inline (data URL); moved to a blob when the session loads. */
      image?: string;
      /** The subagent of a spawn_subagent row: its session (clients can open it) and its task. */
      subagent?: { id: string; task: string };
      /** Who approved it, when it needed approval: auto mode, the side model, or the user. */
      approvedBy?: "auto" | "side-model" | "user" | "all" | "timer";
      /** A status timer's row: its settings (the row shows the latest result; ended = stopped). */
      timer?: { id: string; everyMin: number; until?: number; task: string; ended?: string };
      /** Snapshot id of an applied write (Undo), and whether it was undone. */
      undo?: string;
      undone?: boolean;
      undoneAt?: number;
      /** spawn_subagent rows: the subagent's applied edits, each undoable from here. */
      subEdits?: { sessionId: string; itemId: string; summary: string; undone?: boolean }[];
    };

export interface StatusEntry {
  at: number; phase: string; text: string;
  /** Progress in percent, shown as a bar: only a value the agent or a status check gave on purpose. */
  progress?: number;
}

/** What may become a progress bar, as the model is told (update_status and status timer checks). */
export const PROGRESS_RULE = "Give a percentage only for measured progress: work done out of a known total (bytes, files, tests, items) "
  + "or steps of a plan fixed in advance. Never an estimate; when the total is unknown, give none.";

/** A given progress value as a percentage 0-100, or undefined when it is missing or not one. */
export function percent(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "" || typeof v === "boolean") return undefined;
  const n = typeof v === "number" ? v : Number(String(v).trim().replace(",", "."));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
}

/** A short name for a timer from its task: the first words, at most about 32 characters. */
export function shortLabel(task: string): string {
  const first = task.split("\n")[0].replace(/^(please\s+)?(check|report|watch|monitor)\s+(on\s+)?(the\s+)?/i, "").replace(/[.:;,!?](\s.*)?$/, "").trim();
  const base = first || task.trim();
  if (base.length <= 32) return base.charAt(0).toUpperCase() + base.slice(1);
  const cut = base.slice(0, 32).replace(/\s+\S*$/, "");
  return (cut || base.slice(0, 32)).charAt(0).toUpperCase() + (cut || base.slice(0, 32)).slice(1) + "…";
}

export interface SessionMeta {
  id: string;
  parentId?: string;
  workspaceId: string;
  workspaceRoot: string;
  title: string;
  createdAtMs: number;
  updatedAtMs: number;
  archived: boolean;
  approvalMode: ApprovalMode;
  /** No longer used (periodic updates are status timers); may still be in old session files. */
  statusIntervalMin?: number;
  /** Host access (per-session opt-in): file tools may leave the workspace, commands get the full environment. */
  hostAccess?: boolean;
  /** The model of the chat's last turn (label or id). */
  model?: string;
  /** Thinking level chosen for this chat (a level name from the relay config); none = the model's default. */
  thinking?: string;
}

/** The conversation as it was before a user message (rewind). */
export interface Checkpoint {
  /** Compactions replace the messages; this counts them. Older epochs are kept in files. */
  epoch: number;
  /** Number of messages before this one. */
  index: number;
  tokens: number;
  /** Notes that went to the model with this message. */
  notes?: string[];
  /** The ask_user question this message answered. */
  question?: string;
}

export interface Session extends SessionMeta {
  /** By transcript id of the user message. */
  checkpoints?: Record<string, Checkpoint>;
  epoch?: number;
  /** Set while a turn runs; still set after a crash or pause, so the turn resumes on reopen. */
  running?: { startedAt: number; prompt: string; paused?: string };
  /** Status panel (separate from the transcript). */
  panel?: StatusEntry[];
  lastStatusAt?: number;
  /** Watcher/timer notifications waiting for the session to be idle and open. */
  wakes?: string[];
  /** Transcript id of an ask_user question still waiting for the user's answer. */
  pendingQuestion?: string;
  /** Notes for the model (e.g. an undone edit), added to the next message. */
  pendingNotes?: string[];
  /** Subagents running in the background (subagentMode "continue"); left over after a restart = interrupted. */
  backgroundTasks?: { itemId: string; task: string; startedAt: number }[];
  /** A status timer's check runs in a short-lived child session: the timer's id (remembered approvals). */
  timerId?: string;
  /** Write guard: hash of each file as the agent last read or wrote it (kept across restarts). */
  readHashes?: Record<string, string>;
  titled: boolean;
  messages: ChatMessage[];
  summary: string | null;
  items: TranscriptItem[];
  contextTokens: number;
}

/** Sessions live in the sidecar data dir, one JSON file each (survive reloads, restarts, crashes). */
export class SessionStore {
  private sessions = new Map<string, Session>();
  private saveTimers = new Map<string, NodeJS.Timeout>();
  private readonly dir: string;

  constructor(dataDir: string, private readonly blobs?: BlobStore) {
    this.dir = join(dataDir, "sessions");
    mkdirSync(this.dir, { recursive: true });
    const moved: Session[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const s = JSON.parse(readFileSync(join(this.dir, name), "utf8")) as Session;
        repairToolPairs(s.messages);
        this.sessions.set(s.id, s);
        if (this.moveImages(s)) moved.push(s);
      } catch { /* corrupt file: skip */ }
    }
    for (const s of moved) this.saveNow(s);
    this.gcBlobs();
  }

  /** Pictures kept inline by older versions: into blobs, the item refers to them. */
  private moveImages(s: Session): boolean {
    if (!this.blobs) return false;
    let moved = false;
    for (const it of s.items) {
      if (it.kind !== "tool") continue;
      const img = inlineImage(it);
      if (img) { it.imageRef = this.blobs.put(img.bytes, img.mime); moved = true; }
      if (it.image !== undefined) { delete it.image; moved = true; }
    }
    return moved;
  }

  /** Pictures no chat refers to any more (after a delete or a rewind). */
  gcBlobs(): number {
    if (!this.blobs) return 0;
    const used = new Set<string>();
    for (const s of this.sessions.values()) for (const it of s.items) if (it.kind === "tool" && it.imageRef) used.add(it.imageRef.hash);
    return this.blobs.gc(used);
  }

  all(): Session[] { return [...this.sessions.values()]; }

  /** Called after every write (relay history mirror). */
  onSaved: ((s: Session) => void) | null = null;

  /** Restore a session from the relay mirror when it is missing locally. */
  adopt(s: Session): void {
    if (this.sessions.has(s.id)) return;
    repairToolPairs(s.messages);
    this.moveImages(s);
    this.sessions.set(s.id, s);
    this.saveNow(s);
  }

  create(workspaceRoot: string, workspaceId = workspaceRoot): Session {
    const now = Date.now();
    const s: Session = {
      id: `s-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      workspaceId, workspaceRoot: resolve(workspaceRoot), title: placeholderTitle(), titled: false,
      createdAtMs: now, updatedAtMs: now, archived: false, approvalMode: "manual",
      messages: [], summary: null, items: [], contextTokens: 0,
    };
    this.sessions.set(s.id, s);
    this.saveNow(s);
    return s;
  }

  get(id: string): Session | undefined { return this.sessions.get(id); }

  list(filter: { workspaceRoot?: string; includeArchived?: boolean; archivedOnly?: boolean } = {}): SessionMeta[] {
    const root = filter.workspaceRoot ? resolve(filter.workspaceRoot).toLowerCase() : null;
    return [...this.sessions.values()]
      .filter((s) => !s.parentId)
      .filter((s) => (filter.archivedOnly ? s.archived : filter.includeArchived || !s.archived) && (!root || s.workspaceRoot.toLowerCase() === root))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .map(meta);
  }

  /** Chats whose title or text contains the query (case-insensitive), newest first, with a snippet. */
  search(query: string, roots: string[] | null, limit = 50): (SessionMeta & { snippet: string })[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const wanted = roots ? new Set(roots.map((r) => resolve(r).toLowerCase())) : null;
    const out: (SessionMeta & { snippet: string })[] = [];
    for (const s of [...this.sessions.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs)) {
      if (s.parentId || (wanted && !wanted.has(s.workspaceRoot.toLowerCase()))) continue;
      let snippet = s.title.toLowerCase().includes(q) ? "" : null as string | null;
      if (snippet === null) {
        for (const it of s.items) {
          if (it.kind !== "user" && it.kind !== "assistant" && it.kind !== "question") continue;
          const i = it.text.toLowerCase().indexOf(q);
          if (i < 0) continue;
          const from = Math.max(0, i - 40);
          snippet = (from ? "…" : "") + it.text.slice(from, i + q.length + 60).replace(/\s+/g, " ") + (i + q.length + 60 < it.text.length ? "…" : "");
          break;
        }
      }
      if (snippet === null) continue;
      out.push({ ...meta(s), snippet });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Debounced save; call after every change. */
  save(s: Session): void {
    if (!this.sessions.has(s.id)) return; // deleted meanwhile: a turn that still winds down must not bring it back
    s.updatedAtMs = Date.now();
    if (this.saveTimers.has(s.id)) return;
    this.saveTimers.set(s.id, setTimeout(() => { this.saveTimers.delete(s.id); this.saveNow(s); }, 300));
  }

  saveNow(s: Session): void {
    if (!this.sessions.has(s.id)) return;
    const t = this.saveTimers.get(s.id);
    if (t) { clearTimeout(t); this.saveTimers.delete(s.id); }
    const file = join(this.dir, `${s.id}.json`);
    writeFileSync(file + ".tmp", serialize(s));
    renameSync(file + ".tmp", file);
    try { this.onSaved?.(s); } catch { /* mirror is best effort */ }
  }

  flush(): void {
    for (const id of [...this.saveTimers.keys()]) { const s = this.sessions.get(id); if (s) this.saveNow(s); }
  }

  /** Delete a session for good (its file too). */
  remove(id: string): boolean {
    const t = this.saveTimers.get(id);
    if (t) { clearTimeout(t); this.saveTimers.delete(id); }
    const had = this.sessions.delete(id);
    rmSync(join(this.dir, `${id}.json`), { force: true });
    rmSync(this.epochDir(id), { recursive: true, force: true });
    if (had) this.gcBlobs();
    return had;
  }

  // ---- messages from before a compaction (rewind)
  private epochDir(id: string): string { return join(this.dir, "..", "checkpoints", id.replace(/[^\w-]/g, "_")); }

  /** Keep the messages a compaction is about to replace, and count it. */
  closeEpoch(s: Session): void {
    const n = s.epoch ?? 0;
    try {
      mkdirSync(this.epochDir(s.id), { recursive: true });
      writeFileSync(join(this.epochDir(s.id), `${n}.json`), JSON.stringify({ summary: s.summary, messages: s.messages }, dropImages));
    } catch { /* rewinding past this compaction will not be possible */ }
    s.epoch = n + 1;
  }

  readEpoch(id: string, n: number): { summary: string | null; messages: ChatMessage[] } | null {
    try {
      const e = JSON.parse(readFileSync(join(this.epochDir(id), `${n}.json`), "utf8"));
      repairToolPairs(e.messages);
      return e;
    } catch { return null; }
  }

  dropEpochs(id: string, from: number, to: number): void {
    for (let n = from; n < to; n++) rmSync(join(this.epochDir(id), `${n}.json`), { force: true });
  }

  exists(id: string): boolean { return existsSync(join(this.dir, `${id}.json`)); }
}

export function meta(s: Session): SessionMeta {
  const { id, parentId, workspaceId, workspaceRoot, title, createdAtMs, updatedAtMs, archived, approvalMode, hostAccess, model, thinking } = s;
  return { id, parentId, workspaceId, workspaceRoot, title, createdAtMs, updatedAtMs, archived, approvalMode, ...(hostAccess ? { hostAccess } : {}), ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) };
}

/** JSON for disk/relay. Screenshots sent to the model are ephemeral (spec): image parts are dropped. */
export function serialize(s: Session): string { return JSON.stringify(s, dropEphemeral); }
const dropImages = dropEphemeral;

/** After a crash mid-turn, an assistant tool call may lack its result: add one so the history stays valid. */
export function repairToolPairs(messages: ChatMessage[]): void {
  // Ephemeral screenshots were dropped on save: keep a text note instead of a dead image URL.
  for (const m of messages) {
    if (m.role === "user" && Array.isArray(m.content)) {
      m.content = m.content.map((p) => (p.type === "image_url" && !p.image_url.url.startsWith("data:") ? { type: "text" as const, text: "[screenshot omitted: screenshots are not kept]" } : p));
    }
  }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant" || !m.tool_calls?.length) continue;
    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j].role === "tool") { answered.add((messages[j] as { tool_call_id: string }).tool_call_id); j++; }
    const missing = m.tool_calls.filter((c) => !answered.has(c.id));
    if (missing.length) {
      messages.splice(j, 0, ...missing.map((c) => ({ role: "tool" as const, tool_call_id: c.id, content: "[interrupted: the sidecar stopped before this tool finished]" })));
    }
  }
}

/** A chat as plain text for read_chat: messages, replies, questions and one line per tool call. */
export function transcriptText(s: Session, limit = 30_000): string {
  const lines = [`Chat "${s.title}" (${s.id}) in ${s.workspaceRoot}, started ${new Date(s.createdAtMs).toISOString().slice(0, 16).replace("T", " ")} UTC${s.archived ? ", archived" : ""}.`, ""];
  for (const it of s.items) {
    if (it.kind === "user") lines.push(`User: ${it.text}`, "");
    else if (it.kind === "assistant") lines.push(`Assistant: ${it.text}`, "");
    else if (it.kind === "question") lines.push(`Assistant asked: ${it.text}${it.options?.length ? ` [${it.options.join(" | ")}]` : ""}${it.answer !== undefined ? `\nUser answered: ${it.answer}` : ""}`, "");
    else if (it.kind === "tool") lines.push(`  (tool ${it.status}) ${it.title}${it.summary ? ` — ${it.summary}` : ""}`);
  }
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.4), tail = limit - head;
  return `${text.slice(0, head)}\n\n[… ${text.length - head - tail} characters omitted …]\n\n${text.slice(-tail)}`;
}
