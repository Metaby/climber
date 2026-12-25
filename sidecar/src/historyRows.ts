import { createHash } from "node:crypto";

/**
 * A chat as rows, for the history copy on the relay: one row for the chat's state, one per
 * transcript item and one per model message. The sidecar sends only rows that are new or changed;
 * pictures are blobs, uploaded once and named by their SHA-256.
 * The same file is in sidecar/src and relay/src (scripts/release.mjs check keeps them equal).
 */

export const rowHash = (json: string): string => createHash("sha256").update(json).digest("hex").slice(0, 32);
export const blobHash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Screenshots sent to the model are not kept (spec): image parts of messages become a placeholder. */
export function dropEphemeral(key: string, value: any): unknown {
  return key === "image_url" && value && typeof value.url === "string" && value.url.startsWith("data:") ? { url: "about:blank#ephemeral-screenshot" } : value;
}

export interface ItemRow { id: string; seq: number; json: string; hash: string; image: string | null }
export interface SessionRows { state: { json: string; hash: string }; items: ItemRow[]; messages: { json: string; hash: string }[] }

export function sessionRows(s: Record<string, any>): SessionRows {
  const { items = [], messages = [], ...state } = s;
  const stateJson = JSON.stringify(state, dropEphemeral);
  return {
    state: { json: stateJson, hash: rowHash(stateJson) },
    items: (items as any[]).map((it, seq) => {
      const json = JSON.stringify(it);
      return { id: String(it.id), seq, json, hash: rowHash(json), image: typeof it.imageRef?.hash === "string" ? it.imageRef.hash : null };
    }),
    messages: (messages as any[]).map((m) => { const json = JSON.stringify(m, dropEphemeral); return { json, hash: rowHash(json) }; }),
  };
}

/** One hash for the whole chat: equal on both sides = the copy is complete and current. */
export function syncHash(state: string, items: [string, number, string][], messages: string[]): string {
  return rowHash(`${state}|${items.map(([id, seq, h]) => `${id}:${seq}:${h}`).join(",")}|${messages.join(",")}`);
}

export function rowsSyncHash(r: SessionRows): string {
  return syncHash(r.state.hash, r.items.map((i) => [i.id, i.seq, i.hash]), r.messages.map((m) => m.hash));
}

/** The chat as one JSON text again, from its rows (no parsing of the rows). */
export function assemble(stateJson: string, itemJsons: string[], messageJsons: string[]): string {
  const head = stateJson.trim().replace(/}\s*$/, "");
  const sep = head.trim() === "{" ? "" : ",";
  return `${head}${sep}"items":[${itemJsons.join(",")}],"messages":[${messageJsons.join(",")}]}`;
}

/** A picture in the older inline form (`image`: a data URL on the item): as bytes, for a blob. */
export function inlineImage(item: Record<string, any>): { mime: string; bytes: Buffer } | null {
  const m = typeof item.image === "string" ? /^data:([\w/+.-]+);base64,(.*)$/s.exec(item.image) : null;
  return m ? { mime: m[1], bytes: Buffer.from(m[2], "base64") } : null;
}
