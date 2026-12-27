/**
 * The queue all subagents of all chats go through: Climber works with one engine at a time, so its
 * limit (`maxParallelSubagents`) counts across chats. Whoever asks first runs first; a place that
 * becomes free goes to the next one at once.
 */
interface Waiting { start: () => void; position: (n: number) => void; told: number }

export class SubagentQueue {
  private active = 0;
  private max: number;
  private readonly waiting: Waiting[] = [];

  constructor(limit: number) { this.max = SubagentQueue.valid(limit); }

  /** A usable limit: whole, at least one. */
  static valid(limit: number): number { return Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1; }

  get limit(): number { return this.max; }
  /** Another model or a changed config: a higher limit starts waiting subagents, a lower one lets the running ones finish. */
  set limit(n: number) { this.max = SubagentQueue.valid(n); this.advance(); }

  get running(): number { return this.active; }
  get queued(): number { return this.waiting.length; }

  /**
   * Wait for a place. Resolves with the function that gives it back (call it once done), or null
   * when `signal` aborted first. `position` tells the place in the line (1 = next) while waiting,
   * and again whenever it changes; it is not called when there is no need to wait.
   */
  enter(signal: AbortSignal, position: (n: number) => void): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const leave = () => {
        const i = this.waiting.indexOf(entry);
        if (i < 0) return;
        this.waiting.splice(i, 1);
        resolve(null);
        this.advance();
      };
      const entry: Waiting = {
        position, told: 0,
        start: () => { signal.removeEventListener("abort", leave); resolve(this.place()); },
      };
      signal.addEventListener("abort", leave, { once: true });
      this.waiting.push(entry);
      this.advance();
    });
  }

  /** The way to give a taken place back; calling it again does nothing. */
  private place(): () => void {
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active--;
      this.advance();
    };
  }

  private advance(): void {
    while (this.active < this.max && this.waiting.length) { this.active++; this.waiting.shift()!.start(); }
    this.waiting.forEach((w, i) => { if (w.told !== i + 1) { w.told = i + 1; w.position(i + 1); } });
  }
}
