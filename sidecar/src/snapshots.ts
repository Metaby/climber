import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const newId = () => `snap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

export interface Snapshot { path: string; before: string | null; afterHash: string; at: number; }

/**
 * File snapshots before each approved write (spec: file edits snapshot-restorable).
 * One JSON file per write under <dataDir>/snapshots/<session>/, kept for `maxAgeMs`.
 * Restoring is refused when the file changed after the write, so undo never
 * overwrites someone's later work.
 */
export class Snapshots {
  constructor(private readonly dir: string, private readonly maxAgeMs = 7 * 24 * 3600_000) {
    mkdirSync(dir, { recursive: true });
    this.prune();
  }

  save(sessionId: string, path: string, before: string | null, after: string): string {
    const id = newId();
    const d = join(this.dir, safe(sessionId));
    mkdirSync(d, { recursive: true });
    const snap: Snapshot = { path, before, afterHash: hash(after), at: Date.now() };
    writeFileSync(join(d, `${id}.json`), JSON.stringify(snap));
    return id;
  }

  get(sessionId: string, id: string): Snapshot | null {
    try { return JSON.parse(readFileSync(this.file(sessionId, id), "utf8")) as Snapshot; } catch { return null; }
  }

  /** The file was changed right after the write as part of it (a formatter hook): Undo expects that content. */
  updateAfter(sessionId: string, id: string, after: string): void {
    const snap = this.get(sessionId, id);
    if (snap) writeFileSync(this.file(sessionId, id), JSON.stringify({ ...snap, afterHash: hash(after) }));
  }

  remove(sessionId: string, id: string): void { rmSync(this.file(sessionId, id), { force: true }); }

  has(sessionId: string, id: string): boolean { return existsSync(this.file(sessionId, id)); }

  /** Put the file back as it was before the write (delete it if the write created it). */
  restore(sessionId: string, id: string): { path: string; deleted: boolean } {
    const f = this.file(sessionId, id);
    if (!existsSync(f)) throw new Error("this change can no longer be undone (its snapshot is gone)");
    const snap = JSON.parse(readFileSync(f, "utf8")) as Snapshot;
    const current = existsSync(snap.path) ? readFileSync(snap.path, "utf8") : null;
    if (current === null || hash(current) !== snap.afterHash) {
      throw new Error("the file has changed since this edit; undoing it would overwrite those changes");
    }
    if (snap.before === null) rmSync(snap.path, { force: true });
    else writeFileSync(snap.path, snap.before);
    rmSync(f, { force: true });
    return { path: snap.path, deleted: snap.before === null };
  }

  removeSession(sessionId: string): void { rmSync(join(this.dir, safe(sessionId)), { recursive: true, force: true }); }

  prune(now = Date.now()): void {
    for (const s of safeList(this.dir)) {
      const d = join(this.dir, s);
      for (const f of safeList(d)) {
        try { if (now - statSync(join(d, f)).mtimeMs > this.maxAgeMs) rmSync(join(d, f), { force: true }); } catch { /* gone */ }
      }
      if (!safeList(d).length) rmSync(d, { recursive: true, force: true });
    }
  }

  private file(sessionId: string, id: string): string { return join(this.dir, safe(sessionId), `${safe(id)}.json`); }
}

const safe = (s: string) => s.replace(/[^\w.-]/g, "_");
const safeList = (d: string): string[] => { try { return readdirSync(d); } catch { return []; } };
