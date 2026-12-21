// The write guard is a runtime middleware: it does not wrap, copy or replace a tool it is given. These tests check that a
// tool keeps the fields its class or base object holds (annotations, projectResultForModel), so an approval policy, a risk
// and a result projection still apply, and that the guard reads those fields as the tool holds them.
// Real runtime loop and tool registry; only the model is scripted. Also with compactToolDefinitions on, which copies each
// tool before the run.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { createWriteGuard } from "./write-guard.js";
import { callsThroughGuard } from "./write-guard-test-helpers.fixture.js";

const INPUT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;
const APPROVAL_ALWAYS = Object.freeze({ approval: Object.freeze({ mode: "always", reason: "fixture policy" }) });

interface Recording { readonly provider: ModelProvider; readonly requests: ModelRequest[] }
function scripted(responses: readonly ModelResponse[]): Recording {
  let call = 0;
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      id: "scripted", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request);
        const response = responses[Math.min(call, responses.length - 1)]!;
        call += 1;
        return response;
      }
    }
  };
}

const call = (id: string, name: string, args: JsonObject) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const textOfMessage = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const toolTexts = (result: { transcriptRef?: unknown }) =>
  ((result.transcriptRef as { messages?: readonly Message[] } | undefined)?.messages ?? []).filter((m) => m.role === "tool").map(textOfMessage);

const DENY = leanProfile({ maxTurns: 4, governance: { ...leanProfile().governance, approval: "deny-high" }, writeGuard: true });
const DENY_OFF = leanProfile({ maxTurns: 4, governance: { ...leanProfile().governance, approval: "deny-high" }, writeGuard: false } as never);
const AUTO = leanProfile({ maxTurns: 4, writeGuard: true });
const AUTO_OFF = leanProfile({ maxTurns: 4, writeGuard: false } as never);
const DENY_K = leanProfile({ maxTurns: 4, governance: { ...leanProfile().governance, approval: "deny-high" }, compactToolDefinitions: true, writeGuard: true });
const DENY_K_OFF = leanProfile({ maxTurns: 4, governance: { ...leanProfile().governance, approval: "deny-high" }, compactToolDefinitions: true, writeGuard: false } as never);
const AUTO_K = leanProfile({ maxTurns: 4, compactToolDefinitions: true, writeGuard: true });

async function run(profile: ReturnType<typeof leanProfile>, tools: ToolDefinition[], responses: ModelResponse[]) {
  const workdir = mkdtempSync(join(tmpdir(), "write-guard-fields-"));
  const recording = scripted(responses);
  try {
    const result = await createHarnessAgent({ profile, provider: recording.provider, env: {}, extraTools: tools, sandboxKind: "local" })
      .runTask({ taskId: "wgf", goal: "Use the tool", workdir, allowedTools: tools.map((t) => t.name) });
    return { result, requests: recording.requests };
  } finally { rmSync(workdir, { recursive: true, force: true }); }
}

const ctx = { runId: "r", agentId: "a" } as unknown as ToolExecutionContext;

/** The tool's own property descriptors, its prototype and whether it is frozen: what the guard must leave as it is. */
const shapeOf = (tool: object) => ({
  keys: Reflect.ownKeys(tool), descriptors: Object.getOwnPropertyDescriptors(tool), prototype: Object.getPrototypeOf(tool) as unknown,
  frozen: Object.isFrozen(tool), extensible: Object.isExtensible(tool)
});

/** Define `key` on `Object.prototype` for the length of `body`, then remove it. */
async function polluted(key: string, descriptor: PropertyDescriptor, body: () => Promise<void>): Promise<void> {
  Object.defineProperty(Object.prototype, key, { configurable: true, enumerable: false, ...descriptor });
  try {
    await body();
  } finally {
    delete (Object.prototype as unknown as Record<string, unknown>)[key];
  }
}

/** `run`, with a rejection returned instead of thrown, so a test can assert there was none. */
async function runCaught(profile: ReturnType<typeof leanProfile>, tools: ToolDefinition[], responses: ModelResponse[]) {
  let rejection: unknown;
  let outcome: Awaited<ReturnType<typeof run>> | undefined;
  try {
    outcome = await run(profile, tools, responses);
  } catch (error) { rejection = error; }
  return { rejection, outcome };
}

class ClassApprovalTool {
  readonly name = "update_record";
  readonly description = "Update a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly inner: ReturnType<typeof vi.fn>;
  constructor(inner = vi.fn(() => "updated")) { this.inner = inner; }
  execute(input: JsonObject): JsonValue { return this.inner(input) as JsonValue; }
  get annotations() { return APPROVAL_ALWAYS; }
}

function riskBaseTool() {
  const inner = vi.fn(() => "deleted");
  const base = { annotations: { risk: "high" } };
  const tool = Object.assign(Object.create(base) as object, {
    name: "delete_record", description: "Delete a record", inputSchema: INPUT_SCHEMA, execute: inner
  }) as ToolDefinition;
  return { tool, inner };
}

class ClassProjectedTool {
  readonly name = "read_record";
  readonly description = "Read a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly inner = vi.fn((): JsonValue => ({ kept: "visible", hidden: "H-7" }));
  execute(): JsonValue { return this.inner(); }
  projectResultForModel(_output: JsonValue): JsonValue { return { kept: "visible" }; }
}

class PrivateApprovalTool {
  #policy = APPROVAL_ALWAYS;
  readonly name = "update_record";
  readonly description = "Update a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly inner = vi.fn(() => "updated");
  execute(input: JsonObject): JsonValue { return this.inner(input) as JsonValue; }
  get annotations() { return this.#policy; }
}

const MUTATING = Object.freeze({ mutating: true });

class ClassMutatingTool {
  readonly name = "update_record";
  readonly description = "Update a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly mutating = true;
  readonly inner = vi.fn(() => "updated");
  execute(input: JsonObject): JsonValue { return this.inner(input) as JsonValue; }
}

class ClassAnnotatedMutatingTool {
  readonly name = "update_record";
  readonly description = "Update a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly inner = vi.fn(() => "updated");
  execute(input: JsonObject): JsonValue { return this.inner(input) as JsonValue; }
  get annotations() { return MUTATING; }
}

class PrivateProjectedTool {
  #hidden = "H-7";
  readonly name = "read_record";
  readonly description = "Read a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly inner = vi.fn();
  execute(): JsonValue { const hidden = this.#hidden; this.inner(); return { kept: "visible", hidden }; }
  projectResultForModel(_output: JsonValue): JsonValue { return { kept: this.#hidden === "" ? "" : "visible" }; }
}

const updateCalls = [call("c1", "update_record", { record_id: "R-1" }), { content: "done" }];

async function expectDenied(profile: ReturnType<typeof leanProfile>, tool: ToolDefinition, inner: ReturnType<typeof vi.fn>, name: string, script: ModelResponse[]) {
  const { result } = await run(profile, [tool], script);
  expect(inner).not.toHaveBeenCalled();
  const texts = toolTexts(result).join("\n");
  expect(texts).toContain(`profile ${profile.id} denies risk-gated tools (${name})`);
}

describe("write guard keeps the fields a tool's class or base object holds", () => {
  it("T1 a tool whose class declares approval always is sent for approval with the guard on", async () => {
    const tool = new ClassApprovalTool();
    await expectDenied(DENY, tool as unknown as ToolDefinition, tool.inner, "update_record", updateCalls);
  });

  it("T1c the same class tool is sent for approval with the guard off", async () => {
    const tool = new ClassApprovalTool();
    await expectDenied(DENY_OFF, tool as unknown as ToolDefinition, tool.inner, "update_record", updateCalls);
  });

  it("T2 a tool whose base object declares risk high is sent for approval with the guard on", async () => {
    const { tool, inner } = riskBaseTool();
    await expectDenied(DENY, tool, inner, "delete_record", [call("c1", "delete_record", { record_id: "R-1" }), { content: "done" }]);
  });

  it("T2c a tool whose base object declares risk high is sent for approval with the guard off", async () => {
    const { tool, inner } = riskBaseTool();
    await expectDenied(DENY_OFF, tool, inner, "delete_record", [call("c1", "delete_record", { record_id: "R-1" }), { content: "done" }]);
  });

  const projectionCase = async (profile: ReturnType<typeof leanProfile>) => {
    const tool = new ClassProjectedTool();
    const { requests } = await run(profile, [tool as unknown as ToolDefinition], [call("c1", "read_record", {}), { content: "done" }]);
    expect(tool.inner).toHaveBeenCalledTimes(1);
    const second = requests[1]!;
    const toolText = second.messages.filter((m) => m.role === "tool").map(textOfMessage).join("\n");
    expect(toolText).toContain("visible");
    expect(toolText).not.toContain("H-7");
  };

  it("T3 a tool whose class holds projectResultForModel keeps its projection with the guard on", async () => {
    await projectionCase(AUTO);
  });

  it("T3c a tool whose class holds projectResultForModel keeps its projection with the guard off", async () => {
    await projectionCase(AUTO_OFF);
  });

  it("T4 a plain object tool keeps its own fields and prototype: the guard does not replace or copy it", async () => {
    const execute = vi.fn(async (): Promise<JsonValue> => "updated");
    const plain = {
      name: "update_record", description: "Update a record", inputSchema: INPUT_SCHEMA, annotations: APPROVAL_ALWAYS,
      projectResultForModel: (output: JsonValue) => output, mutating: true, execute
    } as unknown as ToolDefinition;
    const before = shapeOf(plain);
    const guard = createWriteGuard();
    guard.middleware("agent", [plain]);
    const callTool = callsThroughGuard(guard, [plain]);
    expect(shapeOf(plain)).toEqual(before);
    expect(plain.execute).toBe(execute);
    // Still guarded: the mutating call is refused without running the tool, and the tool keeps the same fields.
    await expect(callTool("update_record").execute({}, ctx)).rejects.toThrow(/^Refused:/);
    expect(execute).not.toHaveBeenCalled();
    expect(shapeOf(plain)).toEqual(before);
  });

  it("T5 a frozen plain tool stays frozen and as given, and is still guarded", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    const frozen = Object.freeze({
      name: "update_record", description: "Update a record", inputSchema: INPUT_SCHEMA, mutating: true, execute: inner
    }) as unknown as ToolDefinition;
    const before = shapeOf(frozen);
    const callTool = callsThroughGuard(createWriteGuard(), [frozen]);
    await expect(callTool("update_record").execute({}, ctx)).rejects.toThrow(/^Refused:/);
    expect(inner).not.toHaveBeenCalled();
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(shapeOf(frozen)).toEqual(before);
  });

  it("T6 a class tool keeps its prototype and gets no own execute; a call runs the class's execute on the tool itself", async () => {
    const t = new ClassApprovalTool();
    const before = shapeOf(t);
    const guard = createWriteGuard();
    guard.middleware("agent", [t as unknown as ToolDefinition]);
    const callTool = callsThroughGuard(guard, [t as unknown as ToolDefinition]);
    expect(shapeOf(t)).toEqual(before);
    expect(Object.getPrototypeOf(t)).toBe(ClassApprovalTool.prototype);
    expect(Object.hasOwn(t, "execute")).toBe(false);
    expect(t.execute).toBe(ClassApprovalTool.prototype.execute);
    expect(t.annotations).toEqual(APPROVAL_ALWAYS);
    const execute = vi.spyOn(ClassApprovalTool.prototype, "execute");
    try {
      expect(await callTool("update_record").execute({ record_id: "R-1" }, ctx)).toBe("updated");
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.contexts[0]).toBe(t);
    } finally { execute.mockRestore(); }
    expect(t.inner).toHaveBeenCalledTimes(1);
    const p = new ClassProjectedTool();
    const projected = shapeOf(p);
    createWriteGuard().middleware("agent", [p as unknown as ToolDefinition]);
    expect(shapeOf(p)).toEqual(projected);
    expect(p.projectResultForModel).toBe(ClassProjectedTool.prototype.projectResultForModel);
  });

  it("T7 building the guard's middleware runs no getter; a call reads the tool's fields as the tool holds them", async () => {
    let prototypeReads = 0;
    let ownReads = 0;
    class Counting {
      readonly name = "update_record";
      readonly inputSchema = INPUT_SCHEMA;
      execute(): JsonValue { return "updated"; }
      get annotations() { prototypeReads += 1; return APPROVAL_ALWAYS; }
    }
    const instance = new Counting();
    Object.defineProperty(instance, "description", { enumerable: true, configurable: true, get: () => { ownReads += 1; return "Update a record"; } });
    const before = shapeOf(instance);
    const guard = createWriteGuard();
    guard.middleware("agent", [instance as unknown as ToolDefinition]);
    const callTool = callsThroughGuard(guard, [instance as unknown as ToolDefinition]);
    expect(prototypeReads).toBe(0);
    expect(ownReads).toBe(0);
    expect(shapeOf(instance)).toEqual(before);
    // The call reads annotations (to find a mutating declaration) through the tool's own getter, once.
    expect(await callTool("update_record").execute({}, ctx)).toBe("updated");
    expect(prototypeReads).toBe(1);
    expect(ownReads).toBe(0);
  });

  it("T8 a class tool whose annotations getter reads a private field is sent for approval with the guard on, as with it off", async () => {
    const tool = new PrivateApprovalTool();
    await expectDenied(DENY, tool as unknown as ToolDefinition, tool.inner, "update_record", updateCalls);
  });

  it("T8c a class tool whose annotations getter reads a private field is sent for approval with the guard off", async () => {
    const tool = new PrivateApprovalTool();
    await expectDenied(DENY_OFF, tool as unknown as ToolDefinition, tool.inner, "update_record", updateCalls);
  });

  const expectDeniedCaught = async (profile: ReturnType<typeof leanProfile>, tool: ToolDefinition, inner: ReturnType<typeof vi.fn>, name: string, script: ModelResponse[]) => {
    const { rejection, outcome } = await runCaught(profile, [tool], script);
    expect(rejection).toBeUndefined();
    expect(inner).not.toHaveBeenCalled();
    expect(toolTexts(outcome!.result).join("\n")).toContain(`profile ${profile.id} denies risk-gated tools (${name})`);
  };

  it("T9 with compaction on, a tool whose class declares approval always is sent for approval with the guard on", async () => {
    const tool = new ClassApprovalTool();
    await expectDeniedCaught(DENY_K, tool as unknown as ToolDefinition, tool.inner, "update_record", updateCalls);
  });

  it("T9b with compaction on, a tool whose class declares approval always is sent for approval with the guard off", async () => {
    const tool = new ClassApprovalTool();
    await expectDeniedCaught(DENY_K_OFF, tool as unknown as ToolDefinition, tool.inner, "update_record", updateCalls);
  });

  it("T10 with compaction on, a tool whose base object declares risk high is sent for approval with the guard on", async () => {
    const { tool, inner } = riskBaseTool();
    await expectDeniedCaught(DENY_K, tool, inner, "delete_record", [call("c1", "delete_record", { record_id: "R-1" }), { content: "done" }]);
  });

  it("T10b with compaction on, a tool whose base object declares risk high is sent for approval with the guard off", async () => {
    const { tool, inner } = riskBaseTool();
    await expectDeniedCaught(DENY_K_OFF, tool, inner, "delete_record", [call("c1", "delete_record", { record_id: "R-1" }), { content: "done" }]);
  });

  it("T11 with compaction on, a tool whose class holds projectResultForModel keeps its projection", async () => {
    const tool = new ClassProjectedTool();
    const { rejection, outcome } = await runCaught(AUTO_K, [tool as unknown as ToolDefinition], [call("c1", "read_record", {}), { content: "done" }]);
    expect(rejection).toBeUndefined();
    expect(tool.inner).toHaveBeenCalledTimes(1);
    const second = outcome!.requests[1]!;
    const toolText = second.messages.filter((m) => m.role === "tool").map(textOfMessage).join("\n");
    expect(toolText).toContain("visible");
    expect(toolText).not.toContain("H-7");
  });

  it("T12 the guard adds no own execute to the tool even when Object.prototype has an execute accessor, and the call is still guarded", async () => {
    const t = new ClassMutatingTool();
    const before = shapeOf(t);
    let callTool: ReturnType<typeof callsThroughGuard> | undefined;
    await polluted("execute", { get() { return undefined; }, set() {} }, async () => {
      callTool = callsThroughGuard(createWriteGuard(), [t as unknown as ToolDefinition]);
    });
    expect(Object.getOwnPropertyDescriptor(t, "execute")).toBeUndefined();
    expect(t.execute).toBe(ClassMutatingTool.prototype.execute);
    expect(shapeOf(t)).toEqual(before);
    await expect(callTool!("update_record").execute({}, ctx)).rejects.toThrow(/^Refused:/);
    expect(t.inner).not.toHaveBeenCalled();
  });

  it("T13 annotations.mutating held by the tool's class is a mutating declaration", async () => {
    const t = new ClassAnnotatedMutatingTool();
    const guard = createWriteGuard();
    const callTool = callsThroughGuard(guard, [t as unknown as ToolDefinition]);
    await expect(callTool("update_record").execute({ record_id: "R-1" }, ctx)).rejects.toThrow(/^Refused:/);
    expect(t.inner).not.toHaveBeenCalled();
    expect(guard.report().confirmRefusals).toBe(1);
  });

  it("T13b annotations.mutating held by the annotations object's base is a mutating declaration", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    const plain = {
      name: "update_record", description: "Update a record", inputSchema: INPUT_SCHEMA,
      annotations: Object.create(Object.freeze({ mutating: true })) as object, execute: inner
    } as unknown as ToolDefinition;
    const guard = createWriteGuard();
    const callTool = callsThroughGuard(guard, [plain]);
    await expect(callTool("update_record").execute({ record_id: "R-1" }, ctx)).rejects.toThrow(/^Refused:/);
    expect(inner).not.toHaveBeenCalled();
    expect(guard.report().confirmRefusals).toBe(1);
  });

  it("T14 Object.prototype mutating does not make own plain annotations a mutating declaration", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    const plain = {
      name: "update_record", description: "Update a record", inputSchema: INPUT_SCHEMA,
      annotations: { approval: { mode: "never", reason: "fixture" } }, execute: inner
    } as unknown as ToolDefinition;
    await polluted("mutating", { value: true, writable: true }, async () => {
      const callTool = callsThroughGuard(createWriteGuard(), [plain]);
      expect(await callTool("update_record").execute({ record_id: "R-1" }, ctx)).toBe("updated");
    });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("T14b Object.prototype annotations is no mutating declaration", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    const plain = { name: "update_record", description: "Update a record", inputSchema: INPUT_SCHEMA, execute: inner } as unknown as ToolDefinition;
    await polluted("annotations", { value: { mutating: true }, writable: true }, async () => {
      const callTool = callsThroughGuard(createWriteGuard(), [plain]);
      expect(await callTool("update_record").execute({ record_id: "R-1" }, ctx)).toBe("updated");
    });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("T15 a class method that reads a private field runs on the original tool, for execute and for projectResultForModel", async () => {
    const tool = new PrivateProjectedTool();
    const { rejection, outcome } = await runCaught(AUTO, [tool as unknown as ToolDefinition], [call("c1", "read_record", {}), { content: "done" }]);
    expect(rejection).toBeUndefined();
    expect(tool.inner).toHaveBeenCalledTimes(1);
    const second = outcome!.requests[1]!;
    const toolText = second.messages.filter((m) => m.role === "tool").map(textOfMessage).join("\n");
    expect(toolText).toBe(JSON.stringify({ kept: "visible" }));
    expect(toolText).not.toContain("H-7");
  });

  it("T15k with compaction on, a class execute and projection that read a private field run on the original tool", async () => {
    const tool = new PrivateProjectedTool();
    const { rejection, outcome } = await runCaught(AUTO_K, [tool as unknown as ToolDefinition], [call("c1", "read_record", {}), { content: "done" }]);
    expect(rejection).toBeUndefined();
    expect(tool.inner).toHaveBeenCalledTimes(1);
    for (const request of outcome!.requests) {
      const toolText = request.messages.filter((m) => m.role === "tool").map(textOfMessage).join("\n");
      expect(toolText).not.toContain("H-7");
    }
    const second = outcome!.requests[1]!;
    expect(second.messages.filter((m) => m.role === "tool").map(textOfMessage).join("\n")).toBe(JSON.stringify({ kept: "visible" }));
  });
});
