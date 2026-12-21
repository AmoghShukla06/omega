// @omega/sdk quickstart - a governed agent from the public facade ALONE.
//
// This imports ONLY from @omega/sdk (here the built dist) - no @omega/core deep imports - to prove a
// fresh consumer gets a complete, receipt-backed runtime from the one public entrypoint.
//
// Build first:  pnpm install && pnpm build at the repo root (building only core and sdk is not supported
//               on a fresh clone: core needs @omega/memory's dist/)
// Run:          node packages/sdk/examples/quickstart.mjs
// Test:         node --test packages/sdk/examples/quickstart.test.mjs
// Exits non-zero on any fail-closed breach.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineHarness } from "../dist/index.js";

const rootDir = mkdtempSync(path.join(tmpdir(), "omega-sdk-quickstart-"));

async function main() {
  // 1. Boot a durable, governed harness (every plane wired, fail-closed) - one call.
  const harness = await defineHarness({ name: "sdk-quickstart", rootDir, sandbox: "local" }).start();
  console.log(`[boot]   harness "${harness.name}" up; durable=${harness.durable}`);

  // 2. Write a one-file agent. Its body runs against a governed context; the harness promotes verified work.
  const agent = harness.defineAgentProcess({
    name: "reporter",
    duty: "produce a verified report",
    budget: { maxCostUsd: 1.0 },
    main: async (ctx) => {
      await ctx.exec({ command: process.execPath, args: ["-e", "require('fs').writeFileSync('report.txt','omega sdk works')"] });
      const [artifact] = await ctx.artifacts.store(["report.txt"]);
      ctx.memory.append({ text: "wrote report.txt", data: { artifactId: artifact.id } });
      const receipt = await ctx.verify([
        process.execPath,
        "-e",
        "process.exit(require('fs').readFileSync('report.txt','utf8').includes('omega sdk works') ? 0 : 1)"
      ]);
      return { artifactId: artifact.id, verified: receipt.status };
    }
  });

  const run = await agent.start();
  console.log(`[agent]  main returned ${JSON.stringify(run.value)}`);
  console.log(`[verify] receipt=${run.receipts[0].status} tier=${run.receipts[0].verifier.trustTier}`);
  console.log(`[promote] decision=${run.promotions[0].decision} (durable ledger)`);

  await harness.stop();

  const ok = run.value?.verified === "passed" && run.promotions[0]?.decision === "promote" && run.record.status === "stopped";
  console.log(`\n${ok ? "OK" : "FAIL"}: a governed, verified, promoted agent from @omega/sdk alone.`);
  return ok ? 0 : 1;
}

main()
  .then((code) => {
    rmSync(rootDir, { recursive: true, force: true });
    process.exit(code);
  })
  .catch((error) => {
    rmSync(rootDir, { recursive: true, force: true });
    console.error("sdk quickstart failed:", error);
    process.exit(1);
  });
