// Governed processes: graduation. A process definition maps to a managed agent spec, which
// createManagedAgentSpec validates. Nothing starts: main() stays code, and the spec is data.
import { join } from "node:path";
import { createManagedAgentSpec, defineHarness } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "report-desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const writer = harness.defineAgentProcess({
    name: "Report Writer",
    duty: "write tonight's support status report",
    scopes: ["reports:write"],
    budget: { maxTokens: 4_000, maxWallMs: 60_000 },
    main: async () => "report"
  });
  const input = writer.graduate({ accountId: "acct-acme", schedule: "0 2 * * *" }); // (1)
  const spec = createManagedAgentSpec(input); // (2)
  console.log(`id: ${spec.id}; purpose: ${spec.purpose}`);
  console.log(`budget: ${JSON.stringify(spec.budget)}`);
  console.log(`approval: ${JSON.stringify(spec.approvalPolicy)}`);
  console.log(`sandbox: ${spec.sandboxPolicy.kind}`);
  await harness.stop();
  return { input, spec };
}

if (process.argv[1] === import.meta.filename) await main();
