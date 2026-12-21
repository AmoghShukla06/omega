// AgentTaskInput: what one call of the benchmark agent's runTask takes. The model in the test is a
// stand-in that writes out.txt with file_write, then answers.
import { join } from "node:path";
import { createHarnessAgent, leanProfile, type AgentTaskInput } from "@omega/agent-harness";
import type { ModelProvider } from "@omega/core";

export async function main(provider: ModelProvider, root: string) {
  const agent = createHarnessAgent({ provider, profile: leanProfile({ webSearch: false }), sandboxKind: "local" });

  const task: AgentTaskInput = {
    taskId: "greet-1", // (1)
    goal: "Write hi to out.txt.", // (2)
    workdir: join(root, "greet-1"), // (3)
    seedFiles: [{ path: "README.md", contents: "Greet in lower case." }], // (4)
    allowedTools: ["file_read", "file_write"], // (5)
    maxTurns: 4, // (6)
    sessionId: "ticket-4521", // (7)
    metadata: { traceFile: join(root, "greet-1.jsonl"), suite: "smoke" } // (8)
  };
  const done = await agent.runTask(task);

  const capped = await agent.runTask({
    taskId: "reader",
    goal: "Read README.md and keep reading.",
    workdir: join(root, "reader"),
    seedFiles: [{ path: "README.md", contents: "Chapter 1." }],
    maxTurns: 2
  });
  const unknownTool = await agent.runTask({
    taskId: "teleport",
    goal: "Write hi to out.txt.",
    allowedTools: ["teleport"] // (9)
  });
  const stop = new AbortController();
  stop.abort(new Error("operator stop"));
  const stopped = await agent.runTask({
    taskId: "stopped",
    goal: "Say ok.",
    signal: stop.signal // (10)
  });
  return { done, capped, unknownTool, stopped };
}
