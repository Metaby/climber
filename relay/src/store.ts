import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";

/**
 * Relay store: SQLite on the workstation for the session registry, session
 * history (mirrored from the sidecar), journal, audit log, shared memory,
 * paired devices, push subscriptions and relay secrets.
 */
export interface Device { id: string; name: string; created_ms: number; last_seen_ms: number; revoked: number; }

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
    `);
    for (const sql of [
      "ALTER TABLE sessions ADD COLUMN workspace_root TEXT DEFAULT ''",
      "ALTER TABLE push_subs ADD COLUMN device_id TEXT DEFAULT ''",
    ]) { try { this.db.exec(sql); } catch { /* column exists */ } }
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
  putHistory(id: string, data: string, meta: { title: string; workspaceRoot: string; archived: boolean }): void {
    this.db.prepare(`INSERT INTO history (id, title, workspace_root, archived, updated_ms, data) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, workspace_root = excluded.workspace_root, archived = excluded.archived, updated_ms = excluded.updated_ms, data = excluded.data`)
      .run(id, meta.title, meta.workspaceRoot, meta.archived ? 1 : 0, Date.now(), data);
  }
  listHistory(): { id: string; title: string; workspace_root: string; archived: number; updated_ms: number }[] {
    return this.db.prepare("SELECT id, title, workspace_root, archived, updated_ms FROM history ORDER BY updated_ms DESC").all() as any[];
  }
  getHistory(id: string): string | null {
    const row = this.db.prepare("SELECT data FROM history WHERE id = ?").get(id) as { data: string } | undefined;
    return row?.data ?? null;
  }

  deleteHistory(id: string): void {
    this.db.prepare("DELETE FROM history WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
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
