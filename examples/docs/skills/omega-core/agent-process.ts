// The omega-core skill's governed-process example: start a harness, define an agent process on its
// handle, and run it under a token budget. The process table records its status and spend.
import { defineHarness, runAgent } from "@future-agi/omega-sdk";

export async function main() {
  const harness = await defineHarness({ name: "report-desk", sandbox: "local" }).start();
  try {
    const writer = harness.defineAgentProcess({
      name: "report-writer",
      duty: "write tonight's one-line status report",
      budget: { maxTokens: 4_000 },
      main: async (ctx) => {
        const reporter = {
          name: "Reporter",
          instructions: "Write a one-line status report.",
          model: "openai:gpt-4o-mini"
        };
        const answer = await runAgent(reporter, "Tickets opened: 42. Tickets closed: 39.");
        ctx.recordSpend({ tokens: answer.usage?.totalTokens ?? 0 }); // throws past maxTokens
        return answer.content;
      }
    });
    const run = await writer.start();
    console.log(run.record.status, run.value);
    return run;
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main();
