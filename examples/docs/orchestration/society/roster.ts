// Societies: a declared roster. harness.defineSociety turns each member into a process in the
// harness's table and returns a handle for assigning and moving work. It runs nothing itself.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "release-desk",
    rootDir: join(root, "state"), // (1)
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const crew = harness.defineSociety({
    name: "release-crew",
    members: [
      { name: "researcher", duty: "gather evidence for each fix", capacity: 2 },
      { name: "implementer", duty: "make the change" }
    ]
  });
  const first = crew.assign({ description: "Fix the login timeout" }); // (2)
  const second = crew.assign({ description: "Fix the upload retry" });
  const scheduler = harness.os.society("release-crew"); // (3)
  scheduler.startAssignment(first.workItemId);
  crew.complete(first.workItemId, { evidenceRefs: ["ci:run/5120"] });

  const roster = crew.roster();
  const roleOf = (id: string) => roster.find((member) => member.process.id === id)?.role;
  const members = roster.map((member) => `${member.role} (capacity ${member.capacity})`);
  console.log(`roster: ${members.join(", ")}`);
  for (const work of [first, second]) console.log(`${work.workItemId}: ${roleOf(work.assigneeId)}`);
  const ledger = harness.os.societyLedger("release-crew"); // (4)
  console.log(`ledger: ${ledger.map((event) => event.scheduleAction ?? event.kind).join(", ")}`);
  const durable = harness.os.societySummaries().map((summary) => summary.id); // (5)
  console.log(`durable societies: ${durable.join(", ")}`);
  await harness.stop();
  return { root, crew, first, second };
}

if (process.argv[1] === import.meta.filename) await main();
