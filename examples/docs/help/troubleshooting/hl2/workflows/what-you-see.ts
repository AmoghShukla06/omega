// The library-side "What you see" blocks of the Workflows and durable runs troubleshooting page. Each
// case sets up one failure with the keyless echo model and prints what the caller gets. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentStep,
  AgentWorkflowRunner,
  createOmega,
  defineHarness,
  defineWorkflow,
  DurableRunController,
  InMemoryDurableRunStore,
  InMemoryOmegaDurableTaskJournalStore,
  inputStep,
  outputStep,
  runOmegaDurableTaskEpoch,
  waitStep
} from "@omega/core";

const writer = { id: "writer", name: "Writer", instructions: "Write.", model: "echo", tools: [] };

/** A workflow parked at a wait step, and the app that ran it. */
export async function parkedRun(stepId = "reply") {
  const app = createOmega();
  const support = defineWorkflow({
    name: "Clarify a ticket",
    steps: [
      inputStep(),
      waitStep(stepId, { resumeKey: "customer-reply" }),
      outputStep("final", { input: { answer: `{{nodes.${stepId}.value}}` } })
    ]
  });
  const parked = await app.runWorkflow(support, { ticket: "T-77" });
  return { app, support, parked };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

export const CASES: Readonly<Record<string, () => Promise<string>>> = {
  "max-supersteps": async () => {
    const draft = defineWorkflow({
      name: "Draft and polish",
      steps: [
        inputStep(),
        agentStep("draft", writer, { input: "{{input.text}}" }),
        agentStep("polish", writer, { input: "{{nodes.draft.content}}" }),
        outputStep("final", { inputFrom: "nodes.polish.content" })
      ]
    });
    const run = await createOmega().runWorkflow(draft, { text: "Notes" }, { maxSupersteps: 2 });
    return `${run.status}: ${JSON.stringify(run.output)}`;
  },
  "still-waiting": async () => {
    const { app, support, parked } = await parkedRun();
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const again = await runner.resume(
      support.workflow,
      { input: { ticket: "T-77" }, metadata: { workflowResumes: { customer_reply: "Order A-1042." } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    return `${again.status}: ${JSON.stringify(again.output)}`;
  },
  "unknown-node": async () => {
    const { app, parked } = await parkedRun();
    const renamed = (await parkedRun("answer")).support; // the step is now called "answer"
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    await runner.resume(
      renamed.workflow,
      { input: { ticket: "T-77" }, metadata: { workflowResumes: { "customer-reply": "Order A-1042." } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    return "resumed";
  },
  "journal-conflict": async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let calls = 0;
    const steps = [{ stepId: "stamp", stepKind: "compute" as const, handler: () => ({ result: `call ${++calls}` }) }];
    await runOmegaDurableTaskEpoch({ taskId: "report-7", epochId: "attempt-1", steps, journal });
    await runOmegaDurableTaskEpoch({ taskId: "report-7", epochId: "attempt-1", steps, journal });
    return "replayed";
  },
  "failed-epoch": async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const steps = [{
      stepId: "charge",
      stepKind: "activity" as const,
      input: { amountUsd: 42 },
      handler: () => { throw new Error("bank unavailable"); }
    }];
    const first = await runOmegaDurableTaskEpoch({ taskId: "pay-7", epochId: "attempt-1", steps, journal });
    await runOmegaDurableTaskEpoch({ taskId: "pay-7", epochId: "attempt-1", steps, journal });
    return first.status;
  },
  "run-not-found": async () => {
    const controller = new DurableRunController({ runtime: createOmega().runtime, store: new InMemoryDurableRunStore() });
    await controller.claim("durable_run_missing", { workerId: "worker-1" });
    return "claimed";
  },
  "claim-running": async () => {
    const controller = new DurableRunController({ runtime: createOmega().runtime, store: new InMemoryDurableRunStore() });
    const run = await controller.submit(writer, { input: "Summarize last night's alerts." });
    await controller.claim(run.id, { workerId: "worker-a" });
    await controller.claim(run.id, { workerId: "worker-b" });
    return "claimed twice";
  },
  "budget-exceeded": async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-hl2-budget-")));
    const harness = await defineHarness({ name: "desk", rootDir: join(root, "state"), sandboxOptions: { baseDir: root }, sandbox: "local" }).start();
    try {
      const spender = harness.defineAgentProcess({
        name: "spender",
        budget: { maxCostUsd: 0.05 },
        main: async (ctx) => {
          ctx.recordSpend({ costUsd: 0.04 });
          ctx.recordSpend({ costUsd: 0.04 });
          return "done";
        }
      });
      const result = await spender.start();
      const error = result.error as { name: string; code: string; message: string };
      return `status: ${result.record.status}\n${error.name} (${error.code}): ${error.message}`;
    } finally {
      await harness.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }
};

export async function main(name = "max-supersteps"): Promise<string> {
  const run = CASES[name];
  if (run === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  try {
    return (await run()).replace(UUID, "<id>");
  } catch (error) {
    const { name: kind, message } = error as Error;
    return `${kind}: ${message}`.replace(UUID, "<id>");
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
