import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry, StructuredResponsesProvider, withModelProviderOperationDeadline, type StructuredResponsesOptions } from "./models.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec } from "./types.js";

// The runtime hands each generate request its remote MCP approver as a field that clones and compares like the rest
// of the request, and a provider wrapper that copies the request keeps the approver.

const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "rolled", annotations: [] }] };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };
const CALL = { type: "mcp_call", id: "mcp_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}", output: "4" };
const completed = (output: readonly Record<string, unknown>[]) =>
  Response.json({ id: `resp_${output.length}`, model: "test", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });

describe("the generate request a provider gets from the runtime", () => {
  it("passes structuredClone and equals the same request without mcpApprover, which stays readable", async () => {
    const inner = new StructuredResponsesProvider({
      id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", retry: false, fetch: async () => completed([MESSAGE])
    } as StructuredResponsesOptions);
    const generate = vi.spyOn(inner, "generate");
    const agent: AgentSpec = { id: "shape", name: "Shape", model: "test", instructions: "Answer.", tools: [], sandbox: { mode: "none" } };
    await new OmegaRuntime({ providers: new ProviderRegistry().register(inner), tools: new ToolRegistry(), streaming: "off", maxTurns: 1 }).run(agent, { input: "hi" });
    const request = generate.mock.calls[0]![0];
    expect(typeof request.mcpApprover).toBe("function");
    expect(() => structuredClone({ ...request, signal: undefined })).not.toThrow();
    const { mcpApprover: _approver, ...plain } = request;
    expect(request).toEqual(plain);
    expect(Object.keys(request)).not.toContain("mcpApprover");
  });
});

describe("a remote MCP approval through a provider operation deadline", () => {
  it("reaches the run's approveTool and is sent as approved", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) return completed([ASK]);
      const answer = (body.input as Record<string, unknown>[]).find((item) => item.type === "mcp_approval_response");
      return completed(answer?.approve === true ? [CALL, MESSAGE] : [MESSAGE]);
    });
    const inner = new StructuredResponsesProvider({
      id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, retry: false,
      mcpServers: [{ label: "dice", url: "https://mcp.example.test/sse", requireApproval: "always" }]
    } as StructuredResponsesOptions);
    const approveTool = vi.fn(() => ({ approved: true }));
    const agent: AgentSpec = { id: "mcp-deadline", name: "MCP deadline", model: "test", instructions: "Answer.", tools: [], sandbox: { mode: "none" } };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(withModelProviderOperationDeadline(inner, 30_000)), tools: new ToolRegistry(), streaming: "off", maxTurns: 3, approveTool
    });
    const result = await runtime.run(agent, { input: "Roll a die." });
    expect(approveTool).toHaveBeenCalledTimes(1);
    // the request names the call as a remote MCP server's, so a reviewer UI offers only approve or reject.
    expect((approveTool.mock.calls[0] as unknown[])[0]).toMatchObject({ toolName: expect.any(String), remoteMcp: true });
    const answers = ((bodies[1]?.input ?? []) as Record<string, unknown>[]).filter((item) => item.type === "mcp_approval_response");
    expect(answers).toEqual([{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true }]);
    expect(result.content).toBe("rolled");
  });
});
