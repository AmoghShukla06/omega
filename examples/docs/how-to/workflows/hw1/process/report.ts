// How-to: recover a governed agent process after its host dies. The harness keeps its process table
// and memory on disk, so the next boot finds the dead process still "running", with the spend and
// the draft it saved. Recovery marks it failed, and a new process finishes the job from the draft
// without paying for the model again.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { defineHarness, runAgent, type HarnessHandle } from "@omega/core";
import { reports } from "./services.ts";

// Step 1: boot the harness on a directory the next boot reads back.
export async function bootHarness(root: string) {
  mkdirSync(join(root, "sandboxes"), { recursive: true });
  return defineHarness({
    name: "report-desk",
    rootDir: join(root, "state"), // (1)
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local" // (2)
  }).start();
}

// Step 2: the process saves its expensive result as soon as it has it.
export const METRICS = { opened: 42, closed: 39, incidents: 1 };

export function reportWriter(harness: HarnessHandle, recoveredDraft?: string) {
  return harness.defineAgentProcess({
    name: "report-writer",
    budget: { maxTokens: 4_000 },
    main: async (ctx) => {
      let draft = recoveredDraft;
      if (draft === undefined) {
        const answer = await runAgent({
          name: "Reporter",
          instructions: "Write a one-line support status report from the metrics.",
          model: "openai:gpt-4o-mini"
        }, `Metrics: ${JSON.stringify(METRICS)}`);
        ctx.recordSpend({ tokens: answer.usage?.totalTokens ?? 0 }); // (1)
        draft = String(answer.content);
        ctx.memory.append({ text: draft }, { tags: ["draft"] }); // (2)
      }
      await reports.publish(draft); // (3)
      return { report: draft };
    }
  });
}

// Step 3: at the next boot, fail what was left running and pick up what it saved.
export function recoverAfterCrash(harness: HarnessHandle) {
  const orphans = harness.os.processes
    .listProcesses({ status: "running" }) // (1)
    .map((record) => harness.os.processes.fail(record.ref.id, "host died; main() is not resumed"));
  const ids = new Set(orphans.map((record) => record.ref.id));
  const drafts = harness.os.memory
    .list()
    .filter((event) => event.tags?.includes("draft") && ids.has(event.producer.processId ?? ""));
  return { orphans, draft: drafts.at(-1)?.content?.text }; // (2)
}

// Step 4: finish the job in a new process, from the saved draft.
export async function finishReport(harness: HarnessHandle) {
  const { orphans, draft } = recoverAfterCrash(harness);
  const rerun = await reportWriter(harness, draft).start(); // (1)
  return { orphans, rerun };
}

export async function main(root: string) {
  const harness = await bootHarness(root);
  const run = await reportWriter(harness).start();
  console.log(`${run.record.status}: ${JSON.stringify(run.value)}`);
  await harness.stop();
  return run;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".omega/report-desk");
