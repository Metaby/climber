import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type JournalEntry =
  | { type: "checkpoint"; sessionId: string; beforeTool: string; atMs: number }
  | { type: "tool"; sessionId: string; tool: string; ok: boolean; atMs: number }
  | { type: "intent"; sessionId: string; description: string; atMs: number };

/** Local JSONL journal (Phase 1); mirrors to the relay SQLite store when a
 * sync callback is configured (CLIMBER_RELAY_URL). Local copy is authoritative
 * for crash recovery; relay copy is the shared history. */
export class Journal {
  constructor(
    private readonly file: string,
    private readonly sync?: (entry: JournalEntry) => void,
  ) {
    mkdirSync(dirname(file), { recursive: true });
  }

  append(entry: JournalEntry): void {
    appendFileSync(this.file, JSON.stringify(entry) + "\n");
    try { this.sync?.(entry); } catch { /* relay outage: local copy survives */ }
  }

  checkpoint(sessionId: string, beforeTool: string): void {
    this.append({ type: "checkpoint", sessionId, beforeTool, atMs: Date.now() });
  }

  entries(): JournalEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, "utf8")
      .split("\n").filter(Boolean)
      .map((l) => JSON.parse(l) as JournalEntry);
  }

  lastCheckpoint(sessionId: string): Extract<JournalEntry, { type: "checkpoint" }> | null {
    const found = [...this.entries()].reverse().find(
      (e) => e.type === "checkpoint" && e.sessionId === sessionId,
    );
    return found && found.type === "checkpoint" ? found : null;
  }
}

export function journalPath(dataDir: string): string {
  return join(dataDir, "journal.jsonl");
}
