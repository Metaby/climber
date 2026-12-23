import { test } from "node:test";
import assert from "node:assert/strict";
import { searxngSearch } from "../search.js";
import { McpStdioClient } from "../mcpClient.js";

// Fake MCP stdio server: echoes JSON-RPC responses.
const FAKE_SERVER = `
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined) {
    const result = msg.method === "tools/list" ? { tools: [{ name: "knowledge_query" }] } : { ok: true };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }
});
`;

test("searxngSearch parses JSON results", async () => {
  const fake = (async () => new Response(JSON.stringify({ results: [{ title: "T", url: "https://x", content: "S" }] }), { status: 200 })) as unknown as typeof fetch;
  assert.deepEqual(await searxngSearch("q", "http://x", fake), [{ title: "T", url: "https://x", snippet: "S" }]);
});

test("McpStdioClient initialize + tools/list", async () => {
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const file = join(mkdtempSync(join(tmpdir(), "climber-mcp-")), "fake.mjs");
  writeFileSync(file, FAKE_SERVER);
  const client = new McpStdioClient(process.execPath, [file]);
  await client.start();
  assert.deepEqual(await client.listTools(), [{ name: "knowledge_query" }]);
  client.stop();
});
