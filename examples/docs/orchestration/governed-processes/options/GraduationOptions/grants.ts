// GraduationOptions: toolGrants and skillGrants. Only admitted tools and skills become grants: a
// draft tool (no probes, never measured) makes graduation throw instead of being dropped.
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
  const converter = harness.defineTool({ // (1) a draft: no probes, so never admitted
    name: "converter",
    description: "Convert USD to EUR.",
    handler: (input: { usd: number }) => ({ eur: input.usd * 0.92 })
  });
  const writer = harness.defineAgentProcess({ name: "report-writer", main: async () => "ok" });

  const withoutGrants = writer.graduate({ accountId: "acct-acme" });
  let refused = "";
  try {
    writer.graduate({ accountId: "acct-acme", toolGrants: [converter] }); // (2)
  } catch (error) {
    refused = (error as { code?: string }).code ?? "";
  }
  await harness.stop();
  return {
    root,
    admitted: converter.admitted,
    allowedTools: withoutGrants.allowedTools,
    allowedSkills: withoutGrants.allowedSkills,
    refused
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
