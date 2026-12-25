#!/usr/bin/env node
// Versions and releases: one version for the whole repository (the parts ship together).
//
//   node scripts/release.mjs check [--tag vX.Y.Z]   every version spot agrees (and matches the tag)
//   node scripts/release.mjs notes vX.Y.Z           that version's CHANGELOG.md section (release notes)
//   node scripts/release.mjs set X.Y.Z              only set the numbers (no changelog, commit or tag)
//   node scripts/release.mjs <patch|minor|major|X.Y.Z> [--dry-run] [--trailer "Key: value"]...
//       raise the version everywhere, add a CHANGELOG.md section from the commit subjects since
//       the last tag, commit "Release vX.Y.Z" and tag it. Nothing is pushed: push main and the
//       tag yourself (git push origin main vX.Y.Z); CI then builds the GitHub Release.
//
// The protocol number (docs/PROTOCOL.md) is separate: it says which parts can talk to each other.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["", "sidecar", "extension", "relay", "phone"];
/** Source files holding the version as `VERSION = "x.y.z"`. */
const SOURCES = ["sidecar/src/version.ts", "relay/src/version.ts", "phone/chat-ui.js"];
const CONST = /(\bVERSION\s*=\s*")(\d+\.\d+\.\d+)(")/;
const SEMVER = /^\d+\.\d+\.\d+$/;

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const read = (f) => readFileSync(join(root, f), "utf8");
const write = (f, s) => writeFileSync(join(root, f), s);
const fail = (msg) => { console.error(`release: ${msg}`); process.exit(1); };

/** Every place a version lives: [where, version]. */
function spots() {
  const out = [];
  for (const p of PACKAGES) out.push([join(p, "package.json"), JSON.parse(read(join(p, "package.json"))).version]);
  const lock = JSON.parse(read("package-lock.json"));
  out.push(["package-lock.json", lock.version]);
  for (const p of PACKAGES) out.push([`package-lock.json packages["${p}"]`, lock.packages?.[p]?.version]);
  for (const f of SOURCES) out.push([f, CONST.exec(read(f))?.[2]]);
  return out;
}

function setVersion(v) {
  for (const p of PACKAGES) {
    const f = join(p, "package.json");
    // Replace only the first "version" (the package's own), keeping the file's formatting.
    write(f, read(f).replace(/("version"\s*:\s*")[^"]*(")/, `$1${v}$2`));
  }
  const lock = JSON.parse(read("package-lock.json"));
  lock.version = v;
  for (const p of PACKAGES) if (lock.packages?.[p]) lock.packages[p].version = v;
  write("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
  for (const f of SOURCES) write(f, read(f).replace(CONST, `$1${v}$3`));
}

function check(tag) {
  const all = spots();
  const versions = new Set(all.map(([, v]) => v));
  const want = tag ? tag.replace(/^v/, "") : all[0][1];
  const wrong = all.filter(([, v]) => v !== want);
  if (wrong.length) fail(`versions disagree (expected ${want}):\n${all.map(([w, v]) => `  ${v ?? "missing"}  ${w}`).join("\n")}`);
  if (versions.size !== 1 || !SEMVER.test(want)) fail(`not a version: ${want}`);
  console.log(`release: all ${all.length} version spots are ${want}`);
  // Modules both ends of the sidecar ↔ relay link use: one copy each, kept equal.
  const differ = SHARED.filter((f) => read(`sidecar/src/${f}`).replace(/\r\n/g, "\n") !== read(`relay/src/${f}`).replace(/\r\n/g, "\n"));
  if (differ.length) fail(`sidecar/src and relay/src differ in ${differ.join(", ")}: they must be the same file`);
}

/** Files that are the same in sidecar/src and relay/src (the link's framing, the history rows). */
const SHARED = ["frames.ts", "historyRows.ts"];

function notes(tag) {
  const v = tag.replace(/^v/, "");
  const log = existsSync(join(root, "CHANGELOG.md")) ? read("CHANGELOG.md") : "";
  const start = log.search(new RegExp(`^## \\[${v.replace(/\./g, "\\.")}\\]`, "m"));
  if (start < 0) fail(`CHANGELOG.md has no section for ${v}`);
  const rest = log.slice(start).split("\n");
  const end = rest.findIndex((l, i) => i > 0 && l.startsWith("## "));
  return rest.slice(1, end < 0 ? undefined : end).join("\n").trim() + "\n";
}

function bump(current, how) {
  if (SEMVER.test(how)) return how;
  const [ma, mi, pa] = current.split(".").map(Number);
  if (how === "major") return `${ma + 1}.0.0`;
  if (how === "minor") return `${ma}.${mi + 1}.0`;
  if (how === "patch") return `${ma}.${mi}.${pa + 1}`;
  fail(`unknown bump "${how}" (patch, minor, major or X.Y.Z)`);
}

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (cmd === "check") { check(opt("--tag")); process.exit(0); }
if (cmd === "set") { const v = args[1]; if (!SEMVER.test(v ?? "")) fail("set needs X.Y.Z"); setVersion(v); check(); process.exit(0); }
if (cmd === "notes") { process.stdout.write(notes(args[1] ?? fail("notes needs a tag"))); process.exit(0); }
if (!cmd) fail("usage: release.mjs check | notes vX.Y.Z | <patch|minor|major|X.Y.Z> [--dry-run]");

const dry = args.includes("--dry-run");
const trailers = args.flatMap((a, i) => (a === "--trailer" ? [args[i + 1]] : []));
check();
const current = spots()[0][1];
const next = bump(current, cmd);
const [a, b] = [current, next].map((v) => v.split(".").map(Number));
if (!(b[0] > a[0] || (b[0] === a[0] && (b[1] > a[1] || (b[1] === a[1] && b[2] > a[2]))))) fail(`${next} is not newer than ${current}`);
if (git("tag", "--list", `v${next}`)) fail(`tag v${next} exists already`);
if (!dry) {
  if (git("branch", "--show-current") !== "main") fail("release from main");
  if (git("status", "--porcelain")) fail("the working tree has uncommitted changes");
  try { git("var", "GIT_COMMITTER_IDENT"); } catch { fail("git has no user name/email here (git config user.name / user.email)"); }
}

const last = git("tag", "--list", "v*", "--sort=-v:refname").split("\n").filter(Boolean)[0];
const subjects = git("log", "--no-merges", "--format=%s", ...(last ? [`${last}..HEAD`] : ["HEAD"]))
  .split("\n").filter((s) => s && !/^Release v\d/.test(s));
const date = new Date().toISOString().slice(0, 10);
const section = `## [${next}] - ${date}\n\n${subjects.length ? subjects.map((s) => `- ${s}`).join("\n") : "- Maintenance release."}\n`;

if (dry) {
  console.log(`release: ${current} -> ${next} (dry run, nothing changed)\n\n${section}`);
  process.exit(0);
}
setVersion(next);
const header = "# Changelog\n\nAll notable changes to Climber. Versions follow [Semantic Versioning](https://semver.org/);\nbefore 1.0 a minor version may change behaviour or the protocol.\n";
const log = existsSync(join(root, "CHANGELOG.md")) ? read("CHANGELOG.md") : header;
const at = log.search(/^## /m);
write("CHANGELOG.md", at < 0 ? `${log.trimEnd()}\n\n${section}` : `${log.slice(0, at)}${section}\n${log.slice(at)}`);
check();
git("add", "-A", "--", "CHANGELOG.md", "package-lock.json", ...PACKAGES.map((p) => join(p, "package.json")), ...SOURCES);
execFileSync("git", ["commit", "-q", "-m", `Release v${next}`, ...trailers.flatMap((t) => ["--trailer", t])], { cwd: root, stdio: "inherit" });
git("tag", "-a", `v${next}`, "-m", `Climber ${next}`);
console.log(`release: v${next} committed and tagged. Publish with: git push origin main v${next}`);
