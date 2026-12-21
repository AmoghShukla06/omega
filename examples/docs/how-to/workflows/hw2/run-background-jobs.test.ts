// "Run background jobs": queueing calls no model; the worker claims the oldest run first, runs it on
// the runtime with the page's tool and model, stamps its id on the run, and records each outcome;
// a run that cannot run is recorded as failed, and the worker goes on to the next one.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SqliteDurableRunStore } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { JOB_ANSWERS, JOB_TICKETS, jobExchanges } from "./replies.ts";
import {
  drainJobs,
  enqueueTicket,
  main,
  openJobs,
  readJob,
  triage
} from "./run-background-jobs.ts";

function tempStore(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-jobs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "runs.sqlite");
}

test("step 3: queueing a job writes a queued run and calls no model", async (t) => {
  const storePath = tempStore(t);
  const { result: id, requests } = await withReplay({ exchanges: [] }, () =>
    enqueueTicket(storePath, JOB_TICKETS[0]!)
  );
  assert.equal(requests.length, 0);
  const store = await SqliteDurableRunStore.open(storePath);
  t.after(() => store.close());
  const run = (await store.get(id))!;
  assert.equal(run.status, "queued");
  assert.deepEqual(run.agent, triage);
  assert.deepEqual(run.input, { input: JOB_TICKETS[0] });
});

test("step 4: the worker runs each job with the tool, oldest first, and records it", async (t) => {
  const storePath = tempStore(t);
  const ids = [];
  for (const ticket of JOB_TICKETS) ids.push(await enqueueTicket(storePath, ticket));
  const { result: drained, requests } = await withReplay({ exchanges: jobExchanges }, () =>
    drainJobs(storePath)
  );
  assert.deepEqual(
    { dispatched: drained.dispatched, stoppedReason: drained.stoppedReason },
    { dispatched: 2, stoppedReason: "idle" }
  );
  assert.deepEqual(drained.runs.map((run) => run.id), ids, "oldest first");
  // The model was offered the one tool, and saw each order's lookup result.
  assert.deepEqual(requests.map((r) => r.view.tools), [
    ["lookup_order"], ["lookup_order"], ["lookup_order"], ["lookup_order"]
  ]);
  assert.match(requests[1]!.view.toolResults[0]!.output, /"charges":2/);

  for (const [index, id] of ids.entries()) {
    assert.deepEqual(await readJob(storePath, id), {
      status: "succeeded",
      answer: JOB_ANSWERS[index],
      error: "" // a claim clears the error; only a failed run carries one
    });
  }
  const store = await SqliteDurableRunStore.open(storePath);
  t.after(() => store.close());
  const run = (await store.get(ids[0]!))!;
  assert.equal(run.metadata?.assignedWorkerId, "jobs-1");
  assert.deepEqual(run.output?.toolResults.map((r) => r.name), ["lookup_order"]);
});

test("a job the runtime cannot run is recorded as failed, and the worker goes on", async (t) => {
  const storePath = tempStore(t);
  const { store, controller } = await openJobs(storePath);
  const broken = await controller.submit({ ...triage, model: "vertex:gemini-3.5-flash" }, {
    input: JOB_TICKETS[0]!
  });
  store.close();
  const good = await enqueueTicket(storePath, JOB_TICKETS[0]!);

  const { result: drained } = await withReplay({ exchanges: jobExchanges.slice(0, 2) }, () =>
    drainJobs(storePath)
  );
  assert.equal(drained.dispatched, 2);
  const failed = await readJob(storePath, broken.id);
  assert.equal(failed.status, "failed");
  assert.equal(
    failed.error,
    "Agent contract blocked:\n$.model: No provider is registered for model 'vertex:gemini-3.5-flash'. Pass --provider-id vertex:gemini-3.5-flash on omega worker, or queue the run with --backend vertex --model gemini-3.5-flash."
  );
  assert.equal((await readJob(storePath, good)).status, "succeeded");
});

test("main queues two tickets, drains them and prints each answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const storePath = tempStore(t);
  await withReplay({ exchanges: jobExchanges }, () => main(storePath));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["queued 2 jobs"],
    ["jobs-1 ran 2, then stopped: idle"],
    [`succeeded: ${JOB_ANSWERS[0]}`],
    [`succeeded: ${JOB_ANSWERS[1]}`]
  ]);
});
