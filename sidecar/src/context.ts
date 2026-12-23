import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface LoadedContext {
  /** User-level BELAY.md content, if present. */
  user: string | null;
  /** Workspace BELAY.md content, if present. */
  workspace: string | null;
  /** Sorted `.climber/*.md` contents (workspace). */
  climberFiles: { name: string; content: string }[];
  /** Legacy instruction files found at the workspace root (migration prompt). */
  legacyFiles: string[];
}

const LEGACY = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".cursorrules"];

/** Workspace files override user-level ones (spec: Project context). */
export function loadContext(workspaceRoot: string, userHome: string): LoadedContext {
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);

  const climberDir = join(workspaceRoot, ".climber");
  const climberFiles = existsSync(climberDir)
    ? readdirSync(climberDir)
        .filter((n) => n.endsWith(".md"))
        .sort()
        .map((name) => ({ name, content: read(join(climberDir, name)) ?? "" }))
    : [];

  return {
    user: read(join(userHome, ".climber", "BELAY.md")),
    workspace: read(join(workspaceRoot, "BELAY.md")),
    climberFiles,
    legacyFiles: LEGACY.filter((n) => existsSync(join(workspaceRoot, n))),
  };
}
