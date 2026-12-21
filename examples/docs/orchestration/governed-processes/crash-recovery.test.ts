// After a crash the next boot sees the dead process as "running" with its spend and memory; the
// recovery marks it failed, a rerun is a new process with a fresh budget, and the dead process's
// sandbox workspace is still on disk.
import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defineHarness } from "@omega/core";
import { main } from "./crash-recovery.ts";
import { leaveACrashedWriter } from "./crashed-desk.ts";
import { tempRoot } from "./temp-root.ts";

test("the simulated crash leaves a running row with its spend and draft on disk", async (t) => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { name: "report-desk", rootDir: join(root, "state"), sandbox: "local" as const, sandboxOptions: { baseDir: join(root, "sandboxes") } };
  await leaveACrashedWriter(config);
  const harness = await defineHarness(config).start();
  const [row] = harness.os.processes.listProcesses();
  assert.equal(row?.status, "running");
  assert.equal(row?.spend.tokens, 204);
  assert.equal(harness.os.memory.list()[0]?.producer.processId, row?.ref.id);
  await harness.stop();
});

test("boot 2 fails the orphan, recovers its draft and reruns without it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { root, orphans, draft, rerun } = await main();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(orphans.length, 1);
  assert.equal(orphans[0]!.status, "failed");
  assert.equal(orphans[0]!.endReason, "host died; main() is not resumed");
  assert.equal(draft, "Closed 39 of 42 new tickets; 1 incident.");
  assert.equal(rerun.record.status, "stopped");
  assert.deepEqual(rerun.value, { published: draft });
  assert.notEqual(rerun.record.ref.id, orphans[0]!.ref.id);
  assert.equal(rerun.record.spend.tokens, 0);
  const workspaces = readdirSync(join(root, "sandboxes")).filter((name) => name.startsWith("omega-sbx-"));
  assert.equal(workspaces.length, 0, "the next boot sweeps the crashed writer's workspace");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "report-writer: failed, tokens=204",
    "report-writer: stopped, tokens=0",
    "recovered draft: Closed 39 of 42 new tickets; 1 incident."
  ]);
});
