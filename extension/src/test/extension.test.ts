import { test } from "node:test";
import assert from "node:assert/strict";
import { chatHtml, ALLOWED_RPC } from "../webview.js";

test("chat html: strict CSP with nonce, shared UI scripts", () => {
  const html = chatHtml({ nonce: "abc", cspSource: "vscode-res:", cssUri: "c.css", uiUri: "ui.js", hostUri: "host.js" });
  assert.match(html, /script-src 'nonce-abc'/);
  assert.match(html, /<script nonce="abc" src="ui.js">/);
  assert.doesNotMatch(html, /onclick=/);
});

test("rpc allowlist excludes lifecycle and shell-like methods", () => {
  assert.ok(ALLOWED_RPC.includes("session/prompt"));
  assert.ok(!(ALLOWED_RPC as readonly string[]).includes("sidecar/shutdown"));
  assert.ok(!(ALLOWED_RPC as readonly string[]).includes("session/new"));
});

test("stale check: only older sidecar builds are restarted", async () => {
  const { isOlder } = await import("../client.js");
  assert.equal(isOlder("1797960000000-aaa", "1797962000000-bbb"), true);
  assert.equal(isOlder("1797969000000-ccc", "1797962000000-bbb"), false);
  assert.equal(isOlder("1797962000000-bbb", "1797962000000-bbb"), false);
  assert.equal(isOlder("83190cbb77e3", "1797962000000-bbb"), true);
});

test("version label: the release number with the build's UTC time and content hash", async () => {
  const { versionLabel } = await import("../client.js");
  assert.equal(versionLabel("0.5.0", "1798213444662-a73e976c20"), "0.5.0+20261225.1544-a73e97");
  assert.equal(versionLabel("0.5.0", "dev"), "0.5.0+dev");
  assert.equal(versionLabel("0.5.0", undefined), "0.5.0");
});

test("qr: pairing links encode into a valid symbol size", async () => {
  const { qrMatrix, qrSvg } = await import("../qr.js");
  const m = qrMatrix("https://climber.example.com/#pair=" + "ab".repeat(24));
  assert.equal((m.length - 17) % 4, 0);
  assert.equal(m[0].slice(0, 7).every(Boolean), true, "finder pattern top-left");
  assert.match(qrSvg("hi"), /^<svg/);
  assert.throws(() => qrMatrix("x".repeat(400)), /too long/);
});
