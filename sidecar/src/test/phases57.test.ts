import { join } from "node:path";
import { homedir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { assessCommand, sandboxEnv, isInstallCommand, isGitHookRisk } from "../shell.js";
import { parseSkillFile } from "../skills.js";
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
    "git checkout -b x", "git switch main", "git reset --hard", "git cherry-pick abc", "npm test && git commit -am wip", "git config core.hooksPath .h",
    "git restore .", "git stash", "git stash drop", "git stash && npm test", "git branch -D x", "git branch --delete x", "git branch -m a b", "git tag v1", "git tag -d v1",
    "git remote add o url", "git remote set-url origin x", "git worktree remove x", "git reflog expire --all"]) {
    assert.equal(isGitHookRisk(c), true, c);
  }
  for (const c of ["git status", "git diff", "git log --oneline -5", "git branch", "git show HEAD", "npm run build",
    "git stash list", "git stash show -p", "git show stash@{0}", "git branch -a", "git branch -vv", "git branch --show-current", "git branch | grep dev", "git tag", "git tag -l", "git tag | tail -3", "git tag 2>/dev/null", "git remote -v", "git worktree list", "git reflog"]) assert.equal(isGitHookRisk(c), false, c);
});

test("install commands detected", () => {
  assert.equal(isInstallCommand("npm install lodash"), true);
  for (const c of ["bun add x", "uv add x", "uv sync", "uv pip install x", "npm --prefix app ci", "yarn", "poetry add x", "go get x", "dotnet add package x", "python -m pip install x"]) assert.equal(isInstallCommand(c), true, c);
  for (const c of ["ls -la", "npm test", "npm run install-check", "yarn build", "go test ./...", "uv run pytest", "npx tsc", "cargo build", "dotnet build"]) assert.equal(isInstallCommand(c), false, c);
});

test("skill frontmatter parses", () => {
  const skill = parseSkillFile('---\nname: demo\ndescription: does things\ntriggers: ["demo"]\n---\nBody text.');
  assert.equal(skill?.name, "demo");
  assert.deepEqual(skill?.triggers, ["demo"]);
  assert.equal(parseSkillFile("no frontmatter"), null);
  const crlf = parseSkillFile("\uFEFF---\r\nname: demo\r\ndescription: does things\r\n---\r\nBody.\r\n");
  assert.equal(crlf?.description, "does things", "Windows line endings and BOM");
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

test("outside-path check: home folder, climbing out with .., Unix paths, nested shells", async () => {
  const { outsidePaths } = await import("../shell.js");
  const ws = join(homedir(), "Projekte", "app");
  for (const c of ["cat ~/.ssh/id_rsa", "cat $HOME/.ssh/id_rsa", 'cat "$HOME/.ssh/id_rsa"', 'cat "${HOME}"/.ssh/id_rsa', "ls ~", "cp --to=~/x a", "gcc -I$HOME/inc a.c",
    "cat $env:USERPROFILE/.ssh/id_rsa", "type %USERPROFILE%\\x.txt", "cat ../other/x", "cat src/../../x", 'cat "../my docs/x"', "cat $PWD/../x", "cat $(pwd)/../x", "ls ..",
    "cat /etc/passwd", "rm -rf /home/someone/x", 'cat "/etc/passwd"', "bash -c 'cat ~/.ssh/id_rsa'", 'bash -lc "ls && cat ../x"', "cd && cat .ssh/id_rsa",
    "cd src && cat ../../x", "cd src; cat ../x", "(cd src) && cat ../x", "cd src || cat ../x", "cd src | cat ../x", "cd src && cd - && cat ../x", "cd .. && ls"]) {
    assert.ok(outsidePaths(c, ws).length > 0, `must ask: ${c}`);
  }
  for (const c of ["npm test", "cat src/../README.md", "cd src && npm test && cd ..", "cd src && npm test 2>&1 | tail -5 && cat ../README.md", "git diff main..HEAD", "git diff HEAD~2", "go test ./...",
    "cat $HOME/Projekte/app/x", "cat ~/Projekte/app/x", "awk '$1 ~ /x/' a.txt", "sed 's/a/b/' x", "curl http://localhost:3000/home/x", "ls > /dev/null", "cat src/etc/x", "echo done..."]) {
    assert.deepEqual(outsidePaths(c, ws), [], `must not ask: ${c}`);
  }
});

test("judge prompt names the workspace and the shell", async () => {
  const { judgePrompt } = await import("../shell.js");
  const p = judgePrompt("npm test", { workspaceRoot: "C:/ws/app", shell: "bash" });
  assert.match(p, /C:\/ws\/app/); assert.match(p, /bash/); assert.match(p, /Command:\nnpm test$/);
});
