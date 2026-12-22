import { describe, expect, it } from "vitest";
import {
  InMemoryForgedToolStore,
  RuntimeToolForge,
  ToolRegistry,
  createForgeTool,
  makeForgedToolRecord,
  runAgent,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";
import { functionModel } from "./testing.js";

const CODE = "function add_numbers(input) { return input.a + input.b; }";
const CTX = {} as ToolExecutionContext;
const ALREADY_AVAILABLE =
  'forge_tool: ran for "Add Numbers" but did not adopt a tool: already available: add_numbers; call it.';
const NAME_TAKEN =
  'forge_tool: ran for "Add Numbers" but did not adopt a tool: name taken by another tool, "add_numbers"; forge it under another capability name.';

function fixture(restored = true) {
  let writerCalls = 0;
  const store = new InMemoryForgedToolStore(restored ? [makeForgedToolRecord({
    name: "add_numbers",
    description: "Adds two numbers.",
    inputSchemaProperties: { a: { type: "number" }, b: { type: "number" } },
    code: CODE
  })] : []);
  const engine = new RuntimeToolForge({
    store,
    maxIterations: 1,
    codegen: {
      generate: () => {
        writerCalls += 1;
        return {
          code: CODE,
          description: "Adds two numbers.",
          tests: [
            { name: "positive", input: { a: 1, b: 2 }, assertion: "equals" as const, expected: 3 },
            { name: "zero", input: { a: 5, b: 0 }, assertion: "equals" as const, expected: 5 }
          ],
          inputSchema: { a: { type: "number" }, b: { type: "number" } }
        };
      }
    }
  });
  return { engine, writerCalls: () => writerCalls };
}

describe("C01506: standalone forge_tool name guarding", () => {
  it("refuses a restored name before spending budget or calling the writer", async () => {
    const { engine, writerCalls } = fixture();
    const held = engine.getRegisteredTool("add_numbers");
    expect(held).toBeDefined();
    const originalForge = engine.forge;
    const tool = createForgeTool({ forge: engine });

    const result = await tool.execute({ capability: "  Add Numbers  ", reason: "Need an adder." }, CTX);

    expect(writerCalls()).toBe(0);
    expect(engine.forgesUsed).toBe(0);
    expect(result).toEqual({ ok: true, adopted: false, forgesUsed: 0, message: ALREADY_AVAILABLE, name: "add_numbers", refused: "already-available" });
    expect(engine.getRegisteredTool("add_numbers")).toBe(held);
    expect(engine.forge).toBe(originalForge);
  });

  it("observes a tool adopted after factory creation without spending a second forge", async () => {
    const { engine, writerCalls } = fixture(false);
    const tool = createForgeTool({ forge: engine });
    const first = await tool.execute({ capability: "add_numbers" }, CTX);
    expect(first).toMatchObject({ ok: true, adopted: true, forgesUsed: 1 });
    expect(writerCalls()).toBe(1);
    const held = engine.getRegisteredTool("add_numbers");
    expect(held).toBeDefined();

    const second = await tool.execute({ capability: "Add Numbers" }, CTX);

    expect(writerCalls()).toBe(1);
    expect(engine.forgesUsed).toBe(1);
    expect(second).toEqual({ ok: true, adopted: false, forgesUsed: 1, message: ALREADY_AVAILABLE, name: "add_numbers", refused: "already-available" });
    expect(engine.getRegisteredTool("add_numbers")).toBe(held);
  });
});

describe("C01506: runtime registry-aware messages remain unchanged", () => {
  it.each([
    ["same forged tool", true, false, ALREADY_AVAILABLE, "already-available"],
    ["different tools in both registries", true, true, NAME_TAKEN, "name-taken"],
    ["app tool only", false, true, NAME_TAKEN, "name-taken"]
  ] as const)("%s", async (_case, restored, appHeld, message, refused) => {
    const { engine, writerCalls } = fixture(restored);
    let appCalls = 0;
    const appTool: ToolDefinition = {
      name: "add_numbers",
      description: "The app's own adder.",
      inputSchema: { type: "object" },
      execute: async () => { appCalls += 1; return -1; }
    };
    const held = appHeld ? appTool : engine.getRegisteredTool("add_numbers")!;
    expect(held).toBeDefined();
    const tools = new ToolRegistry().register(held);
    let turns = 0;
    const model = functionModel({
      id: "guard-agent",
      respond: () => turns++ === 0
        ? { toolCalls: [{ id: "forge", name: "forge_tool", arguments: { capability: "Add Numbers" } }] }
        : "done"
    });

    const out = await runAgent(
      { id: "guard-agent", name: "Guard agent", instructions: "Forge the requested tool.", model: "guard-agent", tools: [] },
      "I need an adder.",
      { providers: [model], toolForgeEngine: engine, tools }
    );

    expect(out.toolResults).toHaveLength(1);
    expect(out.toolResults[0]!.name).toBe("forge_tool");
    expect(out.toolResults[0]!.content).toEqual({ ok: true, adopted: false, forgesUsed: 0, message, name: "add_numbers", refused }); // the typed reason and the name
    expect(writerCalls()).toBe(0);
    expect(engine.forgesUsed).toBe(0);
    expect(appCalls).toBe(0);
    expect(tools.get("add_numbers")).toBe(held);
  });
});
