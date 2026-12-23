// Model parameters on integrations/models/deepseek: the request fields the prefix does not set, on
// a provider built for DeepSeek's endpoint with chatCompletionsModel, under a spend budget.
import { agent, chatCompletionsModel, runAgent } from "@omega/core";

export async function main(timeoutMs = 60_000) {
  const deepseek = chatCompletionsModel({
    id: "deepseek", // (1)
    baseUrl: "https://api.deepseek.com/v1", // (2)
    model: "deepseek-flash",
    apiKey: process.env.DEEPSEEK_API_KEY ?? "", // (3)
    timeoutMs // (4)
  });
  const helper = agent({
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: deepseek.id
  });
  return runAgent(
    { ...helper, spec: { ...helper.spec, temperature: 0.2 } }, // (5)
    "What is the capital of Portugal?",
    {
      providers: [deepseek],
      spendBudget: {
        maxRunUsd: 0.05,
        reserveOutputTokens: 512, // (6)
        priceTable: { [deepseek.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } // (7)
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
