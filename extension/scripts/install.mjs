// Install the built extension into the local VS Code (no marketplace/vsce needed).
// Afterwards run "Developer: Reload Window" in every open VS Code window.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ext = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ext, "package.json"), "utf8"));
const root = join(homedir(), ".vscode", "extensions");
const target = join(root, `${pkg.publisher}.${pkg.name}-${pkg.version}`);
for (const d of readdirSync(root)) {
  if (/climber-vscode/.test(d) && join(root, d) !== target) { rmSync(join(root, d), { recursive: true, force: true }); console.log(`removed old ${d}`); }
}
// Overwrite in place: a running sidecar may have files open; the extension restarts a stale one on reload.
cpSync(join(ext, "package.json"), join(target, "package.json"));
cpSync(join(ext, "media"), join(target, "media"), { recursive: true });
cpSync(join(ext, "dist"), join(target, "dist"), { recursive: true, filter: (s) => !/[\\/]test([\\/]|$)/.test(s) && !s.endsWith(".map") && !s.endsWith(".d.ts") });
if (!existsSync(join(target, "dist", "sidecar", "index.js"))) throw new Error("sidecar missing from the install");
console.log(`installed to ${target}`);
