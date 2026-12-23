// RuntimeContextManagerOptions, window group: windowMax, or the window of `model`, which every budget of the
// manager is a share of. `modelContextWindow` is the lookup the manager uses.
import { RuntimeContextManager, modelContextWindow } from "@omega/core";

const THRESHOLDS = {
  compactAtTokenFraction: 0.7,
  stuckRepeatCount: 3,
  stallTurns: 6,
  maxFreshStarts: 2,
  consolidateAtEpisodicPressure: 1_000_000
};

export async function main() {
  const fromModel = new RuntimeContextManager({
    thresholds: THRESHOLDS,
    model: "vertex:gemini-3.5-flash" // (1)
  });
  const capped = new RuntimeContextManager({
    thresholds: THRESHOLDS,
    model: "vertex:gemini-3.5-flash",
    windowMax: 100_000 // (2)
  });
  const unknown = new RuntimeContextManager({
    thresholds: THRESHOLDS,
    model: "groq:openai/gpt-oss-120b" // (3)
  });
  const families = [
    "anthropic:claude-sonnet-4-6",
    "openai:gpt-4o-mini",
    "xai:grok-4.3",
    "deepseek:deepseek-flash"
  ].map((spec) => modelContextWindow(spec)); // (4)
  return { fromModel: fromModel.window, capped: capped.window, unknown: unknown.window, families };
}

if (process.argv[1] === import.meta.filename) {
  const { fromModel, capped, unknown, families } = await main();
  for (const window of [fromModel, capped, unknown, ...families]) {
    console.log(`${window.model}: ${window.tokens} tokens (${window.source})`);
  }
}
