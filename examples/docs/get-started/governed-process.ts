// A governed process: the harness runs `main` in a sandbox workspace with a budget, and a check the
// agent does not control decides whether the result counts. No model is needed for this one.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHarness } from "@omega/core";

const WRITE = "require('fs').writeFileSync('report.txt', 'All systems normal')";
const CHECK = "process.exit(require('fs').readFileSync('report.txt', 'utf8').length > 0 ? 0 : 1)";

export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-governed-"));
  const harness = await defineHarness({ name: "report-desk", rootDir, sandbox: "local" }).start(); // (1)
  try {
    const writer = harness.defineAgentProcess({
      name: "report-writer",
      duty: "write a one-line status report",
      budget: { maxCostUsd: 0.5 },
      main: async (ctx) => {
        await ctx.exec({ command: process.execPath, args: ["-e", WRITE] }); // (2)
        const receipt = await ctx.verify([process.execPath, "-e", CHECK]); // (3)
        return { verified: receipt.status };
      }
    });
    const run = await writer.start();
    console.log(`main returned ${JSON.stringify(run.value)}`);
    console.log(`promotion: ${run.promotions[0]?.decision}`);
    return run;
  } finally {
    await harness.stop();
    await rm(rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
