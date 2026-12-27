#!/usr/bin/env node
// Check that what goes into the public repository holds no secrets or private details.
//
//   node scripts/check-public.mjs                 the HEAD tree + commits not yet on origin
//   node scripts/check-public.mjs --tree <rev>    only the files of one commit (CI)
//   node scripts/check-public.mjs --pre-push <remote> [--only-branches main [--release-tags]]
//                                                 git pre-push hook mode (refs on stdin); with
//                                                 --release-tags, tags vX.Y.Z on an allowed
//                                                 branch may go too
//
// Built-in rules find keys, tokens and secret files, and any long random string (a key without a
// known prefix). A line whose random string is harmless (test data) can say so with the comment
// "check-public: allow"; the other rules still apply to it. Your own private words (domain, IPs, user
// and host names) go in a blocklist outside the repository, one regular expression per line
// (# comments): ~/.climber/public-blocklist and/or .git/info/public-blocklist. They are matched
// case-insensitively against file contents, file names, added lines, commit messages and authors.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, "GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{50,}/, "GitHub token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/, "API key (sk-...)"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "Google API key"],
];

/** Bits per character: random strings are high, words and repeated patterns low. */
function entropy(s) {
  const n = new Map();
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1);
  let e = 0;
  for (const c of n.values()) e -= (c / s.length) * Math.log2(c / s.length);
  return e;
}

/** Long random strings: hex from 32 characters, base64/base64url and the like from 24. */
const RANDOM_STRING = {
  exec(line) {
    if (/check-public: allow\b/.test(line)) return null;
    for (const m of line.matchAll(/[A-Za-z0-9+/_-]{24,}/g)) {
      const s = m[0], before = line.slice(0, m.index);
      if (/^\s*\+?\s*"integrity": "$/.test(before) && /^sha\d+-/.test(s)) continue; // package-lock.json
      if (/^(89504e470d0a1a0a|iVBORw0KGgo)/.test(s)) continue; // a PNG picture
      if (/^[0-9a-f]{40}$/.test(s) && /(\bcommit |^object |uses: \S+@)$/.test(before)) continue; // a git commit (also a tag's object line)
      const hex = /(?<![A-Za-z0-9])(?:[0-9a-f]{32,}|[0-9A-F]{32,})(?![A-Za-z0-9])/.exec(s);
      if (hex && entropy(hex[0]) > 3) return [masked(hex[0])];
      if (/[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s) && entropy(s) > 3.7) return [masked(s)];
    }
    return null;
  },
  test(line) { return this.exec(line) !== null; },
};
/** Enough to find it, not the key itself: CI logs are public. */
const masked = (s) => `${s.slice(0, 6)}..., ${s.length} characters`;
RULES.push([RANDOM_STRING, "long random string, maybe a key"]);

const SECRET_FILES = /(^|\/)(\.env(\..+)?|id_rsa|id_ed25519|relay\.key|.*\.(pem|key|p12|pfx|db|sqlite|sqlite3))$/i;
const ALLOWED_FILES = /(^|\/)\.env\.example$/i;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const git = (args, input) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, input });
const gitBuf = (args, input) => execFileSync("git", args, { maxBuffer: 512 * 1024 * 1024, input });

function blocklist() {
  const root = git(["rev-parse", "--show-toplevel"]).trim();
  const gitDir = git(["rev-parse", "--absolute-git-dir"]).trim();
  const files = [join(homedir(), ".climber", "public-blocklist"), join(gitDir, "info", "public-blocklist")];
  const rules = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      try { rules.push([new RegExp(t, "i"), `private word from ${f.startsWith(root) ? ".git/info/public-blocklist" : "~/.climber/public-blocklist"}`]); }
      catch { console.error(`ignored invalid pattern in ${f}: ${t}`); }
    }
  }
  return rules;
}

const findings = [];
const report = (where, what) => findings.push(`${where}: ${what}`);
function scanText(text, where, rules) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const [re, what] of rules) { const m = re.exec(lines[i]); if (m) report(`${where}:${i + 1}`, `${what} ("${m[0].slice(0, 40)}")`); }
  }
}

/** Every file of one commit: names, sizes, contents (text files). */
function scanTree(rev, rules) {
  const entries = git(["ls-tree", "-r", "-l", rev]).split("\n").filter(Boolean).map((l) => {
    const [meta, path] = l.split("\t");
    const [, type, sha, size] = meta.split(/\s+/);
    return { type, sha, size: Number(size), path };
  }).filter((e) => e.type === "blob");
  for (const e of entries) {
    if (SECRET_FILES.test(e.path) && !ALLOWED_FILES.test(e.path)) report(e.path, "file type that usually holds secrets or data");
    if (e.size > MAX_FILE_BYTES) report(e.path, `large file (${(e.size / 1048576).toFixed(1)} MB)`);
    for (const [re, what] of rules) if (re.test(e.path)) report(e.path, `file name: ${what}`);
  }
  const blobs = gitBuf(["cat-file", "--batch"], entries.map((e) => e.sha).join("\n") + "\n");
  let pos = 0;
  for (const e of entries) {
    const header = blobs.toString("utf8", pos, blobs.indexOf(10, pos));
    pos += Buffer.byteLength(header) + 1;
    const size = Number(header.split(" ")[2]);
    const body = blobs.subarray(pos, pos + size);
    pos += size + 1;
    if (body.includes(0)) continue; // binary
    scanText(body.toString("utf8"), `${rev.slice(0, 8)}:${e.path}`, rules);
  }
}

/** Commits in a range: messages, authors, added lines, file names. */
function scanCommits(range, rules) {
  const commits = git(["rev-list", ...range]).split("\n").filter(Boolean);
  for (const c of commits) {
    const meta = git(["show", "-s", "--format=%an <%ae>%n%cn <%ce>%n%B", c]);
    scanText(meta, `commit ${c.slice(0, 8)} (message/author)`, rules);
    const diff = git(["show", "--format=", "--unified=0", "--no-color", "--no-ext-diff", c]);
    let file = "";
    for (const line of diff.split("\n")) {
      if (line.startsWith("+++ b/")) { file = line.slice(6); for (const [re, what] of rules) if (re.test(file)) report(`commit ${c.slice(0, 8)} ${file}`, `file name: ${what}`); continue; }
      if (line.startsWith("+") && !line.startsWith("+++")) {
        for (const [re, what] of rules) { const m = re.exec(line); if (m) report(`commit ${c.slice(0, 8)} ${file}`, `${what} ("${m[0].slice(0, 40)}")`); }
      }
    }
  }
  return commits.length;
}

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const rules = [...RULES, ...blocklist()];

if (args.includes("--tree")) {
  scanTree(opt("--tree") ?? "HEAD", rules);
} else if (args.includes("--pre-push")) {
  const remote = opt("--pre-push") ?? "origin";
  const only = (opt("--only-branches") ?? "").split(",").filter(Boolean);
  const stdin = readFileSync(0, "utf8");
  for (const line of stdin.split("\n").filter(Boolean)) {
    const [localRef, localSha, remoteRef, remoteSha] = line.split(" ");
    if (/^0+$/.test(localSha)) continue; // deleting a remote branch
    const branch = remoteRef.replace(/^refs\/heads\//, "");
    if (args.includes("--release-tags") && /^refs\/tags\/v\d+\.\d+\.\d+$/.test(remoteRef)) {
      // A release tag: its commit must already be on an allowed branch; its message is checked too.
      const commit = git(["rev-parse", `${localSha}^{commit}`]).trim();
      const onBranch = (only.length ? only : ["main"]).some((b) => spawnSync("git", ["merge-base", "--is-ancestor", commit, `refs/heads/${b}`]).status === 0);
      if (!onBranch) { report(remoteRef, `release tag on a commit outside ${only.join(", ") || "main"}`); continue; }
      if (git(["cat-file", "-t", localSha]).trim() === "tag") scanText(git(["cat-file", "tag", localSha]), `tag ${remoteRef.slice(10)}`, rules);
      scanTree(commit, rules);
      scanCommits([commit, "--not", `--remotes=${remote}`], rules);
      continue;
    }
    if (only.length && (!remoteRef.startsWith("refs/heads/") || !only.includes(branch))) {
      report(remoteRef, `only ${only.join(", ")} may be pushed to ${remote} (this was ${localRef})`);
      continue;
    }
    scanTree(localSha, rules);
    const known = /^0+$/.test(remoteSha) || spawnSync("git", ["cat-file", "-e", remoteSha]).status !== 0;
    scanCommits(known ? [localSha, "--not", `--remotes=${remote}`] : [`${remoteSha}..${localSha}`], rules);
  }
} else {
  scanTree("HEAD", rules);
  const hasOrigin = spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]).status === 0;
  scanCommits(hasOrigin ? ["HEAD", "--not", "--remotes=origin"] : ["HEAD"], rules);
}

if (findings.length) {
  console.error(`check-public: ${findings.length} problem(s), nothing should be published like this:`);
  for (const f of [...new Set(findings)].slice(0, 50)) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`check-public: clean (${rules.length} rules)`);
