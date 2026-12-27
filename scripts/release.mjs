#!/usr/bin/env node
// Versions and releases: one version for the whole repository (the parts ship together).
//
// Every change gets its own version: commit it together with `next`, so every build that is
// installed says what it is. Releases tag the version main carries.
//
//   node scripts/release.mjs check [--tag vX.Y.Z]   every version spot agrees (and matches the tag);
//       code that ships changed since the last version change means the version must be raised
//       (Markdown, .github/ and scripts/ do not count: they ship nowhere)
//   node scripts/release.mjs next <patch|minor|major>
//       raise the version for the change at hand (patch: a fix; minor: a feature or changed
//       behaviour; major: 1.0, and later breaking changes). Commit it with the change.
//   node scripts/release.mjs release [--dry-run] [--trailer "Key: value"]...
//       release the version main carries: add a CHANGELOG.md section from the commit subjects since
//       the last tag, commit "Release vX.Y.Z" and tag it. Nothing is pushed: push main and the
//       tag yourself (git push origin main vX.Y.Z); CI then builds the GitHub Release.
//   node scripts/release.mjs <patch|minor|major> [--dry-run]   next + release in one go
//   node scripts/release.mjs notes vX.Y.Z           that version's CHANGELOG.md section (release notes)
//   node scripts/release.mjs set X.Y.Z              only set the numbers (no changelog, commit or tag)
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
  // Code changed since the version was last set, but still that number: the build would not say what it is.
  const since = lastVersionChange();
  if (!tag && since && since.version === want) {
    const changed = codeChangedSince(since.commit);
    if (changed.length) fail(`${changed.length} file(s) changed since version ${want} was set (${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ", …" : ""}).\n  Raise it with the change: node scripts/release.mjs next <patch|minor> (patch: a fix; minor: a feature or changed behaviour).`);
  }
  // Modules both ends of the sidecar ↔ relay link use: one copy each, kept equal.
  const differ = SHARED.filter((f) => read(`sidecar/src/${f}`).replace(/\r\n/g, "\n") !== read(`relay/src/${f}`).replace(/\r\n/g, "\n"));
  if (differ.length) fail(`sidecar/src and relay/src differ in ${differ.join(", ")}: they must be the same file`);
}

/** The newest release tag, or null (also in a clone without tags, e.g. a shallow CI checkout). */
function lastTag() {
  try { return git("tag", "--list", "v*", "--sort=-v:refname").split("\n").filter(Boolean)[0] ?? null; } catch { return null; }
}

/** The last commit that set the version, and that version (null without git history, e.g. a shallow clone). */
function lastVersionChange() {
  try {
    const commit = git("log", "-1", "--format=%H", "--", SOURCES[0]);
    if (!commit) return null;
    return { commit, version: CONST.exec(git("show", `${commit}:${SOURCES[0]}`))?.[2] ?? null };
  } catch { return null; }
}

/** What ships nowhere: Markdown, the GitHub workflows and these repository scripts. */
const NOT_SHIPPED = /(\.md$|^\.github\/|^scripts\/)/i;

/** Files that ship (in the extension, sidecar, relay or device app) changed since a commit, committed or not. */
function codeChangedSince(rev) {
  const out = execFileSync("git", ["diff", "--name-only", rev], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return out.split("\n").map((f) => f.trim()).filter((f) => f && !NOT_SHIPPED.test(f));
}

const newer = (x, y) => { const [a, b] = [x, y].map((v) => v.split(".").map(Number)); return a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2]))); };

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
if (!cmd) fail("usage: release.mjs check | next <patch|minor|major> | release [--dry-run] | <patch|minor|major> [--dry-run] | notes vX.Y.Z | set X.Y.Z");

/** The version for a change of this kind: the current one raised by that step. */
function nextVersion(step) {
  if (!["patch", "minor", "major"].includes(step)) fail(`next needs patch, minor or major (not "${step}")`);
  return bump(spots()[0][1], step);
}

if (cmd === "next") {
  const current = spots()[0][1];
  const v = nextVersion(args[1]);
  setVersion(v);
  check();
  console.log(`release: ${current} -> ${v}; commit it with the change`);
  process.exit(0);
}

const dry = args.includes("--dry-run");
const trailers = args.flatMap((a, i) => (a === "--trailer" ? [args[i + 1]] : []));
const current = spots()[0][1];
// "release": the version main carries; "patch|minor|major": raised by that step first (as `next`).
const next = cmd === "release" ? current : nextVersion(cmd);
const prev = lastTag();
if (prev && !newer(next, prev.replace(/^v/, ""))) fail(`${next} is not newer than the last release ${prev}: raise it with release.mjs next <patch|minor> first`);
if (git("tag", "--list", `v${next}`)) fail(`tag v${next} exists already`);
if (!dry) {
  if (git("branch", "--show-current") !== "main") fail("release from main");
  if (git("status", "--porcelain")) fail("the working tree has uncommitted changes");
  try { git("var", "GIT_COMMITTER_IDENT"); } catch { fail("git has no user name/email here (git config user.name / user.email)"); }
}

const subjects = git("log", "--no-merges", "--format=%s", ...(prev ? [`${prev}..HEAD`] : ["HEAD"]))
  .split("\n").filter((s) => s && !/^Release v\d/.test(s));
const date = new Date().toISOString().slice(0, 10);
const section = `## [${next}] - ${date}\n\n${subjects.length ? subjects.map((s) => `- ${s}`).join("\n") : "- Maintenance release."}\n`;

if (dry) {
  console.log(`release: ${current === next ? next : `${current} -> ${next}`} (dry run, nothing changed)\n\n${section}`);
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
