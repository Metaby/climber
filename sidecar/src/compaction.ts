/**
 * Compaction (G16): main model writes the summary; viewable, not editable.
 * Threshold comes from gateway per-model config (context size + %).
 */
export function shouldCompact(usedTokens: number, contextSize: number, thresholdPct: number): boolean {
  if (contextSize <= 0) return false;
  return (usedTokens / contextSize) * 100 >= thresholdPct;
}

export function compactHistory(
  turns: { role: string; text: string }[],
  keepRecent: number,
  summarize: (older: { role: string; text: string }[]) => Promise<string>,
): Promise<{ summary: string; recent: { role: string; text: string }[] }> {
  const recent = turns.slice(-keepRecent);
  const older = turns.slice(0, -keepRecent);
  return summarize(older).then((summary) => ({ summary, recent }));
}
