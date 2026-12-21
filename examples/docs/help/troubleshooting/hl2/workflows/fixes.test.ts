// Each fix on the Workflows and durable runs page, run: the failure is gone, and the fix does what the
// page says it does.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  agentStep,
  createOmega,
  defineHarness,
  defineWorkflow,
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  InMemoryDurableRunStore,
  inputStep,
  outputStep
} from "@omega/core";
import { main as budget } from "./fix-budget.ts";
import { main as computeStep } from "./fix-compute-step.ts";
import { main as findRun } from "./fix-find-run.ts";
import { main as maxSupersteps } from "./fix-max-supersteps.ts";
import { main as newEpoch } from "./fix-new-epoch.ts";
import { main as resume } from "./fix-resume.ts";
import { worker } from "./fix-stale.ts";
import { parkedRun } from "./what-you-see.ts";

function dir(t: { after: (fn: () => void) => void }): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "omega-hl2-workflows-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const writer = { id: "writer", name: "Writer", instructions: "Write.", model: "echo", tools: [] };

test("fix-max-supersteps: the run that failed at 2 rounds succeeds", async () => {
  const draft = defineWorkflow({
    name: "Draft and polish",
    steps: [
      inputStep(),
      agentStep("draft", writer, { input: "{{input.text}}" }),
      agentStep("polish", writer, { input: "{{nodes.draft.content}}" }),
      outputStep("final", { inputFrom: "nodes.polish.content" })
    ]
  });
  const failed = await createOmega().runWorkflow(draft, { text: "Notes" }, { maxSupersteps: 2 });
  assert.equal(failed.status, "failed");
  const run = await maxSupersteps(draft, { text: "Notes" });
  assert.equal(run.status, "succeeded");
});

test("fix-resume: the answer under the run's own resumeKey completes the run", async () => {
  const { app, support, parked } = await parkedRun();
  const done = await resume(app, support, parked, "Order A-1042.");
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.output, { answer: "Order A-1042." });
});

test("fix-compute-step: a second drive replays the activity and re-runs the compute step without a conflict", async () => {
  const { first, again } = await computeStep();
  assert.equal(first.status, "succeeded");
  assert.equal(again.status, "succeeded");
  assert.deepEqual(again.steps.map((step) => [step.stepId, step.replayed]), [["fetch", true], ["summary", false]]);
  assert.equal(again.steps[1]!.result, first.steps[1]!.result);
});

test("fix-new-epoch: a new epochId runs the charge again once the bank is back", async () => {
  let up = false;
  const receipt = await newEpoch(() => {
    const now = up;
    up = true;
    return now;
  });
  assert.equal(receipt.status, "succeeded");
  assert.match(String((receipt.steps[0]!.result as { chargeId: string }).chargeId), /^ch_/);
});

test("fix-find-run: lists the runs the store holds, with their status", async (t) => {
  const storePath = join(dir(t), "runs.json");
  const controller = new DurableRunController({ runtime: createOmega().runtime, store: new FileDurableRunStore(storePath) });
  const run = await controller.submit(writer, { input: "Summarize." });
  assert.deepEqual(await findRun(storePath), [`${run.id} queued writer`]);
});

test("fix-stale: a long stale window leaves a live claim alone; a zero window recovers it", async () => {
  const store = new InMemoryDurableRunStore();
  const controller = new DurableRunController({ runtime: createOmega().runtime, store });
  const run = await controller.submit(writer, { input: "Summarize." });
  await controller.claim(run.id, { workerId: "worker-a" });
  const careful = await worker(controller, "worker-b").run();
  assert.equal(careful.dispatched, 0);
  const eager = await new DurableRunWorker({ controller, workerId: "worker-c", recoverStaleAfterMs: 0 }).run();
  assert.equal(eager.dispatched, 1);
});

test("fix-budget: a budget above the run's spend lets it finish; a breach is read from the error code", async (t) => {
  const root = dir(t);
  const harness = await defineHarness({ name: "desk", rootDir: join(root, "state"), sandboxOptions: { baseDir: root }, sandbox: "local" }).start();
  t.after(() => harness.stop());
  assert.equal(await budget(harness), "stopped: done");
  const breached = await budget(harness, 0.05);
  assert.match(breached, /^killed: Agent process agent_process_\S+ killed on budget breach\.$/);
});
