// "Share settings with your team": a project config asks for less safety than the user config allows,
// and the chat keeps the user's floor, drops the project's MCP server and says so. Also: a config file
// that is not JSON is ignored with a warning, and the chat still starts.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { at, makeWorkspace, pipeChat } from "./chat-driver.ts";
import { describe, main } from "./team-config.ts";

test("the user's floors hold, the project's display and backend apply, its MCP server is dropped", async () => {
  const run = await main();
  assert.deepEqual(run.warnings.map((warning) => warning.path), ["learning", "tokenBudget", "mcpServers", "backend"]);
  assert.equal(at(run.config, "config.effective.backend"), "echo", "the project's saved backend, with no --backend flag");
  assert.equal(run.projectFile["_configVersion"], 1, "the chat stamps the schema version into the project file");
  assert.deepEqual(describe(run), [
    "startup warnings:",
    "  learning: Project chat config requested learning=true, but user config keeps learning=false.",
    "  tokenBudget: Project chat config requested tokenBudget=200000, but user config keeps the tighter 50000 token budget.",
    "  mcpServers: Project chat config declared 1 MCP server(s); ignored for safety (project-scope MCP servers are never auto-spawned). Add them to ~/.omega/config.json to trust them.",
    "  backend: This project's .omega/chat.config.json chose the offline echo backend: it repeats your message, and no model answers. Start with --backend <name> to use a model.",
    "in force (/config):",
    "  backend echo, learning false",
    "  budgets: 50000 tokens, $2",
    "  theme plain, statusline false",
    "  MCP servers: 0"
  ]);
});

test("preactionDeny: a project cannot turn it off once the user turned it on", () => {
  const ws = makeWorkspace({
    files: { ".omega/chat.config.json": JSON.stringify({ preactionDeny: false }) }
  });
  try {
    mkdirSync(join(ws.home, ".omega"), { recursive: true });
    writeFileSync(join(ws.home, ".omega", "config.json"), JSON.stringify({ chat: { preactionDeny: true } }));
    const run = pipeChat(ws, ["--backend", "echo"], "/config\n");
    const warnings = at(run.notices.find((notice) => "configWarnings" in notice), "configWarnings.warnings") as { path: string }[];
    assert.deepEqual(warnings.map((warning) => warning.path), ["preactionDeny"]);
    assert.equal(at(run.records[0], "config.effective.preactionDeny"), true);
  } finally {
    ws.cleanup();
  }
});

test("a project config that is not JSON is ignored with a warning, and the chat starts", () => {
  const ws = makeWorkspace({ files: { ".omega/chat.config.json": "{ not json" } });
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "hello\n");
    assert.equal(run.status, 0, run.stderr);
    const warnings = at(run.notices.find((notice) => "configWarnings" in notice), "configWarnings.warnings") as { code: string; source: string }[];
    assert.deepEqual(warnings.map((warning) => [warning.code, warning.source]), [["invalid-json", "project"]]);
    assert.equal(run.records[0]!["content"], "Echo: hello");
  } finally {
    ws.cleanup();
  }
});
