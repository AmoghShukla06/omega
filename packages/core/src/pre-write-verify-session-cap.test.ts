import { describe, expect, it, vi } from "vitest";
import { createModelPreWriteAuthorizer } from "./pre-write-verify.js";
import type { ModelProvider } from "./types.js";

describe("pre-write verify session-keyed block cap", () => {
  it("keys block caps by sessionId across multiple runs in the same session, falling back to runId when sessionId is absent", async () => {
    const generate = vi.fn(async () => ({ content: "BLOCK: unsafe write" }));
    const provider: ModelProvider = { id: "mock", generate };
    const verifier = createModelPreWriteAuthorizer({ provider, maxBlocksPerRun: 1, maxBlocksPerSignature: 5 });

    const mutatingTool = {
      name: "write_file",
      description: "Write a file",
      inputSchema: { type: "object" },
      annotations: { readOnly: false, destructive: true },
      execute: async () => "ok"
    };
    const r1 = await verifier.authorize({
      toolName: "write_file",
      toolCallId: "c1",
      tool: mutatingTool as never,
      arguments: { path: "a.txt" },
      context: { sessionId: "sess-1", runId: "run-1", agentId: "a", traceId: "t1", turn: 1 } as never
    });
    expect(r1.allowed).toBe(false);

    // Different runId, SAME sessionId -> cap (1) is already reached!
    const r2 = await verifier.authorize({
      toolName: "write_file",
      toolCallId: "c2",
      tool: mutatingTool as never,
      arguments: { path: "b.txt" },
      context: { sessionId: "sess-1", runId: "run-2", agentId: "a", traceId: "t2", turn: 1 } as never
    });
    expect(r2.allowed).toBe(true);
    expect(r2.reason).toContain("cap reached");
    expect(generate).toHaveBeenCalledTimes(1);

    // Different sessionId -> fresh cap
    const r3 = await verifier.authorize({
      toolName: "write_file",
      toolCallId: "c3",
      tool: mutatingTool as never,
      arguments: { path: "c.txt" },
      context: { sessionId: "sess-2", runId: "run-3", agentId: "a", traceId: "t3", turn: 1 } as never
    });
    expect(r3.allowed).toBe(false);
    expect(generate).toHaveBeenCalledTimes(2);
  });
});
