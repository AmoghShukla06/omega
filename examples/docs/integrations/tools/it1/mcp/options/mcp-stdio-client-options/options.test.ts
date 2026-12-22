// McpStdioClientOptions, one group per example: each test checks what the option changes in the
// server process or in the client's behaviour.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main as failures } from "./failures.ts";
import { main as handshake } from "./handshake.ts";
import { main as processOptions } from "./process.ts";

/** The proxy (a URL without credentials) and Windows variables a server also gets when this process has them set. */
const MINIMAL_PROXY_AND_SYSTEM = [
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [name, name.toLowerCase()]),
  ...["USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]
];

test("cwd and env: the server writes its NOTES_FILE under cwd and sees only the granted variables", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-mcp-cwd-"));
  process.env.DOCS_EXAMPLE_API_TOKEN = "do-not-leak";
  try {
    const { envNames, file } = await processOptions(dir);
    assert.deepEqual(file, ["Written in the server's cwd."]);
    assert.ok(envNames.includes("NOTES_FILE"), "the explicit grant reaches the server");
    assert.ok(envNames.includes("PATH") && envNames.includes("HOME"), "the minimal environment is kept");
    assert.equal(envNames.includes("DOCS_EXAMPLE_API_TOKEN"), false, "nothing else from this process leaks");
    const allowed = new Set(["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "NOTES_FILE", ...MINIMAL_PROXY_AND_SYSTEM]);
    // macOS adds __CF_USER_TEXT_ENCODING to every process it starts; nothing else is added.
    assert.deepEqual(envNames.filter((name) => !allowed.has(name) && !name.startsWith("__CF_")), []);
  } finally {
    delete process.env.DOCS_EXAMPLE_API_TOKEN;
    await rm(dir, { recursive: true, force: true });
  }
});

test("protocolVersion and clientInfo are sent in initialize; stderr receives the server's log", async () => {
  const lines = (await handshake()).map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
  assert.deepEqual(lines.map((line) => line.method), ["initialize", "notifications/initialized", "tools/list"]);
  assert.equal(lines[0]!.params.protocolVersion, "2025-03-26");
  assert.deepEqual(lines[0]!.params.clientInfo, { name: "billing-agent", version: "2.1.0" });
  assert.deepEqual(lines[2]!.params._meta, { protocolVersion: "2025-03-26" }, "every request carries the version");
});

test("requestTimeoutMs fails a request the server never answers; stderr explains a crashed start; a banner fails initialize", async () => {
  const result = await failures();
  assert.equal(result.silent, "MCP request timed out: initialize");
  assert.equal(result.broken, "MCP stdio server exited with code 1 signal null.");
  assert.match(result.brokenStderr, /Cannot find module/);
  // A banner on stdout fails initialize at once, long before the 30 s default timeout.
  assert.match(result.chatty, /^Invalid MCP JSON-RPC message: /);
});

test("close() stops the server process; the next request starts a new one", async () => {
  const { McpStdioClient } = await import("@omega/core");
  const { fileURLToPath } = await import("node:url");
  const server = fileURLToPath(new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url));
  const client = new McpStdioClient({ command: process.execPath, args: [server] });
  try {
    await client.callTool("add_note", { text: "kept in the first process" });
    await client.close();
    const listed = await client.callTool("list_notes", {});
    assert.deepEqual(listed.structuredContent, { notes: [] }, "a new process starts with no notes");
  } finally {
    await client.close();
  }
});
