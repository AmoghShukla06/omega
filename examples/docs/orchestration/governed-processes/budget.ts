// Governed processes: a budget. A scanner that pays per page is killed by the call to recordSpend
// that takes its spend over maxCostUsd, and the throw unwinds main before that page is noted.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "contracts-desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const scanner = harness.defineAgentProcess({
    name: "page-scanner",
    budget: { maxCostUsd: 0.05 },
    main: async (ctx) => {
      for (let page = 1; page <= 5; page += 1) {
        ctx.recordSpend({ costUsd: 0.02 }); // (1)
        ctx.memory.append({ text: `scanned page ${page}` });
      }
      return { scanned: 5 };
    }
  });
  const result = await scanner.start();
  const notes = harness.os.memory.list().map((event) => event.content?.text);
  console.log(`status: ${result.record.status} (${result.record.endReasonCategory})`);
  console.log(`error: ${(result.error as { code?: string } | undefined)?.code}`);
  console.log(`spent: $${result.record.spend.costUsd.toFixed(2)}`);
  console.log(`pages noted: ${notes.length}`);
  await harness.stop();
  return { result, notes };
}

if (process.argv[1] === import.meta.filename) await main();
