/** Network-level failures and engine restarts: worth trying again. Request errors (4xx, bad input) are not. */
export function isTransient(err: unknown): boolean {
  const m = err instanceof Error ? `${err.name} ${err.message} ${String((err as any).cause?.code ?? "")}` : String(err);
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR|socket|terminated|other side closed|model 50[234]|network/i.test(m);
}

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

export interface RetryOptions {
  /** Most tries in all (default: until it works or the signal aborts). */
  attempts?: number;
  /** First wait; it doubles each time, at most 30 s. */
  baseMs?: number;
  signal?: AbortSignal;
  /** Called before each wait (attempt 0 = the first failure). */
  onWait?: (ms: number, attempt: number, err: unknown) => void;
}

/** Run a request; a network failure waits and tries again, any other error is thrown at once. */
export async function withRetry<T>(fn: () => Promise<T>, o: RetryOptions = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); } catch (err) {
      if (o.signal?.aborted || !isTransient(err) || attempt + 1 >= (o.attempts ?? Infinity)) throw err;
      const wait = Math.min(30_000, (o.baseMs ?? 1000) * 2 ** attempt);
      o.onWait?.(wait, attempt, err);
      await sleep(wait, o.signal);
      if (o.signal?.aborted) throw err;
    }
  }
}
