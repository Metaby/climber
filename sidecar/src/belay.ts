import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadContext } from "./context.js";
import type { Llm } from "./llm.js";
import { withRetry } from "./retry.js";

/** What the model is told when it writes BELAY.md from other tools' instruction files. */
export const MIGRATE_PROMPT = [
  "You turn a project's instruction files for AI coding tools (AGENTS.md, CLAUDE.md, GEMINI.md, .cursorrules)",
  "into one BELAY.md: the project instructions for Climber, an AI coding agent.",
  "Keep every rule, fact, command, path and convention. Merge what is said twice.",
  "Drop only what concerns the other tools themselves (their names as the reader, their slash commands, settings,",
  "memory or plugin mechanisms); a rule that still applies stays, in neutral wording.",
  "Keep the authors' language and structure where it works; use Markdown headings.",
  "Answer with the content of BELAY.md only: no preamble, no code fence around it.",
].join("\n");

export interface DraftState {
  state: "none" | "running" | "done" | "error";
  files: string[];
  text?: string;
  error?: string;
}

interface Draft { files: string[]; abort: AbortController; text?: string; error?: string; at: number }

/**
 * BELAY.md from other tools' instruction files (spec: asked once per workspace; a decline holds
 * until one of those files changes; /belay offers it again). Climber reads those files itself while
 * there is no BELAY.md. The model writes a proposal in one request, outside any chat; the user
 * checks and edits it before it is saved, and the original files stay.
 */
export class BelayMigration {
  private drafts = new Map<string, Draft>();

  constructor(private readonly o: {
    /** Where the decisions are kept (per workspace: the files' state when the user declined). */
    file: string;
    getLlm: () => Promise<Llm | null>;
    retryBaseMs?: number;
    userHome: string;
  }) {}

  private key(root: string): string {
    const r = resolve(root);
    return process.platform === "win32" ? r.toLowerCase() : r;
  }

  private decisions(): Record<string, string> {
    try { return JSON.parse(readFileSync(this.o.file, "utf8")); } catch { return {}; }
  }

  /** The legacy files with their size and time: a decline holds until this changes. */
  private signature(root: string, files: string[]): string {
    return files.map((f) => { try { const st = statSync(join(root, f)); return `${f}:${st.size}:${Math.round(st.mtimeMs)}`; } catch { return f; } }).join("|");
  }

  /** Legacy files to offer, when there is no BELAY.md (empty: nothing to migrate). */
  private legacy(root: string): string[] {
    const ctx = loadContext(root, this.o.userHome);
    return ctx.workspace !== null ? [] : ctx.legacyFiles;
  }

  /** Should Climber ask? `force` (/belay) asks even after a decline. */
  offer(root: string, force = false): { offer: boolean; files: string[]; hasBelay: boolean; draft: DraftState["state"] } {
    const files = this.legacy(root);
    const hasBelay = existsSync(join(root, "BELAY.md"));
    const declined = this.decisions()[this.key(root)] === this.signature(root, files);
    return { offer: files.length > 0 && (force || !declined), files, hasBelay, draft: this.state(root).state };
  }

  decline(root: string): void {
    const d = this.decisions();
    d[this.key(root)] = this.signature(root, this.legacy(root));
    mkdirSync(dirname(this.o.file), { recursive: true });
    writeFileSync(this.o.file, JSON.stringify(d, null, 2));
    this.drop(root);
  }

  state(root: string): DraftState {
    const d = this.drafts.get(this.key(root));
    if (!d) return { state: "none", files: [] };
    if (d.error) return { state: "error", files: d.files, error: d.error };
    if (d.text !== undefined) return { state: "done", files: d.files, text: d.text };
    return { state: "running", files: d.files };
  }

  /** Start writing the proposal (once; later calls report its state). */
  draft(root: string): DraftState {
    const key = this.key(root);
    const cur = this.drafts.get(key);
    // A finished proposal is kept for an hour; an error can be retried at once.
    if (cur && !cur.error && (cur.text === undefined || Date.now() - cur.at < 3_600_000)) return this.state(root);
    const files = this.legacy(root);
    if (!files.length) throw new Error(existsSync(join(root, "BELAY.md")) ? "BELAY.md exists already" : "no instruction files of other tools found (AGENTS.md, CLAUDE.md, GEMINI.md, .cursorrules)");
    const d: Draft = { files, abort: new AbortController(), at: Date.now() };
    this.drafts.set(key, d);
    void this.write(root, d).then((text) => { d.text = text; d.at = Date.now(); }, (e) => { d.error = e instanceof Error ? e.message : String(e); });
    return this.state(root);
  }

  private async write(root: string, d: Draft): Promise<string> {
    const llm = await this.o.getLlm();
    if (!llm) throw new Error("no model is answering on the workstation");
    const sources = d.files.map((f) => `=== ${f} ===\n${readFileSync(join(root, f), "utf8").slice(0, 60_000)}`).join("\n\n");
    const out = await withRetry(() => llm.complete([
      { role: "system", content: MIGRATE_PROMPT },
      { role: "user", content: sources },
    ], d.abort.signal), { attempts: 5, baseMs: this.o.retryBaseMs, signal: d.abort.signal });
    if (d.abort.signal.aborted) throw new Error("cancelled");
    const text = out.trim().replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i, "$1").trim();
    if (!text) throw new Error("the model returned an empty proposal");
    return text + "\n";
  }

  /** Stop and forget the proposal (Discard, Cancel). */
  drop(root: string): void {
    const key = this.key(root);
    this.drafts.get(key)?.abort.abort();
    this.drafts.delete(key);
  }

  /** Save BELAY.md (never over an existing one: that is edited directly). */
  save(root: string, text: string): { path: string } {
    const file = join(root, "BELAY.md");
    if (existsSync(file)) throw new Error("BELAY.md exists already: edit it directly");
    if (!text.trim()) throw new Error("BELAY.md would be empty");
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, text.endsWith("\n") ? text : text + "\n");
    renameSync(tmp, file);
    this.drop(root);
    return { path: file };
  }
}
