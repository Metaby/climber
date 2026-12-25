import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blobHash } from "./historyRows.js";

/** A picture of a chat, stored once and named by the SHA-256 of its bytes. */
export interface ImageRef { hash: string; mime: string; bytes: number }

const HASH = /^[0-9a-f]{64}$/;

/**
 * Pictures of chats as files named by their content (dataDir/blobs). A chat's items only refer to
 * them, so a chat stays small to save and to copy, and each picture is sent to the relay once.
 */
export class BlobStore {
  constructor(private readonly dir: string) { mkdirSync(dir, { recursive: true }); }

  private file(hash: string): string {
    if (!HASH.test(hash)) throw new Error(`not a blob name: ${hash.slice(0, 80)}`);
    return join(this.dir, hash);
  }

  put(bytes: Uint8Array, mime: string): ImageRef {
    const hash = blobHash(bytes);
    const file = this.file(hash);
    if (!existsSync(file)) { writeFileSync(`${file}.tmp`, bytes); renameSync(`${file}.tmp`, file); }
    return { hash, mime, bytes: bytes.length };
  }

  putDataUrl(url: string): ImageRef {
    const m = /^data:([\w/+.-]+);base64,(.*)$/s.exec(url);
    if (!m) throw new Error("not a base64 data URL");
    return this.put(Buffer.from(m[2], "base64"), m[1]);
  }

  has(hash: string): boolean { return HASH.test(hash) && existsSync(join(this.dir, hash)); }

  get(hash: string): Buffer | null {
    if (!this.has(hash)) return null;
    try { return readFileSync(this.file(hash)); } catch { return null; }
  }

  dataUrl(ref: ImageRef): string | null {
    const b = this.get(ref.hash);
    return b ? `data:${ref.mime};base64,${b.toString("base64")}` : null;
  }

  /** Delete the pictures no chat refers to. */
  gc(referenced: Set<string>): number {
    let n = 0;
    for (const name of readdirSync(this.dir)) {
      if (!HASH.test(name) || referenced.has(name)) continue;
      rmSync(join(this.dir, name), { force: true });
      n++;
    }
    return n;
  }
}
