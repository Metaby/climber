import type { BlobStore } from "./blobs.js";
import { rowsSyncHash, sessionRows, type SessionRows } from "./historyRows.js";
import type { RelayClient } from "./relayClient.js";
import { serialize, type Session, type SessionStore } from "./sessions.js";

/** What the relay has of a chat (history/digest): row hashes. */
export interface Digest { exists: boolean; state: string | null; syncHash: string | null; items: [string, number, string][]; messages: string[] }

export interface MirrorOptions {
  relay: RelayClient;
  store: SessionStore;
  blobs: BlobStore;
  log?: (...a: unknown[]) => void;
  /** Wait after a save before syncing (more saves in between go along). */
  debounceMs?: number;
  /** Rows per history/sync call, in characters (a long call travels in frames anyway). */
  batchChars?: number;
}

const digestOf = (r: SessionRows, syncHash: string): Digest => ({
  exists: true, state: r.state.hash, syncHash,
  items: r.items.map((i) => [i.id, i.seq, i.hash]), messages: r.messages.map((m) => m.hash),
});

/**
 * The copy of each chat on the relay (spec: history lives on the workstation). The relay keeps a
 * chat as rows (historyRows.ts); after a save the sidecar sends only the rows that are new or
 * changed, and each picture once. What the relay has comes from its digest: asked once per chat
 * and connection, then known from what was sent. A connection that comes back brings every chat
 * whose copy is not current up to date. Relays up to 0.4 get the whole chat as before
 * (history/put); pictures are not part of it any more, only their references.
 */
export class HistoryMirror {
  private timers = new Map<string, NodeJS.Timeout>();
  private running = new Map<string, Promise<void>>();
  private again = new Set<string>();
  /** What the relay has, per chat, as far as this connection knows. */
  private acked = new Map<string, Digest>();
  /** Pictures the relay has (this connection). */
  private uploaded = new Set<string>();

  constructor(private readonly o: MirrorOptions) {
    o.relay.onReady(() => { void this.connected().catch((e) => this.o.log?.(`history: catching up failed: ${(e as Error).message}`)); });
  }

  /** A chat was saved. */
  changed(s: Session): void {
    if (s.timerId || this.timers.has(s.id)) return; // a status timer's throwaway check is not history
    this.timers.set(s.id, setTimeout(() => { this.timers.delete(s.id); void this.sync(s.id); }, this.o.debounceMs ?? 2000));
  }

  /** A chat was deleted (its copy goes with history/delete). */
  forget(id: string): void {
    const t = this.timers.get(id);
    if (t) { clearTimeout(t); this.timers.delete(id); }
    this.acked.delete(id);
  }

  /** A new connection: what the relay has is asked again; chats whose copy is not current are synced. */
  async connected(): Promise<void> {
    this.acked.clear();
    this.uploaded.clear();
    if (!(await this.o.relay.features()).has("history-sync")) return;
    // Every picture a copy refers to must be on the relay, also for copies that are otherwise
    // current (e.g. sent by this sidecar to a relay before it kept pictures, then migrated there).
    const pictures = new Map<string, string>();
    for (const s of this.o.store.all()) {
      if (s.timerId) continue;
      for (const it of s.items) if (it.kind === "tool" && it.imageRef) pictures.set(it.imageRef.hash, it.imageRef.mime);
    }
    await this.upload(pictures);
    const { sessions } = await this.o.relay.call<{ sessions: { id: string; sync_hash?: string | null }[] }>("history/list", {});
    const remote = new Map(sessions.map((r) => [r.id, r.sync_hash ?? null]));
    for (const s of this.o.store.all()) {
      if (s.timerId) continue;
      if (remote.get(s.id) !== rowsSyncHash(sessionRows(s))) void this.sync(s.id);
    }
  }

  /** Send the pictures the relay does not have yet (hash → type). */
  private async upload(pictures: Map<string, string>): Promise<void> {
    const todo = [...pictures.keys()].filter((h) => !this.uploaded.has(h));
    if (!todo.length) return;
    const { missing } = await this.o.relay.call<{ missing: string[] }>("history/blobs/missing", { hashes: todo });
    for (const hash of missing) {
      const bytes = this.o.blobs.get(hash);
      if (!bytes) { this.o.log?.(`history: picture ${hash.slice(0, 12)} is not on this laptop`); continue; }
      await this.o.relay.call("history/blob/put", { hash, mime: pictures.get(hash), data: bytes.toString("base64") }, 300_000);
    }
    for (const hash of todo) this.uploaded.add(hash);
  }

  /** Bring one chat's copy up to date (one sync per chat at a time; a change meanwhile syncs again). */
  sync(id: string): Promise<void> {
    const cur = this.running.get(id);
    if (cur) { this.again.add(id); return cur; }
    const p = (async () => {
      try { do { this.again.delete(id); await this.once(id); } while (this.again.has(id)); }
      finally { this.running.delete(id); }
    })();
    this.running.set(id, p);
    return p;
  }

  private async once(id: string): Promise<void> {
    const { relay, store } = this.o;
    const s = store.get(id);
    if (!s || s.timerId || !relay.connected) return; // not connected: caught up on the next connection
    const features = await relay.features();
    if (!features.has("history-sync")) {
      await relay.call("history/put", { id: s.id, data: serialize(s), title: s.title, workspaceRoot: s.workspaceRoot, archived: s.archived })
        .catch((e) => this.o.log?.(`history: copy of ${id} failed: ${(e as Error).message}`));
      return;
    }
    try {
      const have = this.acked.get(id) ?? await relay.call<Digest>("history/digest", { id });
      const rows = sessionRows(s);
      const total = rowsSyncHash(rows);

      // Pictures first: the rows that refer to them follow.
      const refs = new Map<string, string>();
      for (const it of s.items) if (it.kind === "tool" && it.imageRef) refs.set(it.imageRef.hash, it.imageRef.mime);
      await this.upload(refs);

      // The difference to what the relay has.
      const known = new Map(have.items.map(([itemId, seq, hash]) => [itemId, `${seq}:${hash}`]));
      const upsert = rows.items.filter((r) => known.get(r.id) !== `${r.seq}:${r.hash}`);
      const keep = new Set(rows.items.map((r) => r.id));
      const remove = have.items.map(([itemId]) => itemId).filter((itemId) => !keep.has(itemId));
      let from = 0;
      while (from < rows.messages.length && from < have.messages.length && rows.messages[from].hash === have.messages[from]) from++;
      const messagesChanged = from < have.messages.length || from < rows.messages.length;
      const stateChanged = !have.exists || have.state !== rows.state.hash;
      if (!upsert.length && !remove.length && !messagesChanged && !stateChanged && have.syncHash === total) { this.acked.set(id, digestOf(rows, total)); return; }

      // In batches: the first one carries the state, removals and the cut of the messages.
      const meta = { title: s.title, workspaceRoot: s.workspaceRoot, archived: s.archived };
      const limit = this.o.batchChars ?? 4_000_000;
      const batches: Record<string, unknown>[] = [];
      let batch: Record<string, any> = { id, meta, ...(stateChanged ? { state: rows.state.json } : {}), ...(remove.length ? { remove } : {}), ...(messagesChanged ? { messagesFrom: from, messages: [] } : {}) };
      let size = (batch.state?.length ?? 0) + remove.join().length;
      let next = from; // index of the next message to send
      const flush = () => { batches.push(batch); batch = { id, meta }; size = 0; };
      for (const r of upsert) {
        if (size && size + r.json.length > limit) flush();
        (batch.upsert ??= []).push({ id: r.id, seq: r.seq, data: r.json, image: r.image });
        size += r.json.length;
      }
      for (const m of rows.messages.slice(from)) {
        if (size && size + m.json.length > limit) flush();
        if (!batch.messages) { batch.messagesFrom = next; batch.messages = []; }
        batch.messages.push(m.json);
        size += m.json.length;
        next++;
      }
      batches.push({ ...batch, final: true, syncHash: total });
      for (const b of batches) await relay.call("history/sync", b, 120_000);
      this.acked.set(id, digestOf(rows, total));
    } catch (e) {
      this.acked.delete(id); // next time: ask the relay what it has
      this.o.log?.(`history: sync of ${id} failed: ${(e as Error).message}`);
    }
  }
}
