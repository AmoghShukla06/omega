// GovernedCommandSpec: producer and requiredTrustTier. producer is the identity the promotion rules
// compare with the grader (the harness name when omitted), so a result graded by the identity that
// produced it is caught. requiredTrustTier is the tier the receipt's contract asks for.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

const node = process.execPath;

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "build-desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const byAgent = await harness.runGovernedCommand({
    command: node,
    args: ["-e", "0"],
    producer: "agent:migrator" // (1)
  });
  const selfGraded = await harness.runGovernedCommand({
    command: node,
    args: ["-e", "0"],
    producer: "harness-os-command-oracle" // (2) the grader's own id
  });
  const weakContract = await harness.runGovernedCommand({
    command: node,
    args: ["-e", "0"],
    requiredTrustTier: "weak" // (3)
  });
  await harness.stop();
  const summary = (result: typeof byAgent) => {
    const decision = result.decision.reason.replace(/^.*decision=/, "");
    return `${decision}; contract asks ${result.receipt.contract?.requiredTrustTier}`;
  };
  return {
    root,
    byAgent: summary(byAgent),
    selfGraded: summary(selfGraded),
    weakContract: summary(weakContract)
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
