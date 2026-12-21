// AgentProcessDefinition.main: what start() resolves to. A return ends the process `stopped` with
// the value; a throw ends it `failed` with the error; a main that catches budget_exceeded and
// returns ends `killed` with a value and no error, so read record.status.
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
  const outcome = async (body: Parameters<typeof harness.defineAgentProcess>[0]["main"]) => {
    const { record, value, error } = await harness
      .defineAgentProcess({ name: "job", budget: { maxTokens: 10 }, main: body })
      .start();
    return { status: record.status, value, error: error?.message };
  };
  const results = {
    returned: await outcome(async () => "done"), // (1)
    threw: await outcome(async () => {
      throw new Error("upstream API returned 503"); // (2)
    }),
    swallowed: await outcome(async (ctx) => {
      try {
        ctx.recordSpend({ tokens: 50 });
      } catch {
        return "partial"; // (3)
      }
      return "complete";
    })
  };
  await harness.stop();
  return { root, ...results };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
