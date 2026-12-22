// resolveOmegaPluginMcpServers skips a plugin whose required configuration is unset; a resolved
// server starts with only the environment the manifest grants, and only its allowlisted tools are
// imported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./use-from-code-output.ts";
import { main as useFromCode } from "./use-from-code.ts";

test("skipped without its config; its tools answer with it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { unconfigured, configured } = await main();
  assert.equal(typeof useFromCode, "function");
  assert.equal(unconfigured.servers.length, 0);
  assert.equal(unconfigured.skipped[0]!.reason.kind, "unavailable");
  assert.deepEqual(Object.keys(configured.servers[0]!.env ?? {}), ["NOTES_FILE"]);
  assert.equal(configured.servers[0]!.trusted, false);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "not started: acme.notes: needs-config (set the environment variable NOTES_FILE in the shell that starts omega, e.g. NOTES_FILE=<value> omega chat, or run omega plugins enable <id> to save them)",
    "acme.notes.notes: acme.notes.notes_add_note, acme.notes.notes_list_notes",
    'list_notes: {"notes":["Plugins run out of process."]}'
  ]);
});
