// Governed processes: what survives a crash. A writer died mid-run on the first boot. The next boot
// on the same rootDir finds it still "running", with its spend and the draft it saved; recovery
// marks it failed and a new process finishes the job from the draft.
import { join } from "node:path";
import { defineHarness, type HarnessHandle } from "@omega/core";
import { leaveACrashedWriter } from "./crashed-desk.ts";
import { tempRoot } from "./temp-root.ts";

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

export async function main() {
  const root = tempRoot();
  const config = {
    name: "report-desk",
    rootDir: join(root, "state"), sandbox: "local" as const,
    sandboxOptions: { baseDir: join(root, "sandboxes") }
  };
  await leaveACrashedWriter(config); // boot 1 ends with the host dying

  const harness = await defineHarness(config).start(); // boot 2, same rootDir
  const { orphans, draft } = recoverAfterCrash(harness);
  const rerun = await harness
    .defineAgentProcess({ name: "report-writer", main: async () => ({ published: draft }) }) // (3)
    .start();
  for (const record of harness.os.processes.listProcesses()) {
    console.log(`${record.identity.role}: ${record.status}, tokens=${record.spend.tokens}`);
  }
  console.log(`recovered draft: ${draft}`);
  await harness.stop();
  return { root, orphans, draft, rerun };
}

if (process.argv[1] === import.meta.filename) await main();
