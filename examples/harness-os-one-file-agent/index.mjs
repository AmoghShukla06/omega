// Omega Agent Harness OS - the one-file agent (the SDK DX proof).
//
// A COMPLETE governed agent in one file: boot a durable harness, define an agent
// whose body does real sandboxed work, stores an artifact, and verifies it
// against reality - and the harness promotes the verified result through the same
// receipt-backed path the raw runtime uses, just without the manual wiring.
//
// Compare examples/harness-os-quickstart/index.mjs: that assembles the process,
// sandbox, contract, subject, reality.verify, second contract, and
// promotion.decide by hand (~50 lines of body). Here the agent body is ~12 lines.
//
// Build first:  pnpm --filter @omega/core build
// Run:          node examples/harness-os-one-file-agent/index.mjs

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineHarness } from "../../packages/core/dist/harness-os-sdk.js";

// Resolve symlinks first: the local sandbox refuses a workspace base that is a symlink, and tmpdir()
// can be one (on macOS with TMPDIR unset it is /tmp -> /private/tmp). The sandbox's base defaults to
// tmpdir(), so pass the resolved path to it as well as using it for the harness root.
const tmpBase = realpathSync(tmpdir());
const rootDir = mkdtempSync(path.join(tmpBase, "omega-one-file-agent-"));

async function main() {
  // 1. Boot a durable, governed harness (one call; every plane wired, fail-closed).
  const harness = await defineHarness({ name: "one-file-demo", rootDir, sandboxOptions: { baseDir: tmpBase }, sandbox: "local" }).start();
  console.log(`[boot]  harness "${harness.name}" up; durable=${harness.durable}`);

  // 2. Define a one-file agent. Its body gets a governed context.
  const agent = harness.defineAgentProcess({
    name: "reporter",
    duty: "produce a verified report",
    budget: { maxCostUsd: 1.0 },
    main: async (ctx) => {
      // real sandboxed work: write a file
      await ctx.exec({ command: process.execPath, args: ["-e", "require('fs').writeFileSync('report.txt','omega harness os works')"] });
      // store it as an immutable, content-addressed artifact
      const [artifact] = await ctx.artifacts.store(["report.txt"]);
      ctx.log(`stored artifact ${artifact.id}`);
      // record a scoped memory note + some spend against the budget
      ctx.memory.append({ text: "wrote report.txt", data: { artifactId: artifact.id } });
      ctx.recordSpend({ costUsd: 0.02, tokens: 128 });
      // verify against reality: the harness promotes the receipt for us
      const receipt = await ctx.verify([process.execPath, "-e",
        "process.exit(require('fs').readFileSync('report.txt','utf8').includes('omega harness os works') ? 0 : 1)"]);
      return { artifactId: artifact.id, verified: receipt.status };
    }
  });

  // 3. Run it. One await; the harness spawns the process, enforces the budget,
  //    promotes the verified work, and finalizes - all receipt-backed.
  const run = await agent.start();
  console.log(`[agent] main returned ${JSON.stringify(run.value)}`);
  console.log(`[verify] receipt=${run.receipts[0].status} tier=${run.receipts[0].verifier.trustTier}`);
  console.log(`[promote] decision=${run.promotions[0].decision} (recorded to the durable ledger)`);
  console.log(`[process] ${run.record.identity.role} -> ${run.record.status}; spend=$${run.record.spend.costUsd}`);

  await harness.stop();

  const ok = run.value?.verified === "passed" && run.promotions[0]?.decision === "promote" && run.record.status === "stopped";
  console.log(`\n${ok ? "OK" : "FAIL"}: a governed, verified, promoted agent in one file.`);
  return ok ? 0 : 1;
}

main()
  .then((code) => {
    rmSync(rootDir, { recursive: true, force: true });
    process.exit(code);
  })
  .catch((error) => {
    rmSync(rootDir, { recursive: true, force: true });
    console.error("one-file agent failed:", error);
    process.exit(1);
  });
