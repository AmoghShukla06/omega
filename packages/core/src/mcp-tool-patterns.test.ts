import { describe, expect, it } from "vitest";
import { editedArgumentsProblem } from "./approval-arguments.js";
import { importMcpTools, type McpCallToolResult, type McpClient } from "./mcp.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "./types.js";

const REFUSAL = "code must be two letters and a digit";
const schema = (): JsonObject => ({
  type: "object",
  properties: {
    code: { type: "string", pattern: "^[a-z]{2}[0-9]$", maxLength: 40 },
    count: { type: "integer", minimum: 1 },
    kind: { not: { type: "string", pattern: "^x" } },
    either: {
      oneOf: [
        { type: "string", pattern: "^a" },
        { type: "string", pattern: "^b" },
      ],
    },
    slow: { type: "string", pattern: "^(a+)+$" },
  },
  required: ["code"],
  patternProperties: { "^x-": { type: "string" } },
  additionalProperties: false,
});
const context = {} as ToolExecutionContext;

/** A server that checks `code` itself, as the server that wrote the pattern does. */
async function serverTool(
  inputSchema = schema(),
): Promise<{ tool: ToolDefinition; asked: JsonObject[] }> {
  const asked: JsonObject[] = [];
  const client: McpClient = {
    listTools: async () => [{ name: "lookup", description: "Look up a code.", inputSchema }],
    callTool: async (_name, input): Promise<McpCallToolResult> => {
      asked.push(input);
      return /^[a-z]{2}[0-9]$/.test(String(input.code))
        ? { content: [{ type: "text", text: "found" }] }
        : { isError: true, content: [{ type: "text", text: REFUSAL }] };
    },
  };
  return { tool: (await importMcpTools(client, { source: "codes" }))[0]!, asked };
}
const call = (tool: ToolDefinition, input: JsonObject) =>
  new ToolRegistry({ validateInput: true }).register(tool).execute(tool.name, input, context);

describe("the patterns in an MCP server's tool schema", () => {
  it("are left to the server, whose refusal the model reads as a failed call", async () => {
    const { tool, asked } = await serverTool();
    const refused = await call(tool, { code: "nope" });
    expect(refused).toMatchObject({ ok: false });
    expect(refused.error).toContain(REFUSAL);
    expect(asked).toEqual([{ code: "nope" }]);
    expect(await call(tool, { code: "ab1" })).toMatchObject({ ok: true });
    expect(tool.inputSchema).toMatchObject({
      properties: { code: { pattern: "^[a-z]{2}[0-9]$" } },
    });
  });

  it("never make Omega refuse a call by themselves", async () => {
    const { tool, asked } = await serverTool();
    for (const extra of [
      { kind: "x" },
      { either: "c" },
      { either: "a" },
      { "x-note": 1 },
      { other: 1 },
    ])
      await call(tool, { code: "ab1", ...extra });
    expect(asked).toHaveLength(5);
  });

  it("leave every other check of the schema in place", async () => {
    const { tool, asked } = await serverTool();
    for (const [input, error] of [
      [{}, "code is required"],
      [{ code: 1 }, "code must be a string"],
      [{ code: "a".repeat(41) }, "at most 40"],
      [{ code: "ab1", count: 0 }, ">= 1"],
    ] as const) {
      const refused = await call(tool, input);
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain(error);
    }
    expect(asked).toEqual([]);
  });

  it("are left to the server for a copy of the tool and for arguments an approver edits", async () => {
    // The edited arguments first: no call has read this tool's schema yet.
    expect(editedArgumentsProblem((await serverTool()).tool, { code: "nope" })).toBeUndefined();
    const { tool, asked } = await serverTool();
    await call({ ...tool, description: "Shorter." }, { code: "nope" });
    await call({ ...tool, inputSchema: schema() }, { code: "nope" });
    expect(asked).toHaveLength(2);
    expect(editedArgumentsProblem(tool, { code: "nope" })).toBeUndefined();
    expect(editedArgumentsProblem(tool, { code: 1 })).toContain("code must be a string");
  });

  it("do not hold up the call", async () => {
    const { tool, asked } = await serverTool();
    const slow = `${"a".repeat(32)}b`;
    const registry = new ToolRegistry({ validateInput: true }).register(tool);
    costsLessThanReading(slow, 3_000_000, () =>
      expect(registry.validateExecution(tool.name, { code: "ab1", slow })).toBeUndefined(),
    );
    expect(asked).toEqual([]);
  });

  it("are still checked in the schema of a tool of one's own", async () => {
    const own = defineTool({
      name: "own",
      description: "Look up a code.",
      inputSchema: schema(),
      execute: async () => "found",
    });
    const refused = await call(own, { code: "nope" });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("must match the pattern");
    expect((await call(own, { code: "ab1", other: 1 })).error).toContain(
      "is not an allowed property",
    );
    expect(editedArgumentsProblem(own, { code: "nope" })).toContain("must match the pattern");
  });
});

/** Runs `work` and expects it to take less time than reading `text` one character at a time, `passes` times over. */
function costsLessThanReading(text: string, passes: number, work: () => unknown): void {
  let seen = 0;
  const readFrom = performance.now();
  for (let pass = 0; pass < passes; pass += 1)
    for (let at = 0; at < text.length; at += 1) seen += text.charCodeAt(at);
  const reading = performance.now() - readFrom;
  expect(seen).toBeGreaterThan(0);
  const workFrom = performance.now();
  work();
  expect(performance.now() - workFrom).toBeLessThan(reading);
}
