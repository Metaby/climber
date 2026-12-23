/**
 * Memory (Phase 7): one shared markdown file on the relay, agent-curated.
 * Pruning anything stale (including user edits) must be reported in detail
 * (G38). This module is the pure curation logic; persistence is relay-side.
 */
export interface PruneReport { removed: string[]; kept: number; }

export function curateMemory(content: string, staleMarkers: string[]): { content: string; report: PruneReport } {
  const lines = content.split("\n");
  const removed: string[] = [];
  const kept = lines.filter((line) => {
    const stale = staleMarkers.some((m) => line.includes(m));
    if (stale) removed.push(line);
    return !stale;
  });
  return { content: kept.join("\n"), report: { removed, kept: kept.length } };
}

export function addMemory(content: string, entry: string): string {
  const trimmed = content.trim();
  return trimmed ? `${trimmed}\n- ${entry}\n` : `# Memory\n- ${entry}\n`;
}
