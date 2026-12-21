// Keep a conversation across harness turns
// (docs/public-docs/how-to/agents/keep-a-conversation-across-harness-turns.md).
import { createHarnessAgent, leanProfile, type AgentTaskResult, type HarnessAgentHandle } from "@omega/agent-harness";
import { createProviderFromModel, type Message, type ModelProvider } from "@omega/core";

export function createChatAgent(model: ModelProvider): HarnessAgentHandle {
  return createHarnessAgent({ provider: model, profile: leanProfile({ webSearch: false }), sandboxKind: "local" });
}

export async function takeTurn(agent: HarnessAgentHandle, transcript: Message[], taskId: string, goal: string): Promise<AgentTaskResult> {
  const result = await agent.runTask({
    taskId,
    sessionId: "chat-1",
    goal,
    history: [...transcript] // (1)
  });
  transcript.push({ role: "user", content: goal }, { role: "assistant", content: result.output }); // (2)
  return result;
}

export async function main(model: ModelProvider = createProviderFromModel("openai:gpt-4o-mini")) {
  const agent = createChatAgent(model);
  const transcript: Message[] = []; // (1)
  const first = await takeTurn(agent, transcript, "turn-1", "My name is Ada.");
  const second = await takeTurn(agent, transcript, "turn-2", "What is my name?"); // (2)
  return { first, second, transcript };
}
