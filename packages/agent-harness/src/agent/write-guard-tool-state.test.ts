// DOC1-2 (lens #16535): a tool's own state stays on the tool with the write guard (on by default) and with compaction.
// The guard does not copy the tool (it checks calls at the call site); compaction's stand-in reads and assigns the tool's
// changeable own data on the ORIGINAL tool and runs class methods and getters (which may read `#private` fields) on it,
// so `execute` and `projectResultForModel` see the same state, as with no stand-in.
// Real runtime loop and tool registry; only the model is scripted.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { copyTool } from "./tool-copy.js";

const INPUT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;
const NEVER_ASK = Object.freeze({ approval: Object.freeze({ mode: "never", reason: "test fixture" }) });

function scripted(responses: readonly ModelResponse[]): { provider: ModelProvider; requests: ModelRequest[] } {
  let index = 0;
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      id: "scripted", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request);
        return responses[Math.min(index++, responses.length - 1)]!;
      }
    }
  };
}

const textOf = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/** Two calls of `counter`, then done; returns the `seen` values the model read in the tool messages. */
async function seenValues(tool: ToolDefinition, options: { writeGuard: boolean; compact: boolean }): Promise<number[]> {
  const workdir = mkdtempSync(join(tmpdir(), "write-guard-state-"));
  const recording = scripted([
    { content: "", toolCalls: [{ id: "c1", name: "counter", arguments: { n: 1 } }] },
    { content: "", toolCalls: [{ id: "c2", name: "counter", arguments: { n: 2 } }] },
    { content: "done" }
  ]);
  try {
    const profile = leanProfile({ maxTurns: 6, writeGuard: options.writeGuard, compactToolDefinitions: options.compact });
    const result = await createHarnessAgent({ profile, provider: recording.provider, env: {}, extraTools: [tool], sandboxKind: "local" })
      .runTask({ taskId: "wg-state", goal: "Count", workdir, allowedTools: ["counter"] });
    expect(result.status).toBe("completed");
    const texts = (recording.requests.at(-1)?.messages ?? []).filter((m) => m.role === "tool").map(textOf);
    return texts.map((text) => Number(/"seen"\s*:\s*(\d+)/u.exec(text)?.[1] ?? Number.NaN));
  } finally { rmSync(workdir, { recursive: true, force: true }); }
}

function literalTool(): ToolDefinition {
  return {
    name: "counter", description: "Counts calls", inputSchema: INPUT_SCHEMA, annotations: NEVER_ASK,
    calls: 0,
    execute() { (this as unknown as { calls: number }).calls += 1; return { ok: true }; },
    projectResultForModel(value: JsonValue) { return { seen: (this as unknown as { calls: number }).calls, value }; }
  } as unknown as ToolDefinition;
}

class CounterTool {
  readonly name = "counter";
  readonly description = "Counts calls";
  readonly inputSchema = INPUT_SCHEMA;
  readonly annotations = NEVER_ASK;
  #calls = 0;
  calls = 0;
  execute(): JsonValue { this.#calls += 1; this.calls += 1; return { ok: true }; }
  projectResultForModel(value: JsonValue): JsonValue { return { seen: this.#calls, public: this.calls, value }; }
}

/** A class whose `execute` and projection are own (class field) functions that keep their count in a public field. */
class FieldProjectionTool {
  readonly name = "counter";
  readonly description = "Counts calls";
  readonly inputSchema = INPUT_SCHEMA;
  readonly annotations = NEVER_ASK;
  calls = 0;
  readonly execute = function (this: FieldProjectionTool): JsonValue { this.calls += 1; return { ok: true }; };
  readonly projectResultForModel = function (this: FieldProjectionTool, value: JsonValue): JsonValue { return { seen: this.calls, value }; };
}

/** A tool whose `execute` creates its count field on the first call (the tool starts without it). */
function creatingTool(): ToolDefinition {
  return {
    name: "counter", description: "Counts calls", inputSchema: INPUT_SCHEMA, annotations: NEVER_ASK,
    execute() { const self = this as unknown as { last?: number }; self.last = (self.last ?? 0) + 1; return { ok: true }; },
    projectResultForModel(value: JsonValue) { return { seen: (this as unknown as { last?: number }).last ?? 0, value }; }
  } as unknown as ToolDefinition;
}

/** A tool whose projection creates the count field and whose `execute` reads it: `seen` is the count of earlier projections plus one. */
function projectionCreatingTool(): ToolDefinition {
  return {
    name: "counter", description: "Counts calls", inputSchema: INPUT_SCHEMA, annotations: NEVER_ASK,
    execute() { const self = this as unknown as { projected?: number; prior?: number }; self.prior = self.projected ?? 0; return { ok: true }; },
    projectResultForModel(value: JsonValue) {
      const self = this as unknown as { projected?: number; prior?: number };
      self.projected = (self.projected ?? 0) + 1;
      return { seen: (self.prior ?? 0) + 1, value };
    }
  } as unknown as ToolDefinition;
}

const SHAPES: Record<string, () => ToolDefinition> = {
  "field created by execute": creatingTool,
  "field created by the projection": projectionCreatingTool,
  "object literal": literalTool,
  "class instance": () => new CounterTool() as unknown as ToolDefinition,
  "class-field functions": () => new FieldProjectionTool() as unknown as ToolDefinition
};

describe("DOC1-2: a guarded or compacted tool keeps its own state", () => {
  for (const [shape, make] of Object.entries(SHAPES)) {
    for (const writeGuard of [true, false]) {
      for (const compact of [false, true]) {
        it(`${shape}, guard ${writeGuard ? "on" : "off"}, compaction ${compact ? "on" : "off"}: the projection sees 1 then 2`, async () => {
          expect(await seenValues(make(), { writeGuard, compact })).toEqual([1, 2]);
        });
      }
    }
  }
});

describe("copyTool reads and writes the original tool", () => {
  it("a class method that reads a #private field runs on the tool", () => {
    const tool = new CounterTool();
    const copy = copyTool(tool as unknown as ToolDefinition, { description: "short" });
    tool.execute();
    expect(copy.projectResultForModel!(null)).toEqual({ seen: 1, public: 1, value: null });
  });

  it("a frozen tool's field reads as the tool's and cannot be assigned", () => {
    const tool = Object.freeze(literalTool());
    const copy = copyTool(tool, { description: "short" }) as ToolDefinition & { calls: number };
    expect(Object.getOwnPropertyDescriptor(copy, "name")).toMatchObject({ value: "counter", writable: false, enumerable: true });
    expect(() => { copy.calls = 1; }).toThrow(TypeError);
    expect(copy.description).toBe("short");
  });

  it("a key created or deleted through the copy is created or deleted on the tool", () => {
    const tool = literalTool() as ToolDefinition & { extra?: number; calls?: number };
    const copy = copyTool(copyTool(tool, { description: "short" }), { execute: tool.execute }) as ToolDefinition & { extra?: number; calls?: number };
    copy.extra = 3;
    expect(tool.extra).toBe(3);
    expect("extra" in copy).toBe(true);
    delete copy.calls;
    expect(Object.hasOwn(tool, "calls")).toBe(false);
    expect(copy.calls).toBeUndefined();
    expect(Object.keys(copy)).toEqual(Object.keys(tool));
  });

  it("a data property read or written on the copy is the tool's", () => {
    const tool = literalTool() as ToolDefinition & { calls: number };
    const copy = copyTool(tool, { description: "short" }) as ToolDefinition & { calls: number };
    tool.calls = 5;
    expect(copy.calls).toBe(5);
    copy.calls = 7;
    expect(tool.calls).toBe(7);
    expect(copy.description).toBe("short");
    expect(tool.description).toBe("Counts calls");
    expect({ ...copy }).toMatchObject({ name: "counter", calls: 7, description: "short" });
  });

  it("an own method called on a copy of a copy reads the tool's state and keeps its identity", async () => {
    const tool = literalTool() as ToolDefinition & { calls: number };
    const twice = copyTool(copyTool(tool, { description: "short" }), { execute: tool.execute });
    await twice.projectResultForModel!({ ok: true } as JsonValue);
    await tool.execute({}, {} as never);
    expect(twice.projectResultForModel!(null)).toEqual({ seen: 1, value: null });
    expect(twice.projectResultForModel).toBe(tool.projectResultForModel);
  });
});
