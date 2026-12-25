import { withRetry } from "./retry.js";

/** One tool call of a turn, as the loop check sees it. */
export interface LoopCall { name: string; args: string; line: string; error?: string }

/** A sign that the agent may be going round in circles. */
export interface LoopSign { kind: "repeat" | "errors" | "quiet"; reason: string; key?: string }

const EDIT_TOOLS = new Set(["write_file", "edit_file", "edit_config"]);

/** Same call = same tool and the same arguments (key order and spacing aside). */
function callKey(name: string, args: string): string {
  try {
    const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as any)[k])])) : v;
    return `${name}\n${JSON.stringify(sort(JSON.parse(args || "{}")))}`;
  } catch { return `${name}\n${args.trim()}`; }
}

/**
 * Watches a turn's tool calls for signs of a loop. Cheap and local: a sign only leads to the side
 * model's judgment, or without one to a stop in the clear cases (the same call or the same error
 * again and again). There is no fixed limit of rounds.
 */
export class LoopCheck {
  private seen = new Map<string, { count: number; edits: number }>();
  private errKey = "";
  private errCount = 0;
  private quiet = 0;
  private edits = 0;
  /** The last tool calls, one line each (what the side model sees). */
  readonly recent: string[] = [];

  constructor(private readonly opts: { repeats?: number; errors?: number; quietRounds?: number } = {}) {}

  /**
   * After a round: its calls in order, the turn's applied edits so far (also of subagents) and
   * whether the user sent something meanwhile. Returns the strongest sign, if any.
   */
  round(calls: LoopCall[], edits: number, steered: boolean): LoopSign | null {
    const repeats = this.opts.repeats ?? 3, errors = this.opts.errors ?? 3, quietRounds = this.opts.quietRounds ?? 40;
    let sign: LoopSign | null = null;
    let e = this.edits;
    for (const c of calls) {
      this.recent.push(`${c.line}${c.error ? " [error]" : ""}`.slice(0, 240));
      const key = callKey(c.name, c.args);
      const prev = this.seen.get(key);
      const count = prev && prev.edits === e ? prev.count + 1 : 1;
      this.seen.set(key, { count, edits: e });
      if (count >= repeats && (!sign || sign.kind !== "repeat")) sign = { kind: "repeat", key, reason: `${c.line.split(" → ")[0]}: ${count}× with the same arguments and no change in between` };
      if (c.error) {
        const k = `${c.name}\n${c.error}`;
        this.errCount = k === this.errKey ? this.errCount + 1 : 1;
        this.errKey = k;
        if (this.errCount >= errors && !sign) sign = { kind: "errors", reason: `the same error ${this.errCount}× in a row: ${c.error.slice(0, 120)}` };
      } else { this.errKey = ""; this.errCount = 0; }
      if (EDIT_TOOLS.has(c.name) && !c.error) e++;
    }
    this.recent.splice(0, Math.max(0, this.recent.length - 20));
    this.quiet = edits > this.edits || steered ? 0 : this.quiet + 1;
    this.edits = Math.max(edits, e);
    if (!sign && this.quiet >= quietRounds) sign = { kind: "quiet", reason: `${this.quiet} rounds without an edit` };
    return sign;
  }

  /** The side model saw progress: count this sign from zero again. */
  clear(sign: LoopSign): void {
    if (sign.kind === "repeat" && sign.key) this.seen.delete(sign.key);
    if (sign.kind === "errors") { this.errKey = ""; this.errCount = 0; }
    if (sign.kind === "quiet") this.quiet = 0;
  }
}

export interface Judge { endpoint: string; id: string; timeoutMs: number; headers?: Record<string, string> }

export function loopPrompt(task: string, sign: LoopSign, recent: string[]): string {
  return [
    "You watch an AI coding agent that works on a task for its user, calling tools in many rounds.",
    "Decide whether it is still making progress or is stuck: repeating the same steps without getting closer to the goal.",
    "Repeating a step is fine when something changed in between or when waiting is the point (rerunning tests after an edit,",
    "polling a server or a download, reading a file again after changing it). Exploring many files before a change is fine too.",
    "Answer STUCK only when the agent clearly goes round in circles.",
    "",
    `The user's request: ${task.slice(0, 1500) || "(unknown)"}`,
    `Why you are asked: ${sign.reason}`,
    "The agent's last tool calls, oldest first:",
    ...recent.map((l) => `- ${l}`),
    "",
    "Answer with one line only: PROGRESS, or STUCK: <the reason in at most 15 words>.",
  ].join("\n");
}

/** The side model's verdict, or null when it is not reachable or answers something else. */
export async function judgeLoop(side: Judge, task: string, sign: LoopSign, recent: string[], retryBaseMs = 1000, fetchFn: typeof fetch = fetch): Promise<{ stuck: boolean; reason: string } | null> {
  try {
    const res = await withRetry(() => fetchFn(`${side.endpoint.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...side.headers },
      body: JSON.stringify({ model: side.id, temperature: 0, max_tokens: 60, messages: [{ role: "user", content: loopPrompt(task, sign, recent) }] }),
      signal: AbortSignal.timeout(side.timeoutMs),
    }), { attempts: 3, baseMs: retryBaseMs });
    if (!res.ok) return null;
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const line = String(body.choices?.[0]?.message?.content ?? "").trim().split("\n")[0].replace(/^[*_`"\s]+/, "");
    const stuck = /^stuck\b[:\s-]*(.*)$/i.exec(line);
    if (stuck) return { stuck: true, reason: stuck[1].replace(/[*_`"\s.]+$/, "").slice(0, 160) };
    if (/^progress\b/i.test(line)) return { stuck: false, reason: "" };
    return null;
  } catch { return null; }
}
