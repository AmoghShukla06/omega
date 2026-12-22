// The output block under "Live run" on integrations/models/vertex-ai: replays the run that
// vertex-ai.live.test.ts recorded against Vertex AI (live/fixtures/vertex-ai.json), with no key and
// no network, and prints what each request carried and what came back.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { createVertexGeminiProvider } from "@omega/core";
import { describeRecording, loadRecording, replayFetch, runSmoke } from "./smoke.ts";

export async function main(): Promise<string[]> {
  const recording = loadRecording(new URL("./fixtures/vertex-ai.json", import.meta.url));
  const replay = replayFetch(recording, (url) => url.replace("/projects/%3Cproject%3E/", "/projects/<project>/"));
  const provider = createVertexGeminiProvider({
    tokenSource: async () => "replayed-token",
    project: "<project>", // the recording hides the project id
    location: "global",
    model: "gemini-3.5-flash",
    fetch: replay.fetch
  });
  const result = await runSmoke(provider, { spendBudget: { maxRunUsd: 0.1, reserveOutputTokens: 8192 } });
  if (replay.used() !== recording.exchanges.length) throw new Error("the replay did not use every recorded exchange");
  return [
    `recorded: ${recording.recordedAt.slice(0, 10)}, ${recording.model}`,
    ...describeRecording(recording, result),
    `cost: $${result.usage?.costUsd?.toFixed(6)}`
  ];
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
