// parseOmegaPluginManifest refuses each broken manifest with the error `omega plugins add` prints.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOmegaPluginManifest } from "@omega/core";
import { main } from "./manifest-rules.ts";

test("each rule refuses the manifest that breaks it", (t) => {
  const log = t.mock.method(console, "log", () => {});
  main();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines[0], "valid              ok");
  assert.match(lines[1]!, /id must be a namespaced lowercase id/);
  assert.match(lines[2]!, /command must not be an absolute path/);
  assert.match(lines[3]!, /url must be https \(http is accepted only for loopback\)/);
  assert.match(lines[4]!, /references \$\{config:NOTES_TOKEN\} but the manifest does not declare/);
  assert.match(lines[5]!, /is not a supported range/);
  assert.match(lines[6]!, /must declare at least one MCP server or command/);
  assert.deepEqual(lines.slice(7), [
    "engines.omega * on 0.0.1: true",
    "engines.omega >=0.0.1 on 0.0.1: true",
    "engines.omega ^1.0.0 on 0.0.1: false"
  ]);
});

test("defaults: config is required and secret; unknown contribution keys are recorded", () => {
  const parsed = parseOmegaPluginManifest({
    manifest: "omega-plugin/v1",
    id: "acme.notes",
    name: "Notes",
    version: "1.2.0",
    description: "Saves notes.",
    config: [{ name: "NOTES_FILE" }],
    contributes: { mcpServers: [{ name: "notes", url: "http://127.0.0.1:9/mcp" }], hooks: {}, commands: ["notes"] }
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.manifest.config, [{ name: "NOTES_FILE", description: "", required: true, secret: true }]);
  assert.equal(parsed.manifest.engines.omega, "*");
  assert.deepEqual(parsed.manifest.unsupportedContributions, ["commands", "hooks"]);
});
