// The plugins section of the MCP page: an installed plugin waits for its setting, then contributes an
// untrusted server whose bridged names carry the plugin id, with only the tools its manifest lists.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { at } from "./chat-driver.ts";
import { describe, main, MANIFEST } from "./plugin.ts";

test("a plugin's server starts only once configured, untrusted, with the manifest's tools only", async () => {
  const run = await main();
  assert.equal(run.add.status, 0, run.add.stdout);
  assert.deepEqual(at(run.before.record, "mcp.bridgedTools"), []);
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as {
    contributes: { mcpServers: { tools: string[] }[] };
  };
  const listed = manifest.contributes.mcpServers[0]!.tools;
  const bridged = [...(at(run.after.record, "mcp.bridgedTools") as string[])].sort();
  assert.deepEqual(bridged, listed.map((tool) => `docs.tracker.tracker_${tool}`).sort());

  assert.deepEqual(describe(run), [
    "$ omega plugins add ./tracker --yes",
    "exit 0; Status: needs-config (set the environment variable TRACKER_FILE in the shell that starts omega, e.g. TRACKER_FILE=<value> omega chat, or run omega plugins enable <id> to save them)",
    "$ omega plugins enable docs.tracker --unconfined",
    "exit 0",
    "$ omega chat",
    "  startup note: plugin docs.tracker: needs-config (set the environment variable TRACKER_FILE in the shell that starts omega, e.g. TRACKER_FILE=<value> omega chat, or run omega plugins enable <id> to save them)",
    "  bridged tools: 0",
    "$ TRACKER_FILE=$PWD/tracker.json omega chat",
    "  server docs.tracker.tracker, trusted false",
    "  bridged tools: docs.tracker.tracker_comment_on_issue, docs.tracker.tracker_get_issue, docs.tracker.tracker_list_issues",
    "  kept out by the manifest's tools list: close_issue",
    "  servers in your MCP config: 1"
  ]);
});
