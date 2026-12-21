// A multi-turn task: a caller that runs one task per user turn passes the turns so far as `history`, and the run
// sees them. Only the model is scripted; the harness, core runtime and run input are real.
import { describe, expect, it } from "vitest";
import type { Message, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

function recordingProvider(reply: string, requests: ModelRequest[]): ModelProvider {
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      return { content: reply };
    }
  };
}

function texts(request: ModelRequest): string[] {
  return request.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
}

describe("runTask history", () => {
  it("passes the earlier turns of a multi-turn task to the run, so turn 2 can use what turn 1 said", async () => {
    const requests: ModelRequest[] = [];
    const agent = createHarnessAgent({ profile: leanProfile(), provider: recordingProvider("Your order number is ORDER-4471.", requests), sandboxKind: "local" });
    const history: Message[] = [
      { role: "user", content: "My order number is ORDER-4471. Please hold on to it." },
      { role: "assistant", content: "Noted: ORDER-4471." }
    ];
    const result = await agent.runTask({ taskId: "turn-2", sessionId: "conversation-1", goal: "What is my order number?", history });
    expect(result.status).toBe("completed");
    const sent = texts(requests[0]!);
    expect(sent.some((text) => text.includes("My order number is ORDER-4471."))).toBe(true);
    expect(sent.some((text) => text.includes("Noted: ORDER-4471."))).toBe(true);
    // The new turn comes after the earlier ones.
    const earlier = sent.findIndex((text) => text.includes("My order number is ORDER-4471."));
    const current = sent.findIndex((text) => text.includes("What is my order number?"));
    expect(earlier).toBeGreaterThanOrEqual(0);
    expect(current).toBeGreaterThan(earlier);
  });

  it("starts from the goal alone when the task carries no history", async () => {
    const requests: ModelRequest[] = [];
    const agent = createHarnessAgent({ profile: leanProfile(), provider: recordingProvider("Hello.", requests), sandboxKind: "local" });
    const result = await agent.runTask({ taskId: "turn-1", sessionId: "conversation-2", goal: "Say hello." });
    expect(result.status).toBe("completed");
    expect(requests[0]!.messages.filter((message) => message.role === "user")).toHaveLength(1);
  });
});
