import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

describe("per-run HMAC-SHA256 keyed toolFingerprint", () => {
  it("produces identical toolFingerprint for identical args within one run and different fingerprints across two runs", async () => {
    const echoTool = defineTool({
      name: "echo_val",
      description: "Echo a value",
      inputSchema: { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
      execute: async (input: { x: string }) => input.x
    });
    const tools = new ToolRegistry();
    tools.register(echoTool);
    const agent: AgentSpec = { id: "a", name: "a", instructions: "use echo_val", model: "mock", tools: ["echo_val"], sandbox: { mode: "none" } };

    const makeProvider = (): ModelProvider => {
      let turn = 0;
      return {
        id: "mock",
        supports: ["text"],
        async generate(_req: ModelRequest): Promise<ModelResponse> {
          turn += 1;
          if (turn === 1) {
            return {
              content: "",
              toolCalls: [
                { id: "c1", name: "echo_val", arguments: { x: "low-entropy-42" } },
                { id: "c2", name: "echo_val", arguments: { x: "low-entropy-42" } }
              ]
            };
          }
          return { content: "done" };
        }
      };
    };

    const runOnce = async () => {
      const providers = new ProviderRegistry();
      providers.register(makeProvider());
      const runtime = new OmegaRuntime({
        providers,
        tools
      });
      const out = await runtime.run(
        agent,
        { input: "go", sessionId: "sess-1" },
        { journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "task-1", epochId: "ep-1" } }
      );
      return out.toolResults.map((r) => (r.metadata as { toolFingerprint?: string } | undefined)?.toolFingerprint);
    };

    const [fp1a, fp1b] = await runOnce();
    const [fp2a] = await runOnce();
    expect(typeof fp1a).toBe("string");
    expect(fp1a!.length).toBeGreaterThan(0);
    expect(fp1a).toBe(fp1b);
    expect(fp1a).not.toBe(fp2a);
  });
});
