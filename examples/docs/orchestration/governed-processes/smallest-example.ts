// Governed processes, smallest working example: a harness on a root directory runs one agent
// process that writes a file in its sandbox, verifies it with a check command, and returns.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHarness } from "@omega/core";

const WRITE = "require('fs').writeFileSync('status.md', 'All queues green.\\n')";
const CHECK = "process.exit(/green/.test(require('fs').readFileSync('status.md', 'utf8')) ? 0 : 1)";

export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-desk-")));
  mkdirSync(join(root, "sandboxes"));
  const harness = await defineHarness({
    name: "status-desk",
    rootDir: join(root, "state"), // (1)
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  try {
    const writer = harness.defineAgentProcess({
      name: "status-writer",
      duty: "write the nightly status line",
      budget: { maxCostUsd: 0.05 }, // (2)
      main: async (ctx) => {
        ctx.recordSpend({ costUsd: 0.01 });
        await ctx.exec({ command: process.execPath, args: ["-e", WRITE] }); // (3)
        const receipt = await ctx.verify([process.execPath, "-e", CHECK]); // (4)
        ctx.memory.append({ text: "status written" }, { tags: ["status"] });
        return { check: receipt.status };
      }
    });
    const result = await writer.start();
    console.log(`status: ${result.record.status}`);
    console.log(`value: ${JSON.stringify(result.value)}`);
    console.log(`spent: $${result.record.spend.costUsd.toFixed(2)} of $0.05`);
    console.log(`promotion: ${result.promotions.map((entry) => entry.decision).join(", ")}`);
    return { root, result };
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main();
