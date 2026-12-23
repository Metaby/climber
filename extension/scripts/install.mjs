// Install the built extension into the local VS Code (no marketplace/vsce needed).
// Afterwards run "Developer: Reload Window" in every open VS Code window.
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ext = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ext, "package.json"), "utf8"));
const root = join(homedir(), ".vscode", "extensions");
const target = join(root, `${pkg.publisher}.${pkg.name}-${pkg.version}`);
// Other installed versions: don't delete them (open windows still run from them and could not
// restart the sidecar); mark them obsolete, which makes VS Code remove them on its next start.
const obsoleteFile = join(root, ".obsolete");
let obsolete = {};
try { obsolete = JSON.parse(readFileSync(obsoleteFile, "utf8")); } catch { /* none yet */ }
let marked = 0;
for (const d of readdirSync(root)) {
  if (/climber-vscode/.test(d) && join(root, d) !== target && !obsolete[d]) { obsolete[d] = true; marked++; console.log(`marked old ${d} for removal by VS Code`); }
}
if (marked) writeFileSync(obsoleteFile, JSON.stringify(obsolete));
// Overwrite in place: a running sidecar may have files open; the extension restarts a stale one on reload.
cpSync(join(ext, "package.json"), join(target, "package.json"));
cpSync(join(ext, "media"), join(target, "media"), { recursive: true });
cpSync(join(ext, "dist"), join(target, "dist"), { recursive: true, filter: (s) => !/[\\/]test([\\/]|$)/.test(s) && !s.endsWith(".map") && !s.endsWith(".d.ts") });
if (!existsSync(join(target, "dist", "sidecar", "index.js"))) throw new Error("sidecar missing from the install");
// VS Code's list of installed extensions keeps entries of old Climber installs after their folder is
// gone (shown with a warning in the Extensions view): drop those entries.
const listFile = join(root, "extensions.json");
try {
  const list = JSON.parse(readFileSync(listFile, "utf8"));
  const kept = list.filter((e) => !(/\.climber-vscode$/i.test(e?.identifier?.id ?? "") && e.relativeLocation && !existsSync(join(root, e.relativeLocation))));
  if (kept.length !== list.length) {
    writeFileSync(listFile + ".tmp", JSON.stringify(kept));
    renameSync(listFile + ".tmp", listFile);
    console.log(`removed ${list.length - kept.length} stale Climber entr${list.length - kept.length === 1 ? "y" : "ies"} from extensions.json`);
  }
} catch { /* no list yet */ }
console.log(`installed to ${target}`);
