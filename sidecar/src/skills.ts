import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Skill {
  name: string;
  description: string;
  triggers: string[];
  body: string;
}

/** Skills (G13): `.climber/skills/<name>/SKILL.md` with YAML frontmatter. */
export function parseSkillFile(raw: string): Skill | null {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"); // Windows line endings and BOM
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const meta: Record<string, string | string[]> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-zA-Z]+):\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].startsWith("[") ? JSON.parse(kv[2]) : kv[2];
  }
  if (typeof meta.name !== "string" || typeof meta.description !== "string") return null;
  return { name: meta.name, description: meta.description, triggers: Array.isArray(meta.triggers) ? meta.triggers : [], body: m[2] };
}

export function loadSkills(workspaceRoot: string): Skill[] {
  const dir = join(workspaceRoot, ".climber", "skills");
  if (!existsSync(dir)) return [];
  const out: Skill[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, "SKILL.md");
    if (existsSync(file)) {
      const skill = parseSkillFile(readFileSync(file, "utf8"));
      if (skill) out.push(skill);
    }
  }
  return out;
}
