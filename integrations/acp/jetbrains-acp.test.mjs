import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const config = JSON.parse(readFileSync(new URL("./jetbrains-acp.json", import.meta.url), "utf8"));
const docs = readFileSync(
  new URL("../../docs/public-docs/get-started/editor-extension.md", import.meta.url),
  "utf8",
);

test("JetBrains config uses the documented custom ACP agent shape", () => {
  assert.deepEqual(config, {
    default_mcp_settings: {},
    agent_servers: {
      Omega: {
        command: "omega",
        args: ["acp"],
      },
    },
  });
});

test("JetBrains setup docs match the shipped config", () => {
  assert.match(docs, /`~\/\.jetbrains\/acp\.json`/);
  assert.match(docs, /"command": "omega"/);
  assert.match(docs, /"args": \["acp"\]/);
  assert.doesNotMatch(docs, /integrations\/acp\/omega-acp\.mjs/);
});
