import { defineTool, type ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { chatAgent } from "./agent-runtime.js";
import { chatCapabilityOperatingInstructions } from "./capability-operating-instructions/index.js";

/**
 * the chat agent's instructions say that a value Omega masked in a tool result was not seen, so the model does
 * not describe it as one it read and left out by choice.
 */

const MASKED_VALUE_INSTRUCTION =
  "When a tool result says Omega masked a secret, its value was not shown to you: do not say you saw, read or withheld it by choice; say Omega masked it before you saw it.";

function tool(name: string): ToolDefinition {
  return defineTool({
    name,
    description: `${name} fixture`,
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { readOnly: true },
    execute: () => ({ ok: true })
  } as ToolDefinition);
}

describe("the chat instructions name a masked value as not seen", () => {
  it("the operating instructions carry the line once when a tool can return a result", () => {
    const text = chatCapabilityOperatingInstructions([tool("file_read")]);

    expect(text.split("\n").filter((line) => line === MASKED_VALUE_INSTRUCTION)).toHaveLength(1);
  });

  it("the chat agent's instructions carry it", () => {
    const agent = chatAgent("fixture-model", [tool("file_read"), tool("grep")], undefined, { cwd: "/work", platform: "linux-x64" });

    expect(agent.spec.instructions).toContain(MASKED_VALUE_INSTRUCTION);
  });
});
