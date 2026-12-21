import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ToolApprovalDecision, ToolResult } from "./types.js";

/**
 * A tool call that did not run says WHO stopped it. Release persona simulation (cautious-delete): a
 * sandbox POLICY refusal — no prompt was shown — reached the model as `{ approval: "rejected" }` and the
 * answer blamed "the approval gate". The decision's metadata now labels the result.
 */
const agent: AgentSpec = {
  id: "rejection-attribution", name: "Rejection attribution", model: "scripted", instructions: "Do it.",
  tools: ["shell"], sandbox: { mode: "none" }
};

async function rejectedResult(decision: ToolApprovalDecision): Promise<ToolResult> {
  const results: ToolResult[] = [];
  let turn = 0;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      async generate() {
        turn += 1;
        return turn === 1
          ? { content: "", toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "rm a.js" } }] }
          : { content: "done" };
      }
    }),
    tools: new ToolRegistry().register({
      name: "shell", description: "Run a command", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false, approval: { mode: "always" } },
      async execute() { return { ran: true }; }
    }),
    maxTurns: 3,
    approveTool: () => decision
  });
  await runtime.run(agent, { input: "delete a.js" }, { onToolResult: (result) => { results.push(result); } });
  expect(results).toHaveLength(1);
  return results[0]!;
}

describe("rejected tool results say who stopped the call", () => {
  it.each([
    [{ posture: "sandbox-policy" }, { refusedBy: "sandbox_policy", promptShown: false }],
    [{ posture: "plan" }, { refusedBy: "plan_mode", promptShown: false }],
    [{ declineCause: "denied" }, { refusedBy: "operator", promptShown: true }],
    [{ declineCause: "interrupted" }, { refusedBy: "no_answer", promptShown: true }],
    [{ declineCause: "timed_out" }, { refusedBy: "no_answer", promptShown: true }]
  ] as const)("metadata %j → %j", async (metadata, expected) => {
    const result = await rejectedResult({ approved: false, reason: "not run", metadata: { ...metadata } });
    expect(result.content).toEqual({ approval: "rejected", ...expected, reason: "not run" });
    expect(result.effect).toBe("confirmed_no_effect");
  });

  it("a decision that says nothing keeps the old shape exactly", async () => {
    const result = await rejectedResult({ approved: false, reason: "not run" });
    expect(result.content).toEqual({ approval: "rejected", reason: "not run" });
    expect(result.effect).toBe("confirmed_no_effect");
  });

  it("marks invalid arguments as confirmed no effect", async () => {
    const results: ToolResult[] = [];
    let turn = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "scripted",
        supports: ["text"],
        async generate() {
          turn += 1;
          return turn === 1
            ? { content: "", toolCalls: [{ id: "call-invalid", name: "shell", arguments: {}, argumentsError: "not a JSON object" }] }
            : { content: "done" };
        }
      }),
      tools: new ToolRegistry().register({
        name: "shell", description: "Run a command",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
        async execute() { return { ran: true }; }
      }),
      maxTurns: 3
    });
    await runtime.run(agent, { input: "delete a.js" }, { onToolResult: (result) => { results.push(result); } });
    expect(results[0]?.effect).toBe("confirmed_no_effect");
  });
});
