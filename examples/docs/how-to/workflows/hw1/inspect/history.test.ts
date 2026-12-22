// "Inspect a workflow run": the page's CLI commands against a real store, in text and JSON, and the
// lineage history.ts reads from code.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WORKFLOW_RUN_LINEAGE_METADATA_KEY } from "@omega/core";
import { omega, tempDir } from "../plumbing.ts";
import { makeRuns } from "./check.ts";
import { history, main } from "./history.ts";

function setUp(t: { after: (fn: () => void) => void }) {
  const dir = tempDir("omega-howto-inspect-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, ...makeRuns(dir) };
}

test("steps 1-3: list, get and evidence, in text and in JSON", (t) => {
  const { dir, approved, waiting } = setUp(t);

  const list = omega(dir, ["workflow", "list"]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^Runs: 2$/m);
  const onlyWaiting = omega(dir, ["workflow", "list", "--status", "waiting"]);
  assert.match(onlyWaiting.stdout, /^Runs: 1$/m);
  assert.match(onlyWaiting.stdout, new RegExp(`^- ${waiting} waiting `, "m"));

  const get = omega(dir, ["workflow", "get", approved]);
  assert.match(get.stdout, /^Status: succeeded$/m);
  assert.match(get.stdout, /^Checkpoints: 7$/m);
  // --json adds the graph, the input, every checkpoint with its state, and the lineage.
  const { record } = JSON.parse(omega(dir, ["workflow", "get", approved, "--json"]).stdout);
  assert.equal(record.workflow.id, "release-notes");
  assert.equal(record.input.input, "Faster cold start");
  assert.equal(record.run.checkpoints.length, 7);
  assert.ok(record.run.checkpoints.every((checkpoint: { state: unknown }) => checkpoint.state !== undefined));
  assert.equal(record.metadata[WORKFLOW_RUN_LINEAGE_METADATA_KEY].continuations.length, 1);
  assert.equal(record.metadata[WORKFLOW_RUN_LINEAGE_METADATA_KEY].originalRunId, approved);

  const evidence = omega(dir, ["workflow", "evidence", approved]);
  assert.deepEqual(evidence.stdout.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.split(" ").slice(1, 4).join(" ")),
    ["input succeeded step=0", "draft succeeded step=1", "sign-off waiting step=2", "sign-off succeeded step=3", "final succeeded step=4"]);
  const json = JSON.parse(omega(dir, ["workflow", "evidence", approved, "--json"]).stdout).evidence;
  assert.deepEqual(json.checkpoints.map((c: { phase: string }) => c.phase),
    ["after_superstep", "after_superstep", "after_superstep", "waiting", "after_superstep", "after_superstep", "finished"]);
  assert.ok(json.steps.every((step: { checkpointIds: string[] }) => step.checkpointIds.length > 0));

  const missing = omega(dir, ["workflow", "get", "workflow_run_missing"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /^Workflow run not found: workflow_run_missing$/m);
});

test("step 4: history reads the steps and one continuation saved over the same record", async (t) => {
  const { dir, approved, waiting } = setUp(t);
  const store = join(dir, ".omega/workflow-runs.json");
  const read = await history(approved, store);
  assert.deepEqual(read.steps, ["0 input succeeded", "1 draft succeeded", "2 sign-off waiting", "3 sign-off succeeded", "4 final succeeded"]);
  assert.equal(read.lineage.runId, approved);
  assert.equal(read.lineage.continuationCount, 1);
  assert.equal(read.runIds[0], approved);
  assert.equal(read.runIds.length, 2);
  assert.notEqual(read.runIds[1], approved, "the continuation ran under its own run id");
  assert.match(read.continuations[0]!, /^omega-cli-approval from workflow_checkpoint_\S+ -> succeeded$/);

  const never = await history(waiting, store);
  assert.equal(never.lineage.continuationCount, 0);
  assert.deepEqual(never.runIds, [waiting]);
  await assert.rejects(history("workflow_run_missing", store), /No workflow run workflow_run_missing/);

  t.mock.method(console, "log", () => {});
  assert.equal((await main(approved, store))[0], `run ${approved}: succeeded, 1 continuation(s)`);
});
