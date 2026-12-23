// NDJSON framing for the VS Code <-> sidecar pipe (G3).
export function encodeMessage(obj: unknown): string {
  return JSON.stringify(obj) + "\n";
}

export class NdjsonDecoder {
  private buffer = "";
  push(chunk: string): unknown[] {
    this.buffer += chunk;
    const out: unknown[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) out.push(JSON.parse(line));
    }
    return out;
  }
}
