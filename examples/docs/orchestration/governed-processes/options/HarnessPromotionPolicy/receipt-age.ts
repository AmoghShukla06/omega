// HarnessPromotionPolicy.maxReceiptAgeMs: a passing receipt older than this when the decision is
// made cannot promote. Receipts and decisions both take their time from the harness clock (`now`),
// so a clock that runs behind the wall clock is fine; only time that passes between the receipt and
// the decision ages it.
import { join } from "node:path";
import { defineHarness, type HarnessPromotionPolicy } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  const tenMinutesAgo = () => Date.now() - 10 * 60_000;
  let tick = 0;
  const twoMinutesPerCall = () => Date.parse("2026-09-25T02:00:00.000Z") + 120_000 * tick++;

  const check = async (promotionPolicy: HarnessPromotionPolicy, now?: () => number) => {
    const harness = await defineHarness({
      name: "desk",
      sandboxOptions: { baseDir: join(root, "sandboxes") },
      promotionPolicy,
      ...(now !== undefined ? { now } : {}),
      sandbox: "local"
    }).start();
    const { decision } = await harness.runGovernedCommand({
      command: process.execPath,
      args: ["-e", "0"]
    });
    await harness.stop();
    return decision.reason.replace(/^.*decision=/, "");
  };
  return {
    root,
    fresh: await check({ maxReceiptAgeMs: 60_000 }), // (1)
    lagging: await check({ maxReceiptAgeMs: 60_000 }, tenMinutesAgo), // (2)
    slow: await check({ maxReceiptAgeMs: 60_000 }, twoMinutesPerCall), // (3)
    slowNoLimit: await check({}, twoMinutesPerCall)
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
