import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FRAME_CHARS, FrameAssembler, toFrames } from "../frames.js";
import { blobHash, rowsSyncHash, sessionRows } from "../historyRows.js";
import { RelayStore } from "../store.js";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201f5a6b3f60000000049454e44ae426082", "hex");
const meta = { title: "t", workspaceRoot: "C:/x", archived: false };

test("frames: a long message goes in parts and comes back whole, in any order", () => {
  const text = JSON.stringify({ type: "api", data: "x".repeat(FRAME_CHARS * 2 + 17) + "😀".repeat(1000) });
  const parts = toFrames(text);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.length < FRAME_CHARS * 2 + 200));
  const a = new FrameAssembler();
  const shuffled = [parts[2], parts[0], parts[0], parts[1]].map((p) => JSON.parse(p)); // a repeat is ignored
  const out = shuffled.map((m) => a.add(m));
  assert.deepEqual(out.slice(0, 3), [null, null, null]);
  assert.equal(out[3], text);
  assert.equal(a.pending, 0);
  assert.deepEqual(toFrames("short"), ["short"]);
  // Too much at once, or never finished: dropped.
  const small = new FrameAssembler(10);
  assert.equal(small.add({ id: "z", i: 0, n: 2, part: "01234567890" }), null);
  assert.equal(small.pending, 0);
  const stale = new FrameAssembler(1e9, -1);
  stale.add({ id: "y", i: 0, n: 2, part: "a" });
  stale.add({ id: "w", i: 0, n: 2, part: "b" });
  assert.equal(stale.pending, 1, "the older unfinished message was dropped");
});

test("history: a whole chat (older sidecars) becomes rows; its inline pictures become blobs", () => {
  const store = new RelayStore(":memory:");
  const chat = {
    id: "s1", title: "t",
    items: [{ id: "u1", kind: "user", text: "hi" }, { id: "t1", kind: "tool", name: "attach_image", image: `data:image/png;base64,${png.toString("base64")}` }],
    messages: [{ role: "user", content: "hi" }, { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }],
  };
  store.putHistory("s1", JSON.stringify(chat), meta);
  const back = JSON.parse(store.getHistory("s1")!);
  const hash = blobHash(png);
  assert.equal(back.items[1].image, undefined);
  assert.deepEqual(back.items[1].imageRef, { hash, mime: "image/png", bytes: png.length });
  assert.ok(store.getBlob(hash)!.data.equals(png));
  assert.equal(back.messages[1].content[0].image_url.url, "about:blank#ephemeral-screenshot", "screenshots sent to the model are not kept");
  // The digest describes exactly what is stored.
  const d = store.historyDigest("s1");
  const rows = sessionRows(back);
  assert.deepEqual(d.items, rows.items.map((r) => [r.id, r.seq, r.hash]));
  assert.equal(d.syncHash, rowsSyncHash(rows));
  store.close();
});

test("history: relays up to 0.4 kept one text per chat; it is moved to rows once", () => {
  const file = join(mkdtempSync(join(tmpdir(), "climber-hist-")), "relay.db");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE history (id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, archived INTEGER DEFAULT 0, updated_ms INTEGER, data TEXT NOT NULL)");
  old.prepare("INSERT INTO history VALUES (?, ?, ?, ?, ?, ?)").run("old", "Old chat", "C:/w", 1, 1234, JSON.stringify({ id: "old", items: [{ id: "a", kind: "assistant", text: "done" }], messages: [] }));
  old.close();
  const store = new RelayStore(file);
  assert.deepEqual(store.listHistory().map((h) => [h.id, h.title, h.archived, h.updated_ms]), [["old", "Old chat", 1, 1234]]);
  assert.equal(JSON.parse(store.getHistory("old")!).items[0].text, "done");
  store.close();
  const again = new RelayStore(file); // nothing left to move
  assert.equal(again.listHistory().length, 1);
  again.close();
});

test("history: sync applies only changes, in batches; the sync hash comes with the last batch", () => {
  const store = new RelayStore(":memory:");
  const chat = { id: "s", items: [{ id: "a", kind: "user", text: "1" }, { id: "b", kind: "assistant", text: "2" }], messages: [{ role: "user", content: "1" }, { role: "assistant", content: "2" }] };
  let rows = sessionRows(chat);
  store.syncHistory({ id: "s", meta, state: rows.state.json, upsert: rows.items.map((r) => ({ id: r.id, seq: r.seq, data: r.json })), messagesFrom: 0, messages: [rows.messages[0].json] });
  assert.equal(store.historyDigest("s").syncHash, null, "not finished yet");
  store.syncHistory({ id: "s", meta, messagesFrom: 1, messages: [rows.messages[1].json], final: true, syncHash: rowsSyncHash(rows) });
  assert.deepEqual(JSON.parse(store.getHistory("s")!), chat);
  assert.equal(store.historyDigest("s").syncHash, rowsSyncHash(rows));

  // A rewind: the last item and message go, a changed row is replaced.
  const next = { id: "s", items: [{ id: "a", kind: "user", text: "1 (edited)" }], messages: [{ role: "user", content: "1" }] };
  rows = sessionRows(next);
  store.syncHistory({ id: "s", meta, remove: ["b"], upsert: [{ id: "a", seq: 0, data: rows.items[0].json }], messagesFrom: 1, messages: [], final: true, syncHash: rowsSyncHash(rows) });
  assert.deepEqual(JSON.parse(store.getHistory("s")!), next);
  assert.throws(() => store.syncHistory({ id: "new", meta, upsert: [] }), /send its state first/);
  store.close();
});

test("history: pictures no chat uses are removed, but not while their rows may be on the way", () => {
  const store = new RelayStore(":memory:");
  const hash = blobHash(png);
  store.putBlob(hash, "image/png", png);
  assert.throws(() => store.putBlob("0".repeat(64), "image/png", png), /does not match/);
  assert.equal(store.gcBlobs(), 0, "fresh: kept");
  assert.equal(store.gcBlobs(-1), 1, "old and unused: removed");
  store.putBlob(hash, "image/png", png);
  const rows = sessionRows({ id: "s", items: [{ id: "t", kind: "tool", imageRef: { hash, mime: "image/png", bytes: png.length } }], messages: [] });
  store.syncHistory({ id: "s", meta, state: rows.state.json, upsert: rows.items.map((r) => ({ id: r.id, seq: r.seq, data: r.json, image: r.image })), final: true, syncHash: rowsSyncHash(rows) });
  assert.equal(store.gcBlobs(-1), 0, "in use: kept");
  assert.deepEqual(store.missingBlobs([hash, "f".repeat(64)]), ["f".repeat(64)]);
  store.deleteHistory("s");
  assert.equal(store.gcBlobs(-1), 1, "its chat is gone");
  store.close();
});
