// The diagnostics page's transcripts, each checked for what the page says about it: the exit status,
// the check or line it points at, and that nothing depends on this machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./transcripts.ts";

test("omega doctor on a fresh setup: twelve checks in four groups, one warning, exit 0", async () => {
  const { transcript, runs } = await main("doctor");
  assert.equal(runs[0]?.status, 0);
  assert.equal((transcript.match(/^ {4}[✓▲✗] /gmu) ?? []).length, 12);
  assert.match(transcript, /^ {4}✓ browser tools · <readiness>$/mu);
  assert.match(transcript, /▲ AI connection · none connected .* fix: omega login/u);
  assert.match(transcript, /^ {4}✓ Node\.js · Node v<version>$/mu);
  assert.match(transcript, /^ {2}▲ 1 warning: AI connection\. Next: omega login$/mu);
});

test("a stdio command missing from PATH and an unfilled placeholder each fail, and doctor exits 1", async () => {
  const { transcript, runs } = await main("doctor-mcp");
  assert.equal(runs.at(-1)?.status, 1);
  assert.match(transcript, /✗ MCP commands · "search": command "no-such-mcp-server" not found on PATH/u);
  assert.match(transcript, /✗ MCP placeholders · "files" still contains literal "<path to server\.mjs>"/u);
  assert.match(transcript, /✗ problems found\n\(exit status 1\)$/u);
});

test("--fix points a chat pinned to echo at the connected vendor, keeping a backup", async () => {
  const { transcript, runs } = await main("doctor-fix");
  assert.deepEqual(runs.slice(1).map((run) => run.status), [0, 0]);
  assert.match(transcript, /▲ chat default model · chat pinned to the offline 'echo' model while anthropic is connected/u);
  assert.match(transcript, /✓ fixed: .* → wrote anthropic\/claude-opus-5-5 \(backed up to \.\/\.omega\/chat\.config\.json\.bak\)/u);
  assert.match(transcript, /"backend": "anthropic",\n {2}"model": "claude-opus-5-5"\n\}$/u);
});

test("--json: an omega-doctor-report/v1 with the same twelve check ids", async () => {
  const { transcript } = await main("doctor-json");
  assert.match(transcript, /^protocol: omega-doctor-report\/v1\nok: true {2}summary: \{"ok":11,"warn":1,"fail":0\}/u);
  assert.match(transcript, /checks: node=ok, windows-prerequisites=ok, update-cache=ok, credentials=warn, .*user-config=ok, browser=ok\nexit status 0$/u);
});

test("auth status, models, provider check, permissions and audit read without a network", async () => {
  const auth = await main("auth-status");
  assert.match(auth.transcript, /store: ~\/\.omega\/connect\.json[\s\S]*anthropic: apiKey \(manual\) secret\(anthropic-apiKey:…-key\)/u);
  assert.doesNotMatch(auth.transcript, /placeholder-not-a-key/u, "the key is never printed whole");
  const models = await main("models");
  assert.match(models.transcript, /\$ omega models --provider google --grep 3\.5-flash\n[\s\S]*Google \(Gemini\) \(google\) — 2 models\n {2}gemini-3\.5-flash\n {2}gemini-3\.5-flash-lite\n/u);
  const check = await main("provider-check");
  assert.deepEqual(check.runs.map((run) => run.status), [1, 0]);
  assert.match(check.transcript, /credential=env\b/u);
  const queue = await main("permissions-audit");
  assert.match(queue.transcript, /Requests: 0\n\n\$ omega audit logs list\n\(no audit entries\)$/u);
});

test("omega mcp test connects to a working server and names the missing command of a broken one", async () => {
  const { transcript, runs } = await main("mcp-test");
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 1]);
  assert.match(transcript, /✓ connected \(<n>ms\) · 3 tools\n {2}tools: {5}3 — add_note, list_notes, server_env/u);
  assert.match(transcript, /details: MCP server 'search' unavailable: spawn no-such-mcp-server ENOENT/u);
});

test("OMEGA_TRACE_FILE makes omega run write its trace events to a file", async () => {
  const { transcript, runs } = await main("trace");
  assert.equal(runs[0]?.status, 0);
  assert.match(transcript, /run-trace\.json: 6 events\n {2}run\.started\n[\s\S]*model\.requested\n {2}model\.responded\n {2}run\.finished$/u);
});
