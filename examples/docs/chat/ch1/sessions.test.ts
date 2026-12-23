// chat/sessions-and-context "Resume, rewind and compact": sessions survive the process, resume by
// newest or by title, and /rewind is saved; /history, /rewind and /compact --dry-run make no model call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sessions.ts";

test("three processes share one durable session", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "$ omega chat --backend echo --json    # first process",
    "  turn 1: Echo: What changed in the last release?",
    "  turn 2: Echo: Draft the release notes",
    "  title: release notes",
    "  .omega/chat-sessions.v2: index.json, migration.json, records",
    "$ omega chat --backend echo --json --continue    # second process",
    "  resumed: 2 turns restored",
    '  history: 2 turns: user "What changed in the last release?", assistant "Echo: What changed in the last release?", user "Draft the release notes", assistant "Echo: Draft the release notes"',
    "  rewind: removed 1 turn (2 messages), 2 left, modelTurn=false",
    "  compact --dry-run: noop, 0 to summarize, 2 kept, modelSummaryCall=false",
    '  sessions: "release notes" (1 turn)',
    '$ omega chat --backend echo --json --continue="release notes"    # third process',
    "  resumed: 1 turn restored",
    '  history: 1 turn: user "What changed in the last release?", assistant "Echo: What changed in the last release?"'
  ]);
});
