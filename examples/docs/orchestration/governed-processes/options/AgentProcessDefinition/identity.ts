// AgentProcessDefinition: name, duty, scopes and societyId. They are recorded on the process row
// (the name as its role, the scopes as its permissions); the harness does not check the scopes.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const run = await harness
    .defineAgentProcess({
      name: "invoice-reader", // (1)
      duty: "read supplier invoices and extract totals",
      scopes: ["invoices:read"], // (2)
      societyId: "finance-crew", // (3)
      main: async (ctx) => ctx.memory.scope.id
    })
    .start();
  await harness.stop();
  const { identity, permissions, ref, kind } = run.record;
  return { root, identity, permissions, societyId: ref.societyId, kind, memoryScope: run.value };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, memoryScope: _scope, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
