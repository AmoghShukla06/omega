// HarnessConfig: name, now and newId. The name labels the handle and is the default producer of
// governed commands. now replaces the clock of processes, receipts and memory events, and newId
// the id factory of receipts, so those come out the same on every run.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  let tick = 0;
  let serial = 0;
  const harness = await defineHarness({
    name: "nightly-desk", // (1)
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    now: () => Date.parse("2026-09-25T02:00:00.000Z") + 1_000 * tick++, // (2)
    newId: (prefix) => `${prefix}_${++serial}`,
    sandbox: "local" // (3)
  }).start();
  const run = await harness
    .defineAgentProcess({
      name: "checker",
      main: (ctx) => ctx.verify([process.execPath, "-e", "0"])
    })
    .start();
  await harness.stop();
  return {
    root,
    handle: harness.name,
    processId: run.record.ref.id,
    createdAt: run.record.createdAt,
    receiptId: run.receipts[0]?.id,
    receiptAt: run.receipts[0]?.generatedAt
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, processId: _processId, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
