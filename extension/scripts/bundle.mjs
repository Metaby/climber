// Bundle into the extension: the shared chat UI (from phone/) and the compiled
// sidecar (spec G36: the sidecar ships with the extension). The build hash
// lets the extension detect and restart a stale sidecar.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ext = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(ext, "..");
for (const f of ["chat-ui.js", "chat.css"]) copyFileSync(join(repo, "phone", f), join(ext, "media", f));
copyFileSync(join(repo, "LICENSE"), join(ext, "LICENSE")); // shipped in the .vsix

const src = join(repo, "sidecar", "dist");
const out = join(ext, "dist", "sidecar");
if (!existsSync(join(src, "index.js"))) throw new Error("build the sidecar first (npm run build -w @climber/sidecar)");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const hash = createHash("sha256");
for (const f of readdirSync(src).filter((n) => n.endsWith(".js")).sort()) {
  const data = readFileSync(join(src, f));
  hash.update(f).update(data);
  writeFileSync(join(out, f), data);
}
writeFileSync(join(out, "package.json"), JSON.stringify({ type: "module" }));
// Leading timestamp: a newer sidecar is accepted by an older extension (no restart wars between windows).
const build = `${Date.now()}-${hash.digest("hex").slice(0, 10)}`;
writeFileSync(join(out, "build.json"), JSON.stringify({ build }));
console.log(`bundled sidecar build ${build} + chat UI`);
