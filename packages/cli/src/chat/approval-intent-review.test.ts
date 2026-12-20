import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { createApprovalIntentReviewer } from "./approval-intent-review.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const approvalRequest = asBuiltInCall({
  id: "approval-1",
  toolName: "terminal_exec",
  callId: "call-1",
  arguments: { command: "cat", args: ["README.md"] },
  reason: "test approval",
});

describe("approval intent reviewer", () => {
  it("sends the action, user request, and recent context to the bounded model call", async () => {
    let seen: ModelRequest | undefined;
    const provider: ModelProvider = {
      id: "reviewer-test",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        seen = request;
        return { content: '{"decision":"approve","reason":"It directly supports the request."}' };
      },
    };

    const reviewer = createApprovalIntentReviewer(provider);
    const result = await reviewer({
      request: approvalRequest,
      context: {
        userRequest: "Summarize the README",
        recentContext: ["The user asked for docs only."],
      },
    });

    expect(result).toEqual({
      decision: "approve",
      reason: "It directly supports the request.",
      reviewerId: "approval-intent-reviewer",
    });
    expect(seen?.maxOutputTokens).toBe(96);
    expect(seen?.temperature).toBe(0);
    expect(seen?.messages[0]?.content).toContain("Summarize the README");
    expect(seen?.messages[0]?.content).toContain("The user asked for docs only.");
    expect(seen?.messages[0]?.content).toContain("README.md");
  });

  it("fails closed to ask when the model response is not a supported decision", async () => {
    const provider: ModelProvider = {
      id: "reviewer-invalid-test",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: "not json" };
      },
    };

    const result = await createApprovalIntentReviewer(provider)({
      request: approvalRequest,
      context: { userRequest: "Run the tests" },
    });

    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("invalid decision");
  });
});
