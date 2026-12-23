import { test } from "node:test";
import assert from "node:assert/strict";
import { assessCommand, sandboxEnv, isInstallCommand, isGitHookRisk } from "../shell.js";
import { parseSkillFile } from "../skills.js";
import { shouldCompact, compactHistory } from "../compaction.js";
import { placeholderTitle } from "../titles.js";
import { curateMemory, addMemory } from "../memory.js";
import { captureAllowedFree, classifyWindow, isLocalUrl } from "../screenshot.js";

test("auto approval fails closed on error/unclear", async () => {
  const badFetch = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
  assert.equal(await assessCommand("ls", "http://x", 1000, badFetch), "unclear");
  const okFetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "approve" } }] }), { status: 200 })) as unknown as typeof fetch;
  assert.equal(await assessCommand("ls", "http://x/v1/chat/completions", 1000, okFetch), "approve");
});

test("sandbox env drops inherited secrets", () => {
  const env = sandboxEnv("C:/ws", { PATH: "p", SECRET_TOKEN: "nope" } as NodeJS.ProcessEnv);
  assert.equal((env as any).SECRET_TOKEN, undefined);
  assert.equal(env.CLIMBER_WORKSPACE, "C:/ws");
});

test("git commands that change history or remotes are detected", () => {
  for (const c of ["git commit -m x", "git push origin main", "git -C sub push", "git pull", "git merge dev", "git rebase main",
    "git checkout -b x", "git switch main", "git reset --hard", "git cherry-pick abc", "npm test && git commit -am wip", "git config core.hooksPath .h"]) {
    assert.equal(isGitHookRisk(c), true, c);
  }
  for (const c of ["git status", "git diff", "git log --oneline -5", "git branch", "git show HEAD", "npm run build"]) assert.equal(isGitHookRisk(c), false, c);
});

test("install commands detected", () => {
  assert.equal(isInstallCommand("npm install lodash"), true);
  assert.equal(isInstallCommand("ls -la"), false);
});

test("skill frontmatter parses", () => {
  const skill = parseSkillFile('---\nname: demo\ndescription: does things\ntriggers: ["demo"]\n---\nBody text.');
  assert.equal(skill?.name, "demo");
  assert.deepEqual(skill?.triggers, ["demo"]);
  assert.equal(parseSkillFile("no frontmatter"), null);
});

test("compaction threshold", async () => {
  assert.equal(shouldCompact(850, 1000, 80), true);
  assert.equal(shouldCompact(100, 1000, 80), false);
  const out = await compactHistory([{ role: "u", text: "a" }, { role: "a", text: "b" }], 1, async () => "summary");
  assert.equal(out.summary, "summary");
  assert.equal(out.recent.length, 1);
});

test("placeholder titles are mountain+weather", () => {
  assert.match(placeholderTitle(() => 0), /^[a-z]+-[a-z0-9-]+$/);
});

test("memory curation reports prunes", () => {
  const { content, report } = curateMemory("# M\n- old STALE\n- keep", ["STALE"]);
  assert.equal(report.removed.length, 1);
  assert.match(content, /keep/);
  assert.match(addMemory("", "fact"), /fact/);
});

test("screenshot free-capture boundary", () => {
  assert.equal(captureAllowedFree({ kind: "vscode-workspace" }), true);
  assert.equal(captureAllowedFree({ kind: "other" }), false);
  for (const u of ["localhost:5173/", "http://localhost:3000/app", "127.0.0.1:8080", "https://[::1]:4000/x", "app.localhost:5173"]) assert.equal(isLocalUrl(u), true, u);
  for (const u of ["github.com/localhost", "https://example.com", "localhostfoo.com", "http://192.168.1.5:3000"]) assert.equal(isLocalUrl(u), false, u);
  assert.equal(classifyWindow({ pid: 1, title: "My App", process: "myapp", path: "C:\\ws\\proj\\build\\myapp.exe" }, "C:\\ws\\proj"), "workspace-app");
  assert.equal(classifyWindow({ pid: 1, title: "Other", process: "x", path: "C:\\ws\\proj2\\x.exe" }, "C:\\ws\\proj"), "other");
  assert.equal(classifyWindow({ pid: 1, title: "proj - Visual Studio Code", process: "Code" }, "C:\\ws\\proj"), "vscode-workspace");
});

test("outside-path check: spaces, URLs, program locations; kills by name are flagged", async () => {
  const { outsidePaths, killsByName } = await import("../shell.js");
  const ws = "C:\\Users\\me\\Projekte\\Local AI";
  const out = (c: string) => outsidePaths(c, ws);
  assert.deepEqual(out('ls "/c/Users/me/Projekte/Local AI/Tetris"'), [], "quoted workspace path with a space");
  assert.deepEqual(out('chrome --screenshot="C:\\Users\\me\\Projekte\\Local AI\\x.png" http://127.0.0.1:8123/index.html'), []);
  assert.deepEqual(out("start file:///C:/Users/me/Projekte/Local%20AI/x.html"), [], "URLs are not paths");
  assert.deepEqual(out('node -e "const s = \\"<html lang=\\\\\\"en\\\\\\">\\"; console.log(s)"; ls'), [], "escaped quotes");
  if (process.env.ProgramFiles) assert.deepEqual(out(`"${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe" --version`), [], "installed programs");
  assert.equal(out('cat "C:/Users/me/.ssh/id_rsa"').length, 1);
  assert.equal(out('rm -rf "/c/Users/me/Projekte/Other Project"').length, 1);
  assert.equal(out("cp a.txt D:/backup/").length, 1);
  assert.equal(killsByName("taskkill //IM chrome.exe //F"), "chrome.exe");
  assert.equal(killsByName("taskkill /F /IM node.exe"), "node.exe");
  assert.equal(killsByName('pkill -f "http.server 8123"'), "http.server");
  assert.equal(killsByName("Stop-Process -Name chrome -Force"), "chrome");
  assert.equal(killsByName("Get-Process chrome | Stop-Process"), "chrome");
  assert.equal(killsByName("kill 1234"), null, "a pid is the agent's own process, not a name");
});

test("judge prompt names the workspace and the shell", async () => {
  const { judgePrompt } = await import("../shell.js");
  const p = judgePrompt("npm test", { workspaceRoot: "C:/ws/app", shell: "bash" });
  assert.match(p, /C:\/ws\/app/); assert.match(p, /bash/); assert.match(p, /Command:\nnpm test$/);
});
