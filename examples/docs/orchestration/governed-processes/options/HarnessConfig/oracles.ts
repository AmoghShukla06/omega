// HarnessConfig.oracles: extra reality oracles registered at boot, next to the built-in command
// oracle. os.reality.verify runs the strongest registered oracle whose kind the contract allows,
// and the receipt names it as the verifier.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    oracles: [
      {
        id: "changelog-lint", // (1)
        kind: "static_analysis",
        trustTier: "medium",
        version: "1.2.0",
        run: ({ subject }) => ({
          checks: [
            {
              id: "has-heading",
              status: String(subject.metadata?.text).startsWith("## ") ? "passed" : "failed",
              assertions: ["the entry starts with a level-2 heading"]
            }
          ]
        })
      }
    ],
    sandbox: "local"
  }).start();
  const { os } = harness;
  const contract = os.contracts.createGroundTruthContract({
    subjectKind: "changelog",
    requiredTrustTier: "medium",
    allowedOracleKinds: ["static_analysis"] // (2)
  });
  const verify = (text: string) =>
    os.reality.verify({ subject: { kind: "changelog", id: text, metadata: { text } }, contract });
  const good = await verify("## 2.4.0\nFixed the retry loop.");
  const bad = await verify("fixed stuff");
  await harness.stop();
  return {
    root,
    registered: os.reality.oracles().map((oracle) => `${oracle.id} (${oracle.kind}, ${oracle.role})`),
    good: good.status,
    bad: bad.status,
    verifier: good.verifier
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
