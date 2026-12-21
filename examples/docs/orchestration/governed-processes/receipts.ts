// Governed processes: receipts and promotion. ctx.verify runs a check command; its exit code
// becomes a receipt, and the harness records a promotion decision for it at once.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

const node = process.execPath;

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "fix-desk",
    rootDir: join(root, "state"),
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const fixer = harness.defineAgentProcess({
    name: "fixer",
    main: async (ctx) => {
      const before = await ctx.verify([node, "-e", "process.exit(1)"]); // (1)
      const after = await ctx.verify({ command: node, args: ["-e", "process.exit(0)"] }); // (2)
      return [before.status, after.status];
    }
  });
  const result = await fixer.start();
  console.log(`receipts: ${result.receipts.map((receipt) => receipt.status).join(", ")}`);
  console.log(`decisions: ${result.promotions.map((decision) => decision.decision).join(", ")}`);
  console.log(`ledger: ${harness.os.promotion.ledger.list().length} decisions`); // (3)
  await harness.stop();
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
