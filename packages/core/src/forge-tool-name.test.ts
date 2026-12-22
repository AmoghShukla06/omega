// a model-written tool name (forge_tool's `capability`) is normalised to one valid identifier, or refused with a
// typed reason, and adoption, registration and the tool result all use that one final name.
//
// Live evidence (RSI journey g8): the model called forge_tool with "compute a refund deadline date". The forge adopted
// and registered `compute_a_refund_deadline_date`, but forge_tool's result never named it, so nothing told the model or
// the caller what to call.
import { describe, expect, it } from "vitest";
import {
  InMemoryForgedToolStore,
  RuntimeToolForge,
  ToolRegistry,
  createForgeTool,
  normaliseForgedToolName,
  runAgent,
  toToolName,
  type IterativeCodegenPort,
  type JsonValue,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolForgeResult
} from "./index.js";
import { functionModel } from "./testing.js";

const CTX = {} as ToolExecutionContext;
const CODE = "function add(input) { return input.a + input.b; }";

function fixture(options: { readonly maxForgesPerRun?: number } = {}) {
  let writerCalls = 0;
  const codegen: IterativeCodegenPort = {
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
  };
  const store = new InMemoryForgedToolStore();
  const engine = new RuntimeToolForge({ codegen, store, maxIterations: 1, ...options });
  return { engine, store, writerCalls: () => writerCalls };
}

async function forgeTool(engine: RuntimeToolForge, capability: string): Promise<Record<string, JsonValue>> {
  return (await createForgeTool({ forge: engine }).execute({ capability, reason: "need it" }, CTX)) as Record<string, JsonValue>;
}

/** The one outcome rule: adopted ⇔ a tool is registered under the reported name; refused ⇔ a typed reason and nothing new registered. */
function expectOneOutcome(out: Record<string, JsonValue>, engine: RuntimeToolForge, registeredBefore: readonly string[]): void {
  if (out["adopted"] === true) {
    expect(typeof out["name"]).toBe("string");
    expect(engine.getRegisteredTool(out["name"] as string)).toBeDefined();
    expect(out["refused"]).toBeUndefined();
    expect(String(out["message"])).not.toMatch(/did not adopt|nothing/);
  } else {
    expect(engine.registeredTools().map((t) => t.name).sort()).toEqual([...registeredBefore].sort());
    expect(String(out["message"])).toMatch(/did not adopt|failed|required/);
  }
}

describe("normaliseForgedToolName", () => {
  it.each([
    ["compute a refund deadline date", "compute_a_refund_deadline_date"],
    ["  Compute a Refund-Deadline date!  ", "compute_a_refund_deadline_date"],
    ["computeRefundDeadline", "compute_refund_deadline"],
    ["Add Numbers", "add_numbers"],
    ["--refund   deadline--", "refund_deadline"],
    ["café crème", "cafe_creme"]
  ])("free text %j becomes the identifier %j", (raw, name) => {
    expect(normaliseForgedToolName(raw)).toBe(name);
    expect(toToolName(raw)).toBe(name);
  });

  it.each(["refund_deadline", "p95_latency", "add_numbers", "forged_tool", "a", "x_1_y"])("a clean name %j is unchanged", (name) => {
    expect(normaliseForgedToolName(name)).toBe(name);
    expect(toToolName(name)).toBe(name);
  });

  it.each(["", "   ", "!!!", "___", "--- ...", "日本語"])("%j is unusable: nothing is left after normalising", (raw) => {
    expect(normaliseForgedToolName(raw)).toBeUndefined();
  });

  it("caps the length at 64 with a collision-safe suffix: two long names that share 64 characters stay distinct", () => {
    const stem = "compute the refund deadline date for an order delivered on a given day ";
    const a = normaliseForgedToolName(`${stem}in the european union`)!;
    const b = normaliseForgedToolName(`${stem}in the united states`)!;
    for (const name of [a, b]) {
      expect(name.length).toBeLessThanOrEqual(64);
      expect(name).toMatch(/^[a-z0-9_]+$/);
      expect(name).not.toMatch(/^_|_$/);
    }
    expect(a).not.toBe(b);
    expect(normaliseForgedToolName(`${stem}in the european union`)).toBe(a); // deterministic
  });
});

describe("forge_tool with a model-written name", () => {
  it("a free-text name is normalised, adopted and registered under that name, and the result names it", async () => {
    const { engine, store } = fixture();
    const out = await forgeTool(engine, "compute a refund deadline date");

    expect(out).toMatchObject({ ok: true, adopted: true, name: "compute_a_refund_deadline_date" });
    expect(out["message"]).toContain('"compute_a_refund_deadline_date"');
    expect(out["hint"]).toContain('"compute_a_refund_deadline_date"');
    const tool = engine.getRegisteredTool("compute_a_refund_deadline_date");
    expect(tool?.name).toBe("compute_a_refund_deadline_date");
    expect(await tool!.execute({ a: 2, b: 3 }, CTX)).toBe(5);
    expect(store.load().map((r) => r.name)).toEqual(["compute_a_refund_deadline_date"]);
    expectOneOutcome(out, engine, []);
  });

  it("the engine's own result carries the same final name (adoption, registration and the result agree)", async () => {
    const { engine } = fixture();
    const outcome: ToolForgeResult = await engine.forge({ capability: "computeRefundDeadline Date", reason: "r", turn: 0 });
    expect(outcome.adopted).toBe(true);
    expect(outcome.toolName).toBe("compute_refund_deadline_date");
    expect(engine.registeredTools().map((t) => t.name)).toEqual(["compute_refund_deadline_date"]);
    expect((outcome.result as { registeredName?: string }).registeredName).toBe("compute_refund_deadline_date");
  });

  it("an unusable name is refused with a typed reason before the writer is asked; no budget spent, nothing registered", async () => {
    const { engine, store, writerCalls } = fixture();
    const outcome = await engine.forge({ capability: "!!! ???", reason: "r", turn: 0 });
    expect(outcome).toMatchObject({ adopted: false, refused: "empty-name", forgesUsed: 0 });
    expect(outcome.reason).toMatch(/no usable tool name/);

    const out = await forgeTool(engine, "!!! ???");
    expect(out).toMatchObject({ ok: true, adopted: false, refused: "empty-name", forgesUsed: 0 });
    expect(out["name"]).toBeUndefined();
    expect(out["message"]).toMatch(/^forge_tool: ran for "!!! \?\?\?" but did not adopt a tool: .*no usable tool name/);
    expect(writerCalls()).toBe(0);
    expect(store.load()).toEqual([]);
    expectOneOutcome(out, engine, []);
  });

  it("a name Omega reserves is refused with a typed reason and the name", async () => {
    const { engine, writerCalls } = fixture();
    const out = await forgeTool(engine, "Web Fetch");
    expect(out).toMatchObject({ ok: true, adopted: false, refused: "reserved-name", name: "web_fetch", forgesUsed: 0 });
    expect(writerCalls()).toBe(0);
    expectOneOutcome(out, engine, []);
  });

  it("a name the forge already holds is answered 'already available' with that typed reason and the name", async () => {
    const { engine, writerCalls } = fixture();
    const first = await forgeTool(engine, "compute a refund deadline date");
    expect(first["adopted"]).toBe(true);
    const second = await forgeTool(engine, "Compute a refund-deadline date");
    expect(second).toMatchObject({ ok: true, adopted: false, refused: "already-available", name: "compute_a_refund_deadline_date" });
    expect(writerCalls()).toBe(1);
    expectOneOutcome(second, engine, ["compute_a_refund_deadline_date"]);
  });

  it("two long names that share their first 64 characters are two tools, not 'already available'", async () => {
    const { engine } = fixture();
    const stem = "compute the refund deadline date for an order delivered on a given day ";
    const a = await forgeTool(engine, `${stem}in the european union`);
    const b = await forgeTool(engine, `${stem}in the united states`);
    expect(a["adopted"]).toBe(true);
    expect(b["adopted"]).toBe(true);
    expect(a["name"]).not.toBe(b["name"]);
    expect(engine.registeredTools()).toHaveLength(2);
    expectOneOutcome(b, engine, [a["name"] as string]);
  });

  it("the existing clean-name path is unchanged: same name, same message", async () => {
    const { engine } = fixture();
    const out = await forgeTool(engine, "p95_latency");
    expect(out).toMatchObject({ ok: true, adopted: true, forgesUsed: 1, name: "p95_latency" });
    expect(out["message"]).toBe('forge_tool: forged + adopted a tool for "p95_latency" (now callable this turn).');
    expect(engine.getRegisteredTool("p95_latency")).toBeDefined();
  });

  it("a refusal for budget is never contradictory: not adopted, nothing registered", async () => {
    const { engine } = fixture({ maxForgesPerRun: 0 });
    const out = await forgeTool(engine, "compute a refund deadline date");
    expect(out).toMatchObject({ ok: true, adopted: false });
    expectOneOutcome(out, engine, []);
  });
});

describe("in a run, the model forges under free text and calls the name it was given", () => {
  it("adoption implies registration in the run: the model's call of the reported name runs the forged tool", async () => {
    const { engine } = fixture();
    let turns = 0;
    let reported: string | undefined;
    const model = functionModel({
      id: "free-text-agent",
      respond: (request) => {
        turns += 1;
        if (turns === 1) return { toolCalls: [{ id: "forge", name: "forge_tool", arguments: { capability: "compute a refund deadline date" } }] };
        if (turns === 2) {
          // The name the forge_tool result reported (any "name" in the request that is not forge_tool itself).
          const seen = JSON.stringify(request.messages);
          reported = [...seen.matchAll(/\\?"name\\?":\s*\\?"([a-z0-9_]+)/g)].map((m) => m[1]!).filter((n) => n !== "forge_tool").at(-1);
          return { toolCalls: [{ id: "use", name: reported ?? "missing", arguments: { a: 20, b: 22 } }] };
        }
        return "done";
      }
    });
    const out = await runAgent(
      { id: "free-text-agent", name: "Free-text agent", instructions: "Forge, then use the tool.", model: "free-text-agent", tools: [] },
      "Add 20 and 22.",
      { providers: [model], toolForgeEngine: engine }
    );
    expect(reported).toBe("compute_a_refund_deadline_date");
    const forgeResult = out.toolResults.find((r) => r.name === "forge_tool");
    expect(forgeResult?.content).toMatchObject({ adopted: true, name: "compute_a_refund_deadline_date" });
    const used = out.toolResults.find((r) => r.name === "compute_a_refund_deadline_date");
    expect(used).toMatchObject({ ok: true, content: 42 });
  });

  it("a name taken by the app's own tool is refused with the typed reason and the name; the app's tool is untouched", async () => {
    const { engine, writerCalls } = fixture();
    let appCalls = 0;
    const appTool: ToolDefinition = {
      name: "refund_deadline",
      description: "The app's own deadline tool.",
      inputSchema: { type: "object" },
      execute: async () => { appCalls += 1; return "app"; }
    };
    const tools = new ToolRegistry().register(appTool);
    let turns = 0;
    const model = functionModel({
      id: "taken-agent",
      respond: () => turns++ === 0
        ? { toolCalls: [{ id: "forge", name: "forge_tool", arguments: { capability: "Refund Deadline" } }] }
        : "done"
    });
    const out = await runAgent(
      { id: "taken-agent", name: "Taken agent", instructions: "Forge.", model: "taken-agent", tools: [] },
      "Forge a deadline tool.",
      { providers: [model], toolForgeEngine: engine, tools }
    );
    expect(out.toolResults[0]?.content).toMatchObject({ ok: true, adopted: false, refused: "name-taken", name: "refund_deadline" });
    expect(writerCalls()).toBe(0);
    expect(appCalls).toBe(0);
    expect(tools.get("refund_deadline")).toBe(appTool);
    expect(engine.registeredTools()).toEqual([]);
  });
});
