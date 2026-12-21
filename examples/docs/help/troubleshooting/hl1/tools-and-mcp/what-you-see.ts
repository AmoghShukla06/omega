// The command behind the SDK "What you see" blocks on the tools-and-mcp page. From the repo root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectAndRegisterMcpServer, defineHarness, McpStdioClient, runAgent, ToolRegistry, type ToolDefinition } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { orderDesk } from "./order-desk.ts";

/** order-desk.ts's run with no approveTool handler: a call that needs approval is refused. */
export async function runWithoutHandler(input = "Check order 42, then refund order A-1.") {
  const result = await runAgent(orderDesk, input);
  for (const call of result.toolResults) {
    console.log(`${call.name} ok=${call.ok}${call.ok ? "" : ` error=${call.error}`}`);
  }
  return result;
}

/** The model asks for three calls in one turn, each of which fails, then answers. */
export const threeFailedCalls: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [
        { id: "call_1", name: "get_order", arguments: { orderId: 42 } },
        { id: "call_2", name: "lookup_order", arguments: { orderId: "A-1" } },
        { id: "call_3", name: "refund_order", arguments: { orderId: "A-1" } }
      ]
    }),
    replyExchange(MODELS.openai, { id: "02", text: "I could not check or refund those orders." })
  ]
};

export const CASES = ["no-input-schema", "duplicate", "failed-calls", "mcp-not-allowed", "mcp-exited", "mcp-timeout", "draft-tool"] as const;

async function messageOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    const e = error as Error & { code?: unknown };
    return `${e.name}${typeof e.code === "string" ? ` (${e.code})` : ""}: ${e.message}`;
  }
  throw new Error("The case did not fail.");
}

export async function main(name = "failed-calls"): Promise<string> {
  // `failed-calls:<tool>` prints only that tool's line of the failed-calls run.
  const [base, only] = name.split(":");
  if (base === "failed-calls" && only !== undefined) {
    return (await main("failed-calls")).split("\n").filter((line) => line.startsWith(`${only} `)).join("\n");
  }
  switch (name) {
    case "no-input-schema": {
      // An OpenAI-style function definition: `parameters`, not `inputSchema`.
      const openAiStyle = {
        name: "get_order",
        description: "The status of an order.",
        parameters: { type: "object", properties: { orderId: { type: "string" } } },
        execute: () => ({ status: "shipped" })
      } as unknown as ToolDefinition;
      return messageOf(() =>
        runAgent({ name: "Order desk", instructions: "Answer.", model: "openai:gpt-4o-mini", tools: [openAiStyle] }, "Order 42?")
      );
    }
    case "duplicate": {
      const registry = new ToolRegistry();
      const echo = { name: "get_order", description: "d", inputSchema: { type: "object" }, execute: () => null } as ToolDefinition;
      return messageOf(async () => registry.register(echo).register(echo));
    }
    case "failed-calls": {
      const lines: string[] = [];
      const log = console.log;
      console.log = (line: string) => lines.push(line);
      try {
        await withReplay(threeFailedCalls, () => runWithoutHandler());
      } finally {
        console.log = log;
      }
      return lines.join("\n");
    }
    case "mcp-not-allowed":
      return messageOf(() => connectAndRegisterMcpServer("scratchpad", new ToolRegistry()));
    case "mcp-exited": {
      const client = new McpStdioClient({ command: process.execPath, args: ["notes-server.mjs"], cwd: tmpdir() });
      return messageOf(() => client.listTools());
    }
    case "mcp-timeout": {
      const client = new McpStdioClient({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], requestTimeoutMs: 300 });
      try {
        return await messageOf(() => client.listTools());
      } finally {
        await client.close?.();
      }
    }
    case "draft-tool": {
      const rootDir = mkdtempSync(path.join(tmpdir(), "omega-draft-tool-"));
      const harness = await defineHarness({ name: "tools", rootDir, sandbox: "local" }).start();
      try {
        const doubler = harness.defineTool({
          name: "doubler",
          description: "Double a number.",
          handler: ({ n }: { n: number }) => ({ n: n * 2 })
        });
        return [await messageOf(() => doubler.admit()), await messageOf(async () => doubler.toGrant())].join("\n");
      } finally {
        await harness.stop?.();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    default:
      throw new RangeError(`Unknown case ${name}. Cases: ${CASES.join(", ")}.`);
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
