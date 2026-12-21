// The smallest durable run: submit an agent run to a store, then let a worker claim it and run it.
// submit calls no model; the worker does, in whatever process drains the store.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  createOmega,
  createProviderFromModel,
} from "@future-agi/omega-core";

export async function main(storePath = ".omega/runs.json") {
  const model = process.env.OMEGA_MODEL ?? "openai:gpt-6.3-astra";
  const app = createOmega({ providers: [createProviderFromModel(model)] });
  const controller = new DurableRunController({
    runtime: app.runtime, // (1)
    store: new FileDurableRunStore(storePath), // (2)
  });

  const triage = {
    id: "ticket-triage",
    name: "Ticket triage",
    instructions: "Reply with the ticket's category and urgency in one sentence.",
    model,
    tools: [],
  };
  const queued = await controller.submit(triage, {
    input: "Ticket 102: I was charged twice for one order.",
  });
  console.log(`submitted ${queued.agent.id}: ${queued.status}`);

  const worker = new DurableRunWorker({ controller, workerId: "worker-1" }); // (3)
  const result = await worker.run();
  for (const run of result.runs)
    console.log(
      `${run.status}: ${run.status === "failed" ? (run.error ?? "unknown error") : run.output?.content}`,
    );
  console.log(`${result.workerId} ran ${result.dispatched}, then stopped: ${result.stoppedReason}`);
  return { queued, result };
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    const { result } = await main();
    if (result.runs.some((run) => run.status === "failed")) process.exitCode = 1;
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    console.error(cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause));
    process.exitCode = 1;
  }
}
