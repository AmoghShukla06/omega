// CreateHarnessAgentOptions: the system prompt and the tools the benchmark agent is offered. Every
// task gets the built-in toolkit plus `extraTools`; `extraToolsFor` adds tools for one task.
import { createHarnessAgent, leanProfile, type AgentTaskInput } from "@omega/agent-harness";
import { tool, type ModelProvider } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's status by its id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});
const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, refunded: true })
});

export async function main(provider: ModelProvider) {
  const agent = createHarnessAgent({
    provider,
    profile: leanProfile({ webSearch: false }), // (1)
    instructions: "You resolve order tickets. Answer in one sentence.", // (2)
    extraTools: [lookupOrder], // (3)
    extraToolsFor: (task: AgentTaskInput) =>
      task.taskId.startsWith("refund-") ? [issueRefund] : [],
    sandboxKind: "local" // (4)
  });
  const status = await agent.runTask({ taskId: "status-1", goal: "Where is order A-100?" });
  const refund = await agent.runTask({ taskId: "refund-1", goal: "Refund order A-100." });
  const narrowed = await agent.runTask({
    taskId: "refund-2",
    goal: "Refund order A-100.",
    allowedTools: ["lookup_order", "issue_refund"] // (5)
  });
  const unknownTool = await agent.runTask({
    taskId: "status-2",
    goal: "Where is order A-100?",
    allowedTools: ["lookup_order", "issue_refund"] // (6)
  });
  return { status, refund, narrowed, unknownTool };
}
