// HarnessPromotionPolicy: minTrustTier and releaseTrustTier. A release's recorded gates translate
// to medium or weak evidence, so the release gate promotes at its default floor (medium) and
// rejects when either setting asks for strong.
import { join } from "node:path";
import {
  agent,
  createAgentReleaseRecord,
  defineHarness,
  type HarnessPromotionPolicy
} from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  const reporter = agent({
    name: "Reporter",
    instructions: "Summarize the day.",
    model: "openai:gpt-4o-mini"
  });
  const release = createAgentReleaseRecord({ agent: reporter.spec, createdBy: "ci" }); // (1)

  const decide = async (promotionPolicy?: HarnessPromotionPolicy) => {
    const harness = await defineHarness({
      name: "release-desk",
      sandboxOptions: { baseDir: join(root, "sandboxes") },
      ...(promotionPolicy !== undefined ? { promotionPolicy } : {}),
      sandbox: "local"
    }).start();
    const promotedAt = new Date().toISOString();
    const context = { release, environment: "staging" as const, promotedAt };
    const decision = harness.os.releaseGate.decide(context); // (2)
    await harness.stop();
    return decision.reason.replace(/^.*decision=/, "");
  };
  return {
    root,
    defaults: await decide(),
    strongRelease: await decide({ releaseTrustTier: "strong" }), // (3)
    strongFloor: await decide({ minTrustTier: "strong" }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
