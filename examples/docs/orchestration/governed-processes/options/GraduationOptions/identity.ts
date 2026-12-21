// GraduationOptions: accountId, id and ownerId. accountId is required; id defaults to a slug of the
// process name; ownerId is copied onto the spec only when you pass it.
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
  const writer = harness.defineAgentProcess({
    name: "Nightly Report Writer",
    main: async () => "ok"
  });

  const byDefault = writer.graduate({ accountId: "acct-acme" }); // (1)
  const named = writer.graduate({
    accountId: "acct-acme",
    id: "reports-v2", // (2)
    ownerId: "user:dana"
  });
  let refused = "";
  try {
    writer.graduate({ accountId: " " }); // (3)
  } catch (error) {
    refused = (error as { code?: string }).code ?? "";
  }
  await harness.stop();
  const summary = (spec: typeof byDefault) =>
    ({ id: spec.id, ownerId: spec.ownerId, memoryScope: spec.memoryScope?.id });
  return {
    root,
    byDefault: summary(byDefault),
    named: summary(named),
    refused
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
