// HarnessPromotionPolicy: allowSelfAuthoredGrader, allowBenchmarkGold and allowPrivateData. A
// receipt graded by the identity that produced the subject is rejected unless
// allowSelfAuthoredGrader is true. The other two act on evidence that declares benchmark-gold or
// private-data use, which a governed command or ctx.verify declares with evidenceHygiene.
import { join } from "node:path";
import { defineHarness, type HarnessPromotionPolicy } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  const run = async (promotionPolicy: HarnessPromotionPolicy) => {
    const harness = await defineHarness({
      name: "desk",
      sandboxOptions: { baseDir: join(root, "sandboxes") },
      promotionPolicy,
      sandbox: "local"
    }).start();
    const { decision } = await harness.runGovernedCommand({
      command: process.execPath,
      args: ["-e", "0"],
      producer: "harness-os-command-oracle", // (1) the same id as the grader
      evidenceHygiene: { benchmarkGoldUsed: true } // (2)
    });
    await harness.stop();
    type Report = { rules: { ruleId: string; status: string }[] };
    const report = decision.metadata?.promotionPolicy as Report;
    const rule = (id: string) => report.rules.find((entry) => entry.ruleId === id)?.status;
    return {
      decision: decision.reason.replace(/^.*decision=/, ""),
      benchmarkGold: rule("no-benchmark-gold"),
      privateData: rule("no-private-data")
    };
  };
  return {
    root,
    strict: await run({}),
    selfGradingAllowed: await run({ allowSelfAuthoredGrader: true }), // (3)
    everythingAllowed: await run({
      allowSelfAuthoredGrader: true,
      allowBenchmarkGold: true, // (4)
      allowPrivateData: true
    })
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
