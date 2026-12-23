// maxTurns: maxTurns working turns, then one forced final request; the task-wide limit of
// maxTurns + 2 model calls counts calls a task made before it resumed. trace receives every event,
// and onControllerReceipt the controller's turn and tool settings.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { createAgentLoopExecutor } from "@omega/core/harness-os-managed-agents";
import { withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./turns-no-key.ts";
import "./turns.ts";

test("two working turns, then a final request with tools turned off", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await main();
  assert.equal(requests.length, 3);
  assert.equal(requests[2]!.body["tool_choice"], "none");
  assert.equal(result.outcome.kind, "completed");
  assert.equal(result.receipts[0]!.identity.scheduling.tools.defaultConcurrency, 1);
  assert.ok((await result.trace.list()).some((event) => event.kind === "run.finished"), "trace got the run's events");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "request for turn 0: 1 tool offered",
    "request for turn 1: 1 tool offered",
    "request for turn 2: 1 tool offered, toolChoice none",
    'outcome: completed, "Order A-1042 is packed."',
    "controller receipts: 1, maxTurns 2"
  ]);
});

test("a resumed task that already made maxTurns + 2 model calls makes no more", async () => {
  const ctx = await managedTaskContext("Is order A-1042 ready?", {}, { modelAttemptCount: 4 });
  try {
    const executor = createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: () => [],
      maxTurns: 2
    });
    const { result: outcome, requests } = await withReplay({ exchanges: [] }, () => executor.executeTask(ctx));
    assert.equal(requests.length, 0);
    assert.equal(outcome.kind, "failed");
    assert.equal(outcome.result.failureCode, "budget_exceeded");
    assert.equal(outcome.result.failureReason, "Managed task exhausted its task-wide 4-model-call limit.");
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
});

test("maxTurns, toolConcurrency and maxConcurrentNestedRuns must be positive integers", () => {
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const make = (options: Record<string, number>) => () => createAgentLoopExecutor({ provider, buildTools: () => [], ...options });
  assert.throws(make({ maxTurns: 0 }), /maxTurns must be a positive safe integer/);
  assert.throws(make({ toolConcurrency: 1.5 }), /toolConcurrency must be a positive safe integer/);
  assert.throws(make({ maxConcurrentNestedRuns: 33 }), /maxConcurrentNestedRuns must be at most 32/);
  assert.throws(make({ maxUnreservedTaskTokens: -1 }), /maxUnreservedTaskTokens must be a positive safe integer/);
});
