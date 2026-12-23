// Model parameters on integrations/models/xai: the request fields the prefix does not set, on a
// provider built for xAI's endpoint with chatCompletionsModel, under a spend budget.
import { agent, chatCompletionsModel, runAgent } from "@omega/core";

export async function main(timeoutMs = 60_000) {
  const grok = chatCompletionsModel({
    id: "grok", // (1)
    baseUrl: "https://api.x.ai/v1", // (2)
    model: "grok-4.3",
    apiKey: process.env.XAI_API_KEY ?? "", // (3)
    timeoutMs // (4)
  });
  const helper = agent({
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: grok.id
  });
  return runAgent(
    { ...helper, spec: { ...helper.spec, temperature: 0.2 } }, // (5)
    "What is the capital of Portugal?",
    {
      providers: [grok],
      spendBudget: {
        maxRunUsd: 0.05,
        reserveOutputTokens: 512, // (6)
        priceTable: { [grok.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } // (7)
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
