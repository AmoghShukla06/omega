// The minimal example on integrations/models/deepseek:
// the weather agent on DeepSeek.
import { runAgent, tool } from "@omega/core";

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main() {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "deepseek:deepseek-flash", // (1)
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
