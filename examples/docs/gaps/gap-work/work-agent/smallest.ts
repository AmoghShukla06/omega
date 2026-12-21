// Components "Work agent", smallest working example: define the work agent, read its seven
// categories, and turn one category into a managed agent spec with its governance bound in.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagedAgentSpec, defineWorkAgent } from "@omega/core";

export async function main() {
  const definition = defineWorkAgent({
    name: "office", sandbox: "local",
    rootDir: mkdtempSync(join(tmpdir(), "work-agent-")), // (1)
    autonomy: { research: "ask_first" } // (2)
  });
  const work = await definition.start();

  for (const category of work.categories) {
    const { oracleKind, trustTier } = category.verification;
    console.log(`${category.category.padEnd(10)} ${category.defaultAutonomy.padEnd(9)} ` +
      `${oracleKind}/${trustTier}${category.launchReadOnly ? ", read-only" : ""}`);
  }

  const graduated = work.graduateCategory("research", { accountId: "acme" }); // (3)
  const spec = createManagedAgentSpec(graduated);
  console.log(`research agent: ${spec.id}, risky actions ${spec.approvalPolicy.riskyActions}, ` +
    `sandbox ${spec.sandboxPolicy.kind}, duty "${spec.purpose}"`);
  await work.stop();
  return { work, spec };
}

if (process.argv[1] === import.meta.filename) await main();
