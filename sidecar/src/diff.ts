/**
 * Minimal unified line diff for approval previews (VS Code + device render the
 * lines; VS Code can additionally open its own side-by-side diff editor).
 */
export interface DiffLine { t: " " | "+" | "-" | "@"; s: string; }

export function lineDiff(oldText: string, newText: string, context = 3): DiffLine[] {
  const a = oldText === "" ? [] : oldText.split(/\r?\n/);
  const b = newText === "" ? [] : newText.split(/\r?\n/);
  // Trim common prefix/suffix so the LCS table stays small for typical edits.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);

  let mid: DiffLine[];
  if (am.length * bm.length > 4_000_000) {
    mid = [...am.map((s) => ({ t: "-" as const, s })), ...bm.map((s) => ({ t: "+" as const, s }))];
  } else {
    const n = am.length, m = bm.length;
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    mid = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) { mid.push({ t: " ", s: am[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { mid.push({ t: "-", s: am[i++] }); }
      else { mid.push({ t: "+", s: bm[j++] }); }
    }
    while (i < n) mid.push({ t: "-", s: am[i++] });
    while (j < m) mid.push({ t: "+", s: bm[j++] });
  }

  const all: (DiffLine & { line: number })[] = [];
  a.slice(0, pre).forEach((s, k) => all.push({ t: " ", s, line: k + 1 }));
  let oldLine = pre + 1;
  for (const d of mid) { all.push({ ...d, line: oldLine }); if (d.t !== "+") oldLine++; }
  a.slice(a.length - suf).forEach((s) => all.push({ t: " ", s, line: oldLine++ }));

  // Keep only changed lines plus `context` lines around them, with @ separators.
  const keep = new Array(all.length).fill(false);
  all.forEach((d, k) => {
    if (d.t !== " ") for (let x = Math.max(0, k - context); x <= Math.min(all.length - 1, k + context); x++) keep[x] = true;
  });
  const out: DiffLine[] = [];
  let gap = false;
  all.forEach((d, k) => {
    if (keep[k]) {
      if (gap || (out.length === 0 && k > 0)) out.push({ t: "@", s: `@@ line ${d.line} @@` });
      gap = false;
      out.push({ t: d.t, s: d.s });
    } else gap = true;
  });
  return out;
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const l of lines) { if (l.t === "+") added++; else if (l.t === "-") removed++; }
  return { added, removed };
}

/** A contiguous change: replace old lines [oldStart, oldStart+del.length) with `add` (0-based). */
export interface Hunk { oldStart: number; newStart: number; del: string[]; add: string[]; }

/** Exact hunks (lines split on "\n", so "\r" stays inside lines) for per-hunk accept/reject. */
export function computeHunks(oldText: string, newText: string): Hunk[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf), bm = b.slice(pre, b.length - suf);
  type Op = { t: " " | "-" | "+"; s: string };
  let ops: Op[];
  if (am.length * bm.length > 4_000_000) ops = [...am.map((s) => ({ t: "-" as const, s })), ...bm.map((s) => ({ t: "+" as const, s }))];
  else {
    const n = am.length, m = bm.length;
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    ops = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) { ops.push({ t: " ", s: am[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ t: "-", s: am[i++] });
      else ops.push({ t: "+", s: bm[j++] });
    }
    while (i < n) ops.push({ t: "-", s: am[i++] });
    while (j < m) ops.push({ t: "+", s: bm[j++] });
  }
  const hunks: Hunk[] = [];
  let oi = pre, ni = pre;
  let cur: Hunk | null = null;
  for (const op of ops) {
    if (op.t === " ") { cur = null; oi++; ni++; continue; }
    if (!cur) { cur = { oldStart: oi, newStart: ni, del: [], add: [] }; hunks.push(cur); }
    if (op.t === "-") { cur.del.push(op.s); oi++; } else { cur.add.push(op.s); ni++; }
  }
  return hunks;
}

/** Apply only the accepted hunks to the old text. */
export function applyHunks(oldText: string, hunks: Hunk[], accept: boolean[]): string {
  const a = oldText.split("\n");
  const out: string[] = [];
  let pos = 0;
  hunks.forEach((h, k) => {
    out.push(...a.slice(pos, h.oldStart));
    out.push(...(accept[k] ? h.add : h.del));
    pos = h.oldStart + h.del.length;
  });
  out.push(...a.slice(pos));
  return out.join("\n");
}
