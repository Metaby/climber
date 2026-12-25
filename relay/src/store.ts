import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { assemble, blobHash, inlineImage, rowHash, rowsSyncHash, sessionRows } from "./historyRows.js";

/**
 * Relay store: SQLite on the workstation for the session registry, session
 * history (mirrored from the sidecar), journal, audit log, shared memory,
 * paired devices, push subscriptions and relay secrets.
 */
export interface Device { id: string; name: string; created_ms: number; last_seen_ms: number; revoked: number; }
export interface HistoryMeta { title: string; workspaceRoot: string; archived: boolean }
export interface HistorySync {
  id: string; meta: HistoryMeta; state?: string; remove?: string[];
  upsert?: { id: string; seq: number; data: string; image?: string | null }[];
  messagesFrom?: number; messages?: string[]; final?: boolean; syncHash?: string;
}
export interface HistoryDigest { exists: boolean; state: string | null; syncHash: string | null; items: [string, number, string][]; messages: string[] }

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export class RelayStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER, kind TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, workspace_id TEXT, title TEXT, archived INTEGER DEFAULT 0, workspace_root TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS memory (id INTEGER PRIMARY KEY CHECK (id = 1), content TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER, session_id TEXT, entry TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_subs (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT UNIQUE, sub TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, name TEXT, secret_hash TEXT UNIQUE, created_ms INTEGER, last_seen_ms INTEGER, revoked INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS history (
        id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, archived INTEGER DEFAULT 0, updated_ms INTEGER, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hist (
        id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, archived INTEGER DEFAULT 0, updated_ms INTEGER,
        state TEXT NOT NULL, state_hash TEXT NOT NULL, sync_hash TEXT
      );
      CREATE TABLE IF NOT EXISTS hist_items (
        session_id TEXT NOT NULL, item_id TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL, image TEXT,
        PRIMARY KEY (session_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS hist_items_order ON hist_items (session_id, seq);
      CREATE INDEX IF NOT EXISTS hist_items_image ON hist_items (image) WHERE image IS NOT NULL;
      CREATE TABLE IF NOT EXISTS hist_messages (
        session_id TEXT NOT NULL, idx INTEGER NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, idx)
      );
      CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL, created_ms INTEGER);
    `);
    for (const sql of [
      "ALTER TABLE sessions ADD COLUMN workspace_root TEXT DEFAULT ''",
      "ALTER TABLE push_subs ADD COLUMN device_id TEXT DEFAULT ''",
    ]) { try { this.db.exec(sql); } catch { /* column exists */ } }
    this.migrateHistory();
  }

  /** Chats stored by relays up to 0.4 as one JSON text each: into rows and blobs, once. */
  private migrateHistory(): void {
    const ids = (this.db.prepare("SELECT id FROM history").all() as { id: string }[]).map((r) => r.id);
    for (const id of ids) {
      const row = this.db.prepare("SELECT * FROM history WHERE id = ?").get(id) as { title: string; workspace_root: string; archived: number; updated_ms: number; data: string };
      try {
        this.putHistory(id, row.data, { title: row.title, workspaceRoot: row.workspace_root, archived: !!row.archived }, row.updated_ms);
        this.db.prepare("DELETE FROM history WHERE id = ?").run(id);
      } catch { /* unreadable: stays in the old table */ }
    }
  }

  // ---- meta / secrets
  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }
  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
  /** Get a value, creating it on first use. */
  ensureMeta(key: string, make: () => string): string {
    const v = this.getMeta(key);
    if (v !== null) return v;
    const nv = make();
    this.setMeta(key, nv);
    return nv;
  }

  // ---- audit
  audit(kind: string, detail: string): void {
    this.db.prepare("INSERT INTO audit (at_ms, kind, detail) VALUES (?, ?, ?)").run(Date.now(), kind, detail);
  }
  auditLog(limit = 500): { id: number; at_ms: number; kind: string; detail: string }[] {
    return (this.db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?").all(limit) as any[]).reverse();
  }

  // ---- session registry + history
  upsertSession(id: string, workspaceId: string, title: string, workspaceRoot = ""): void {
    this.db.prepare("INSERT INTO sessions (id, workspace_id, title, workspace_root) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, workspace_root = excluded.workspace_root")
      .run(id, workspaceId, title, workspaceRoot);
  }
  archiveSession(id: string): void { this.db.prepare("UPDATE sessions SET archived = 1 WHERE id = ?").run(id); }
  listSessions(includeArchived = false): any[] {
    return includeArchived ? this.db.prepare("SELECT * FROM sessions").all() : this.db.prepare("SELECT * FROM sessions WHERE archived = 0").all();
  }
  // ---- session history: a copy of each chat as rows (historyRows.ts), pictures as blobs

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try { const r = fn(); this.db.exec("COMMIT"); return r; } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  /** A whole chat as one JSON text (sidecars up to 0.4, and the migration): stored as rows, inline pictures as blobs. */
  putHistory(id: string, data: string, meta: HistoryMeta, updatedMs = Date.now()): void {
    const s = JSON.parse(data);
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("history data is not a chat");
    for (const it of Array.isArray(s.items) ? s.items : []) {
      const img = inlineImage(it);
      if (!img) continue;
      const hash = blobHash(img.bytes);
      this.putBlob(hash, img.mime, img.bytes);
      it.imageRef = { hash, mime: img.mime, bytes: img.bytes.length };
      delete it.image;
    }
    const rows = sessionRows(s);
    this.tx(() => {
      this.db.prepare("DELETE FROM hist_items WHERE session_id = ?").run(id);
      this.db.prepare("DELETE FROM hist_messages WHERE session_id = ?").run(id);
      this.writeHist(id, meta, rows.state.json, rowsSyncHash(rows), updatedMs);
      const put = this.db.prepare("INSERT INTO hist_items (session_id, item_id, seq, hash, data, image) VALUES (?, ?, ?, ?, ?, ?)");
      for (const r of rows.items) put.run(id, r.id, r.seq, r.hash, r.json, r.image);
      const msg = this.db.prepare("INSERT INTO hist_messages (session_id, idx, hash, data) VALUES (?, ?, ?, ?)");
      rows.messages.forEach((m, i) => msg.run(id, i, m.hash, m.json));
    });
    this.gcBlobs();
  }

  private writeHist(id: string, meta: HistoryMeta, state: string | undefined, syncHash: string | null, updatedMs = Date.now()): void {
    const had = this.db.prepare("SELECT state FROM hist WHERE id = ?").get(id) as { state: string } | undefined;
    const st = state ?? had?.state;
    if (st === undefined) throw new Error(`no history for ${id} yet: send its state first`);
    this.db.prepare(`INSERT INTO hist (id, title, workspace_root, archived, updated_ms, state, state_hash, sync_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, workspace_root = excluded.workspace_root, archived = excluded.archived,
        updated_ms = excluded.updated_ms, state = excluded.state, state_hash = excluded.state_hash, sync_hash = excluded.sync_hash`)
      .run(id, meta.title, meta.workspaceRoot, meta.archived ? 1 : 0, updatedMs, st, rowHash(st), syncHash);
  }

  /**
   * Only what changed (history/sync, one batch). Rows are replaced by item id and message index;
   * `messagesFrom` cuts the messages there before `messages` are appended. `syncHash` is stored with
   * the last batch only, so an interrupted sync shows as "not current".
   */
  syncHistory(p: HistorySync): void {
    this.tx(() => {
      this.writeHist(p.id, p.meta, p.state, p.final ? (p.syncHash ?? null) : null);
      if (p.remove?.length) {
        const del = this.db.prepare("DELETE FROM hist_items WHERE session_id = ? AND item_id = ?");
        for (const itemId of p.remove) del.run(p.id, itemId);
      }
      if (p.upsert?.length) {
        const put = this.db.prepare(`INSERT INTO hist_items (session_id, item_id, seq, hash, data, image) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id, item_id) DO UPDATE SET seq = excluded.seq, hash = excluded.hash, data = excluded.data, image = excluded.image`);
        for (const r of p.upsert) put.run(p.id, r.id, r.seq, rowHash(r.data), r.data, r.image ?? null);
      }
      if (typeof p.messagesFrom === "number") {
        this.db.prepare("DELETE FROM hist_messages WHERE session_id = ? AND idx >= ?").run(p.id, p.messagesFrom);
        const msg = this.db.prepare("INSERT INTO hist_messages (session_id, idx, hash, data) VALUES (?, ?, ?, ?)");
        (p.messages ?? []).forEach((m, i) => msg.run(p.id, p.messagesFrom! + i, rowHash(m), m));
      }
    });
    if (p.remove?.length || p.upsert?.some((r) => r.image)) this.gcBlobs();
  }

  /** What the relay has of a chat: row hashes, for the sidecar to send only the difference. */
  historyDigest(id: string): HistoryDigest {
    const h = this.db.prepare("SELECT state_hash, sync_hash FROM hist WHERE id = ?").get(id) as { state_hash: string; sync_hash: string | null } | undefined;
    if (!h) return { exists: false, state: null, syncHash: null, items: [], messages: [] };
    const items = (this.db.prepare("SELECT item_id, seq, hash FROM hist_items WHERE session_id = ? ORDER BY seq").all(id) as any[]).map((r): [string, number, string] => [r.item_id, r.seq, r.hash]);
    const messages = (this.db.prepare("SELECT hash FROM hist_messages WHERE session_id = ? ORDER BY idx").all(id) as any[]).map((r) => String(r.hash));
    return { exists: true, state: h.state_hash, syncHash: h.sync_hash, items, messages };
  }

  listHistory(): { id: string; title: string; workspace_root: string; archived: number; updated_ms: number; sync_hash: string | null }[] {
    return this.db.prepare("SELECT id, title, workspace_root, archived, updated_ms, sync_hash FROM hist ORDER BY updated_ms DESC").all() as any[];
  }

  /** The chat as one JSON text (pictures as `imageRef`, fetched as blobs). */
  getHistory(id: string): string | null {
    const h = this.db.prepare("SELECT state FROM hist WHERE id = ?").get(id) as { state: string } | undefined;
    if (!h) return null;
    const items = (this.db.prepare("SELECT data FROM hist_items WHERE session_id = ? ORDER BY seq").all(id) as any[]).map((r) => String(r.data));
    const messages = (this.db.prepare("SELECT data FROM hist_messages WHERE session_id = ? ORDER BY idx").all(id) as any[]).map((r) => String(r.data));
    return assemble(h.state, items, messages);
  }

  deleteHistory(id: string): void {
    this.tx(() => {
      for (const t of ["hist_items", "hist_messages"]) this.db.prepare(`DELETE FROM ${t} WHERE session_id = ?`).run(id);
      this.db.prepare("DELETE FROM hist WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM history WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    });
    this.gcBlobs();
  }

  // ---- blobs (pictures of chats), named by the SHA-256 of their bytes
  missingBlobs(hashes: string[]): string[] {
    const has = this.db.prepare("SELECT 1 FROM blobs WHERE hash = ?");
    return [...new Set(hashes)].filter((h) => !has.get(h));
  }
  putBlob(hash: string, mime: string, bytes: Uint8Array): void {
    if (blobHash(bytes) !== hash) throw new Error("blob content does not match its hash");
    this.db.prepare("INSERT INTO blobs (hash, mime, bytes, data, created_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING").run(hash, mime, bytes.length, bytes, Date.now());
  }
  getBlob(hash: string): { mime: string; data: Buffer } | null {
    const r = this.db.prepare("SELECT mime, data FROM blobs WHERE hash = ?").get(hash) as { mime: string; data: Uint8Array } | undefined;
    return r ? { mime: r.mime, data: Buffer.from(r.data) } : null;
  }
  /** Blobs no chat uses any more. Fresh ones stay a while: their rows may still be on the way. */
  gcBlobs(graceMs = 15 * 60_000): number {
    const r = this.db.prepare("DELETE FROM blobs WHERE created_ms < ? AND hash NOT IN (SELECT image FROM hist_items WHERE image IS NOT NULL)").run(Date.now() - graceMs);
    return Number(r.changes);
  }

  // ---- memory
  getMemory(): string {
    const row = this.db.prepare("SELECT content FROM memory WHERE id = 1").get() as any;
    return row?.content ?? "";
  }
  setMemory(content: string): void {
    this.db.prepare("INSERT INTO memory (id, content) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content").run(content);
  }

  // ---- journal
  appendJournal(sessionId: string, entry: unknown): void {
    this.db.prepare("INSERT INTO journal (at_ms, session_id, entry) VALUES (?, ?, ?)").run(Date.now(), sessionId, JSON.stringify(entry));
  }
  journalFor(sessionId: string): { id: number; at_ms: number; entry: string }[] {
    return this.db.prepare("SELECT * FROM journal WHERE session_id = ? ORDER BY id").all(sessionId) as any[];
  }

  // ---- paired devices
  addDevice(name: string): { id: string; secret: string } {
    const id = `d-${randomBytes(6).toString("hex")}`;
    const secret = randomBytes(32).toString("hex");
    this.db.prepare("INSERT INTO devices (id, name, secret_hash, created_ms, last_seen_ms) VALUES (?, ?, ?, ?, ?)").run(id, name, sha(secret), Date.now(), Date.now());
    return { id, secret };
  }
  /** The non-revoked device for a secret, or null. */
  deviceBySecret(secret: string): Device | null {
    if (!secret) return null;
    const row = this.db.prepare("SELECT id, name, created_ms, last_seen_ms, revoked FROM devices WHERE secret_hash = ?").get(sha(secret)) as Device | undefined;
    if (!row || row.revoked) return null;
    return row;
  }
  touchDevice(id: string): void { this.db.prepare("UPDATE devices SET last_seen_ms = ? WHERE id = ?").run(Date.now(), id); }
  devices(): Device[] { return this.db.prepare("SELECT id, name, created_ms, last_seen_ms, revoked FROM devices ORDER BY created_ms").all() as any[]; }
  revokeDevice(id: string): boolean {
    const r = this.db.prepare("UPDATE devices SET revoked = 1 WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM push_subs WHERE device_id = ?").run(id);
    return Number(r.changes) > 0;
  }

  // ---- push
  addPushSubscription(sub: unknown, deviceId = ""): void {
    const endpoint = String((sub as any)?.endpoint ?? "");
    if (!endpoint) throw new Error("subscription without endpoint");
    this.db.prepare("INSERT INTO push_subs (endpoint, sub, device_id) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET sub = excluded.sub, device_id = excluded.device_id")
      .run(endpoint, JSON.stringify(sub), deviceId);
  }
  pushSubscriptions(): any[] {
    return this.db.prepare("SELECT sub FROM push_subs").all().map((r: any) => JSON.parse(r.sub));
  }
  removePushSubscription(endpoint: string): void { this.db.prepare("DELETE FROM push_subs WHERE endpoint = ?").run(endpoint); }

  close(): void { this.db.close(); }
}
