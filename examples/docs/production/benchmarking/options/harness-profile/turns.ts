// HarnessProfile: the turn cap, how many read-only tool calls run at once, and the completion text
// the profile appends to the system prompt. The stand-in model keeps calling tools, so the turn
// cap decides when the task stops.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarnessAgent, leanProfile } from "@omega/agent-harness";
import { tool, type ModelProvider } from "@omega/core";

let running = 0;
export const peak = { calls: 0 };
const slowLookup = tool({
  name: "slow_lookup",
  description: "Look a key up (takes 30 ms).",
  inputSchema: { key: "string" },
  annotations: { readOnly: true },
  execute: async ({ key }: { key: string }) => {
    peak.calls = Math.max(peak.calls, ++running);
    await new Promise((resolve) => setTimeout(resolve, 30));
    running -= 1;
    return { key, value: key.toUpperCase() };
  }
});

export async function main(provider: () => ModelProvider, toolConcurrency: number) {
  const profile = leanProfile({
    webSearch: false,
    maxTurns: 3, // (1)
    toolConcurrency, // (2)
    completionInstructions: "Before you answer, check every value you looked up." // (3)
  });
  const agent = createHarnessAgent({
    provider: provider(),
    profile,
    instructions: "You look keys up.",
    extraTools: [slowLookup],
    sandboxKind: "local"
  });
  const workdir = mkdtempSync(join(tmpdir(), "omega-harness-"));
  const capped = await agent.runTask({ taskId: "lookup", goal: "Look up a, b and c.", workdir });
  const tighter = await agent.runTask({
    taskId: "lookup-once",
    goal: "Look up a, b and c.",
    workdir,
    maxTurns: 1 // (4)
  });
  return { capped, tighter, workdir };
}
