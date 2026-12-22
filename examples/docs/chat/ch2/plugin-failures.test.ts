// "How it behaves under failure" on the MCP page, for plugins: a plugin that is disabled, needs another
// Omega version, changed on disk since you installed it, or whose server name one of your own servers
// already uses contributes nothing, and the chat's notes say why. (A plugin missing its required
// setting is plugin.test.ts.) Each case installs the tracker plugin in a throwaway home; a case that
// changes the plugin's files works on a copy.
import assert from "node:assert/strict";
import { appendFileSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ChatSession, at, makeWorkspace, omega, type Workspace } from "./chat-driver.ts";
import { PLUGIN_DIR } from "./plugin.ts";

/** A copy of the tracker plugin inside the workspace, so a case can change its files. */
function copyPlugin(ws: Workspace): string {
  const dir = join(ws.root, "tracker");
  cpSync(PLUGIN_DIR, dir, { recursive: true });
  return dir;
}

/** Start the chat with the plugin's setting in place, and read what `/mcp` bridged and noted. */
async function mcpAtStart(ws: Workspace) {
  const chat = ChatSession.start(ws, ["--backend", "echo"], { TRACKER_FILE: join(ws.project, "tracker.json") });
  try {
    const record = await chat.command("/mcp");
    return {
      bridged: (at(record, "mcp.bridgedTools") ?? []) as string[],
      notes: ((at(record, "mcp.notes") ?? []) as string[]).join("\n")
    };
  } finally {
    await chat.close();
  }
}

test("a disabled plugin contributes nothing", async () => {
  const ws = makeWorkspace();
  try {
    assert.equal(omega(ws, ["plugins", "add", PLUGIN_DIR, "--yes"]).status, 0);
    assert.equal(omega(ws, ["plugins", "disable", "docs.tracker"]).status, 0);
    const mcp = await mcpAtStart(ws);
    assert.deepEqual(mcp.bridged, []);
    assert.match(mcp.notes, /plugin docs\.tracker: disabled/);
  } finally {
    ws.cleanup();
  }
});

test("a plugin that needs another Omega version is refused at install and contributes nothing", async () => {
  const ws = makeWorkspace();
  try {
    const dir = copyPlugin(ws);
    const manifestFile = join(dir, "omega.plugin.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, engines: { omega: ">=999.0.0" } }, null, 2));
    const add = omega(ws, ["plugins", "add", dir, "--yes"]);
    assert.equal(add.status, 1);
    assert.match(add.stdout, /Nothing was installed — incompatible Omega version: plugin requires omega >=999\.0\.0/);
    const mcp = await mcpAtStart(ws);
    assert.deepEqual(mcp.bridged, []);
    assert.doesNotMatch(mcp.notes, /docs\.tracker/);
  } finally {
    ws.cleanup();
  }
});

test("a plugin whose files changed since it was installed is not started", async () => {
  const ws = makeWorkspace();
  try {
    const dir = copyPlugin(ws);
    assert.equal(omega(ws, ["plugins", "add", dir, "--yes"]).status, 0);
    appendFileSync(join(dir, "tracker-server.ts"), "// changed after install\n");
    const mcp = await mcpAtStart(ws);
    assert.deepEqual(mcp.bridged, []);
    assert.match(mcp.notes, /plugin docs\.tracker: drifted — NOT started: the files changed since you approved them/);
  } finally {
    ws.cleanup();
  }
});

test("a plugin whose server name one of your servers already uses is not started; yours is", async () => {
  const ws = makeWorkspace();
  try {
    assert.equal(omega(ws, ["plugins", "add", PLUGIN_DIR, "--yes"]).status, 0);
    const server = join(PLUGIN_DIR, "tracker-server.ts");
    const tracker = `TRACKER_FILE=${join(ws.project, "tracker.json")}`;
    assert.equal(omega(ws, ["mcp", "add", "docs.tracker.tracker", "node", server, "--env", tracker]).status, 0);
    const mcp = await mcpAtStart(ws);
    assert.match(mcp.notes, /plugin docs\.tracker: server name "docs\.tracker\.tracker" is already configured; the plugin server was NOT started/);
    // The bridged tools are your server's: all four, `close_issue` too, which the plugin's manifest leaves out.
    assert.ok(mcp.bridged.includes("docs.tracker.tracker_close_issue"));
  } finally {
    ws.cleanup();
  }
});
