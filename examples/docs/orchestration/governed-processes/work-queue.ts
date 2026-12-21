// Governed processes: the harness work queue. With a rootDir, every enqueue, lease and completion
// is appended to queue/work.jsonl, and the next boot on the same directory reads it back.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

export async function main() {
  const root = tempRoot();
  const config = {
    name: "report-desk",
    rootDir: join(root, "state"),
    sandbox: "local" as const,
    sandboxOptions: { baseDir: join(root, "sandboxes") }
  };
  const first = await defineHarness(config).start();
  const queue = first.os.workQueue;
  for (const day of ["2026-09-25", "2026-09-26"]) {
    queue.enqueue({ idempotencyKey: `report-${day}`, kind: "report", payload: { day } });
  }
  const lease = queue.lease("worker-1"); // (1)
  if (lease !== undefined) queue.complete(lease.leaseId);
  await first.stop();

  const second = await defineHarness(config).start(); // (2)
  const states = second.os.workQueue.list().map((item) => `${item.payload.day}: ${item.state}`);
  console.log(states.join("\n"));
  await second.stop();
  return states;
}

if (process.argv[1] === import.meta.filename) await main();
