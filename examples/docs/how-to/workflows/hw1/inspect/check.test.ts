// Pins what the "Check that it works" script prints: the store's runs, one run's steps, its lineage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

export const EXPECTED = [
  "$ omega workflow list",
  "Workflow run store: .omega/workflow-runs.json",
  "Runs: 2",
  "",
  "- <approved> succeeded workflow=release-notes steps=5 checkpoints=7 events=26",
  "- <waiting> waiting workflow=release-notes steps=3 checkpoints=4 events=15",
  "",
  "$ omega workflow get <approved>",
  "Workflow run: <approved>",
  "Store: .omega/workflow-runs.json",
  "Workflow: release-notes",
  "Trace: <trace>",
  "Status: succeeded",
  "Steps: 5",
  "Checkpoints: 7",
  "Stream events: 26",
  "",
  "Output: {\"notes\":\"Echo: Faster cold start\",\"approved\":true}",
  "",
  "$ omega workflow evidence <approved>",
  "Workflow evidence: <approved>",
  "Store: .omega/workflow-runs.json",
  "Workflow: release-notes",
  "Status: succeeded",
  "Stream events: 26",
  "Agent runs: 1 (child workflows included)",
  "Output: {\"notes\":\"Echo: Faster cold start\",\"approved\":true}",
  "",
  "- input succeeded step=0 input=Faster cold start output=Faster cold start",
  "- draft succeeded step=1 input=Faster cold start output={\"id\":\"<run>\",\"agentId\":\"writer\",\"sessionId\":\"<sess...",
  "- sign-off waiting step=2 input=Echo: Faster cold start output={\"waiting\":{\"kind\":\"approval\",\"nodeId\":\"sign...",
  "- sign-off succeeded step=3 input=Echo: Faster cold start output={\"kind\":\"approval\",\"nodeId\":\"sign-off\",\"ap...",
  "- final succeeded step=4 input={\"notes\":\"Echo: Faster cold start\",\"approved\":true} output={\"notes\":\"Echo: F...",
  "",
  "history.ts:",
  "steps: 0 input succeeded | 1 draft succeeded | 2 sign-off waiting | 3 sign-off succeeded | 4 final succeeded",
  "lineage: succeeded, 1 continuation",
  "continuation: omega-cli-approval from <workflow_checkpoint> -> succeeded",
  "run ids: <approved>, <workflow_run>"
];

test("the check lists the store, reads the approved run, and follows its lineage", async () => {
  assert.deepEqual(await main(), EXPECTED);
});
