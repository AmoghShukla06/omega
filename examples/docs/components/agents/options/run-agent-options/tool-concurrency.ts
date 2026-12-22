// RunAgentOptions: `toolConcurrency`, and the AgentSpec field of the same name. How many of one
// turn's read-only tool calls run at once. The default is 4; 1 runs calls one after another.
import { agent, runAgent, tool } from "@omega/core";

export async function main(toolConcurrency?: number, perAgent?: number) {
  let running = 0;
  let peak = 0;
  const checkStock = tool({
    name: "check_stock",
    description: "Stock level for one warehouse.",
    inputSchema: { warehouse: "string" },
    annotations: { readOnly: true }, // (1)
    execute: async ({ warehouse }: { warehouse: string }) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return { warehouse, units: 12 };
    }
  });

  const stock = agent({
    name: "Stock",
    instructions: "Check every warehouse.",
    model: "openai:gpt-4o-mini",
    tools: [checkStock]
  });
  const options = toolConcurrency !== undefined ? { toolConcurrency } : {}; // (2)
  const spec = perAgent !== undefined
    ? { ...stock.spec, toolConcurrency: perAgent } // (3)
    : stock.spec;
  const result = await runAgent({ spec, tools: stock.tools }, "How many units are left?", options);
  return { result, peak };
}

if (process.argv[1] === import.meta.filename) await main(3);
