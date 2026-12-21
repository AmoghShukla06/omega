// HarnessConfig.budgetDefaults and AgentProcessDefinition.budget. A process budget overrides the
// harness defaults field by field. killOnExceeded: false records a breach and lets the process run
// on. maxWallMs is also enforced by a timer: a main that never reports spend is killed at the deadline.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    budgetDefaults: { maxTokens: 1_000, maxWallMs: 50 },
    sandbox: "local" // (1)
  }).start();

  const tokens = await harness
    .defineAgentProcess({
      name: "summarizer",
      budget: { maxCostUsd: 1 }, // (2) keeps the default maxTokens and maxWallMs
      main: async (ctx) => ctx.recordSpend({ tokens: 1_200 })
    })
    .start();

  const flagged = await harness
    .defineAgentProcess({
      name: "flagged",
      budget: { maxTokens: 100, killOnExceeded: false }, // (3)
      main: async (ctx) => {
        ctx.recordSpend({ tokens: 150 });
        return "kept running";
      }
    })
    .start();

  const slowSilent = await harness
    .defineAgentProcess({
      name: "slow-silent",
      main: async (ctx) => {
        await pause(200); // (4)
        return ctx.signal.aborted ? "saw the abort" : "finished"; // (5)
      }
    })
    .start();
  await harness.stop();

  const pressure = flagged.record.events.filter((event) => event.type === "pressure").length;
  return {
    root,
    tokens: { status: tokens.record.status, budget: tokens.record.budget },
    flagged: { status: flagged.record.status, value: flagged.value, pressure },
    slowSilent: { status: slowSilent.record.status, error: slowSilent.error?.message.replace(/ \S+ killed/, " killed") }
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
