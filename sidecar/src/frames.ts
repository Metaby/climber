/**
 * Frames on the sidecar's link to the relay: a message longer than FRAME_CHARS travels as several
 * `frames` messages that the other side puts back together. So no message size limit on the way
 * (the relay's WebSocket limit, a proxy, a tunnel) can cut the link, whatever is sent.
 * The same file is in sidecar/src and relay/src (scripts/release.mjs check keeps them equal).
 */
export const FRAME_CHARS = 512 * 1024;

let seq = 0;

/** The message as one text, or as frames when it is long. */
export function toFrames(text: string): string[] {
  if (text.length <= FRAME_CHARS) return [text];
  const id = `f${Date.now().toString(36)}-${(++seq).toString(36)}`;
  const n = Math.ceil(text.length / FRAME_CHARS);
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(JSON.stringify({ type: "frames", id, i, n, part: text.slice(i * FRAME_CHARS, (i + 1) * FRAME_CHARS) }));
  return out;
}

/** Send a message, in frames if it is long and the other side takes them. */
export function sendFramed(ws: { send: (text: string) => void }, message: unknown, framed: boolean): void {
  const text = JSON.stringify(message);
  for (const t of framed ? toFrames(text) : [text]) ws.send(t);
}

/** Puts frames back together, per link. Unfinished messages are dropped after a while. */
export class FrameAssembler {
  private open = new Map<string, { n: number; got: number; parts: string[]; chars: number; at: number }>();
  private chars = 0;

  constructor(private readonly maxChars = 1_000_000_000, private readonly staleMs = 120_000) {}

  /** A `frames` message: the whole text once its last frame is in, else null. */
  add(m: { id?: unknown; i?: unknown; n?: unknown; part?: unknown }): string | null {
    const now = Date.now();
    for (const [id, o] of this.open) if (now - o.at > this.staleMs) { this.chars -= o.chars; this.open.delete(id); }
    const id = String(m.id ?? ""), i = Number(m.i), n = Number(m.n), part = m.part;
    if (!id || !Number.isInteger(n) || n < 1 || !Number.isInteger(i) || i < 0 || i >= n || typeof part !== "string") return null;
    let o = this.open.get(id);
    if (!o) { o = { n, got: 0, parts: new Array(n), chars: 0, at: now }; this.open.set(id, o); }
    if (o.n !== n || o.parts[i] !== undefined) return null;
    if (this.chars + part.length > this.maxChars) { this.chars -= o.chars; this.open.delete(id); return null; }
    o.parts[i] = part; o.got++; o.chars += part.length; o.at = now; this.chars += part.length;
    if (o.got < o.n) return null;
    this.open.delete(id);
    this.chars -= o.chars;
    return o.parts.join("");
  }

  get pending(): number { return this.open.size; }
}
