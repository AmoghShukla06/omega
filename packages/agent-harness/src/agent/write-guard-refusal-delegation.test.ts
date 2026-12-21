// The write guard with the guard at its default (on):
//   - SEC-1: a refused write reaches the model as the refusal text, not through the tool's projectResultForModel, and
//     the refused call counts as a failed tool call;
//   - BEH-2: a society and a verified-society result carry `writeGuard` (the members' and nodes' counters summed);
//   - DOC-1: a class tool whose annotations getter or projectResultForModel reads a #private field works as with the guard off.
// Real runtime loop and tool registry; only the model is scripted (or the offline echo model for the society runs).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { createWriteGuard, mergeWriteGuardReports, type WriteGuardReport } from "./write-guard.js";
import { callsThroughGuard } from "./write-guard-test-helpers.fixture.js";

const INPUT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;
const NEVER_ASK = Object.freeze({ approval: Object.freeze({ mode: "never", reason: "test fixture" }) });
const APPROVAL_ALWAYS = Object.freeze({ approval: Object.freeze({ mode: "always", reason: "fixture policy" }) });

interface Recording { readonly provider: ModelProvider; readonly requests: ModelRequest[] }
function scripted(responses: readonly ModelResponse[]): Recording {
  let index = 0;
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      id: "scripted", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request);
        const response = responses[Math.min(index, responses.length - 1)]!;
        index += 1;
        return response;
      }
    }
  };
}

const call = (id: string, name: string, args: JsonObject) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const textOf = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const toolTexts = (requests: readonly ModelRequest[]) =>
  (requests.at(-1)?.messages ?? []).filter((m) => m.role === "tool").map(textOf);

const AUTO = leanProfile({ maxTurns: 6, writeGuard: true });
const AUTO_OFF = leanProfile({ maxTurns: 6, writeGuard: false });
const DENY = leanProfile({ maxTurns: 4, governance: { ...leanProfile().governance, approval: "deny-high" }, writeGuard: true });
const DENY_OFF = leanProfile({ maxTurns: 4, governance: { ...leanProfile().governance, approval: "deny-high" }, writeGuard: false });
const AUTO_K = leanProfile({ maxTurns: 6, compactToolDefinitions: true, writeGuard: true });

async function run(profile: ReturnType<typeof leanProfile>, tools: ToolDefinition[], responses: ModelResponse[], goal = "Use the tools") {
  const workdir = mkdtempSync(join(tmpdir(), "write-guard-r6-"));
  const recording = scripted(responses);
  try {
    const result = await createHarnessAgent({ profile, provider: recording.provider, env: {}, extraTools: tools, sandboxKind: "local" })
      .runTask({ taskId: "wg-r6", goal, workdir, allowedTools: tools.map((t) => t.name) });
    return { result, requests: recording.requests };
  } finally { rmSync(workdir, { recursive: true, force: true }); }
}

const ctx = { runId: "r", agentId: "a" } as unknown as ToolExecutionContext;

function orderTools() {
  const cancelled = vi.fn((): JsonValue => ({ status: "cancelled" }));
  const lookup: ToolDefinition = {
    name: "lookup_order", description: "Look up an order", inputSchema: INPUT_SCHEMA, annotations: { ...NEVER_ASK, readOnly: true },
    mutating: false, execute: () => ({ order_id: "O-42" })
  } as ToolDefinition;
  const cancel: ToolDefinition = {
    name: "cancel_order", description: "Cancel an order", inputSchema: INPUT_SCHEMA, annotations: NEVER_ASK,
    mutating: true, idParams: ["order_id"], requiresConfirmation: false,
    projectResultForModel: (v: JsonValue) => ({ status: (v as { status?: JsonValue } | null)?.status ?? "ok" }),
    execute: cancelled
  } as ToolDefinition;
  return { lookup, cancel, cancelled };
}

describe("SEC-1: a refused write reaches the model as the refusal text", () => {
  it("SEC-1 a refused cancel_order with a projection shows the refusal, not {status: ok}, and counts as a failure", async () => {
    const { lookup, cancel, cancelled } = orderTools();
    const { result, requests } = await run(AUTO, [lookup, cancel], [call("c1", "cancel_order", { order_id: "O-99" }), { content: "done" }]);
    expect(cancelled).not.toHaveBeenCalled();
    const texts = toolTexts(requests).join("\n");
    expect(texts).toContain("Refused: order_id was not returned by an earlier lookup in this conversation.");
    expect(texts).not.toContain('"status":"ok"');
    expect(result.writeGuard?.provenanceRefusals).toBe(1);
    expect(result.toolFailures).toBe(1);
  });

  it("SEC-1b a write the guard lets through still goes through the tool's projection", async () => {
    const { lookup, cancel, cancelled } = orderTools();
    const { result, requests } = await run(AUTO, [lookup, cancel],
      [call("c1", "lookup_order", {}), call("c2", "cancel_order", { order_id: "O-42" }), { content: "done" }]);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(toolTexts(requests).at(-1)).toBe(JSON.stringify({ status: "cancelled" }));
    expect(result.toolFailures).toBe(0);
    expect(result.writeGuard?.provenanceRefusals).toBe(0);
  });

  it("SEC-1c a refused call through the guard fails with the refusal text", async () => {
    const { cancel, cancelled } = orderTools();
    const through = callsThroughGuard(createWriteGuard(), [cancel]);
    await expect(through("cancel_order").execute({ order_id: "O-99" }, ctx)).rejects.toThrow(/^Refused: order_id was not returned/);
    expect(cancelled).not.toHaveBeenCalled();
  });
});

describe("SEC-1 read side: the repeated-read note reaches the model as the note", () => {
  it("SEC-1r a read tool with a projection: the 3rd identical call shows the note, not a projected value", async () => {
    const bal = { name: "bal", description: "Balance", inputSchema: INPUT_SCHEMA, mutating: false,
      annotations: { ...NEVER_ASK, readOnly: true }, execute: () => ({ balance: 120 }),
      projectResultForModel: (v: JsonValue) => ({ balance: (v as { balance?: JsonValue } | null)?.balance ?? 0 }) } as ToolDefinition;
    const { result, requests } = await run(AUTO, [bal], [call("c1", "bal", {}), call("c2", "bal", {}), call("c3", "bal", {}), { content: "done" }]);
    const texts = toolTexts(requests);
    expect(texts.slice(0, 2)).toEqual([JSON.stringify({ balance: 120 }), JSON.stringify({ balance: 120 })]);
    expect(texts[2]).toContain("Note: this identical read was repeated 3 times in a row");
    expect(texts[2]).not.toContain('"balance":0');
    expect(result.writeGuard?.repeatedReadBreaks).toBe(1);
    expect(result.toolFailures).toBe(1);
  });
});

describe("BEH-2: society and verified-society results carry writeGuard when opted in", () => {
  it("BEH-2a a flat society result has writeGuard when writeGuard: true, summed over its members", async () => {
    const result = await createHarnessAgent({ profile: { ...leanProfile(), id: "society-wg", society: { maxConcurrentSubtasks: 1 }, writeGuard: true }, model: "echo", sandboxKind: "local" })
      .runTask({ taskId: "society-wg", goal: "Say hello." });
    expect(result.writeGuard).toBeDefined();
    expect(result.writeGuard).toMatchObject({ writeGuardEvaluations: 0, provenanceRefusals: 0, confirmRefusals: 0, repeatedReadBreaks: 0, events: [] });
  });

  it("BEH-2b a verified-society result has writeGuard when writeGuard: true", async () => {
    const result = await createHarnessAgent({ profile: { ...leanProfile(), society: { mode: "verified", verifiedMaxDepth: 1 }, writeGuard: true }, model: "echo", sandboxKind: "local" })
      .runTask({ taskId: "verified-wg", goal: "An open-ended goal." });
    expect(result.writeGuard).toBeDefined();
    expect(result.writeGuard?.writeGuardEvaluations).toBe(0);
  });

  it("BEH-2c with writeGuard absent or false neither society result has the key", async () => {
    const flatDefault = await createHarnessAgent({ profile: { ...leanProfile(), id: "society-wg", society: { maxConcurrentSubtasks: 1 } }, model: "echo", sandboxKind: "local" })
      .runTask({ taskId: "society-wg-default", goal: "Say hello." });
    const flat = await createHarnessAgent({ profile: { ...leanProfile(), id: "society-wg", society: { maxConcurrentSubtasks: 1 }, writeGuard: false }, model: "echo", sandboxKind: "local" })
      .runTask({ taskId: "society-wg-off", goal: "Say hello." });
    const verifiedDefault = await createHarnessAgent({ profile: { ...leanProfile(), society: { mode: "verified", verifiedMaxDepth: 1 } }, model: "echo", sandboxKind: "local" })
      .runTask({ taskId: "verified-wg-default", goal: "An open-ended goal." });
    const verified = await createHarnessAgent({ profile: { ...leanProfile(), society: { mode: "verified", verifiedMaxDepth: 1 }, writeGuard: false }, model: "echo", sandboxKind: "local" })
      .runTask({ taskId: "verified-wg-off", goal: "An open-ended goal." });
    expect("writeGuard" in flatDefault).toBe(false);
    expect("writeGuard" in flat).toBe(false);
    expect("writeGuard" in verifiedDefault).toBe(false);
    expect("writeGuard" in verified).toBe(false);
  });

  it("BEH-2d mergeWriteGuardReports sums the counters and lists the events in order", () => {
    const a: WriteGuardReport = { writeGuardEvaluations: 2, provenanceRefusals: 1, confirmRefusals: 0, repeatedReadBreaks: 0,
      events: [{ tool: "t", arg: "id", reason: "id_not_from_lookup" }] };
    const b: WriteGuardReport = { writeGuardEvaluations: 1, provenanceRefusals: 0, confirmRefusals: 1, repeatedReadBreaks: 3,
      events: [{ tool: "u", arg: null, reason: "no_confirmation" }] };
    expect(mergeWriteGuardReports([a, b])).toEqual({ writeGuardEvaluations: 3, provenanceRefusals: 1, confirmRefusals: 1, repeatedReadBreaks: 3,
      events: [{ tool: "t", arg: "id", reason: "id_not_from_lookup" }, { tool: "u", arg: null, reason: "no_confirmation" }] });
    expect(mergeWriteGuardReports([])).toEqual({ writeGuardEvaluations: 0, provenanceRefusals: 0, confirmRefusals: 0, repeatedReadBreaks: 0, events: [] });
  });
});

class PrivateRiskTool {
  #risk = { risk: "high" } as const;
  readonly name = "update_record";
  readonly description = "Update a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly inner = vi.fn(() => "updated");
  execute(input: JsonObject): JsonValue { return this.inner(input) as JsonValue; }
  get annotations() { return this.#risk; }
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

class PrivateProjectedTool {
  #hidden = "H-7";
  readonly name = "read_record";
  readonly description = "Read a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly inner = vi.fn();
  execute(): JsonValue { const hidden = this.#hidden; this.inner(); return { kept: "visible", hidden }; }
  projectResultForModel(_output: JsonValue): JsonValue { return { kept: this.#hidden === "" ? "" : "visible" }; }
}

class PrivateMutatingTool {
  #meta = { mutating: true } as const;
  readonly name = "update_record";
  readonly description = "Update a record";
  readonly inputSchema = INPUT_SCHEMA;
  readonly idParams = ["record_id"];
  readonly inner = vi.fn(() => "updated");
  execute(input: JsonObject): JsonValue { return this.inner(input) as JsonValue; }
  get annotations() { return { ...this.#meta, ...NEVER_ASK }; }
}

describe("DOC-1: class tools that read #private fields work with the guard at its default", () => {
  const updateCalls = [call("c1", "update_record", { record_id: "R-1" }), { content: "done" }];

  it("DOC-1a an annotations getter reading a #private field: the run reaches the model, as with the guard off", async () => {
    for (const profile of [AUTO, AUTO_OFF]) {
      const tool = new PrivateRiskTool();
      const { result, requests } = await run(profile, [tool as unknown as ToolDefinition], updateCalls);
      expect(requests.length).toBeGreaterThan(0);
      expect(result.error ?? "").not.toContain("private member");
      expect(result.status).toBe("completed");
    }
  });

  it("DOC-1b the same tool under deny-high is denied by its #private annotations, as with the guard off", async () => {
    for (const profile of [DENY, DENY_OFF]) {
      const tool = new PrivateApprovalTool();
      const { result } = await run(profile, [tool as unknown as ToolDefinition], updateCalls);
      expect(tool.inner).not.toHaveBeenCalled();
      expect(((result.transcriptRef as { messages?: readonly Message[] } | undefined)?.messages ?? [])
        .filter((m) => m.role === "tool").map(textOf).join("\n")).toContain(`profile ${profile.id} denies risk-gated tools (update_record)`);
    }
  });

  it("DOC-1c a projectResultForModel reading a #private field projects, as with the guard off", async () => {
    const seen: string[] = [];
    for (const profile of [AUTO, AUTO_OFF, AUTO_K]) {
      const tool = new PrivateProjectedTool();
      const { requests } = await run(profile, [tool as unknown as ToolDefinition], [call("c1", "read_record", {}), { content: "done" }]);
      expect(tool.inner).toHaveBeenCalledTimes(1);
      seen.push(toolTexts(requests).join("\n"));
    }
    expect(seen[0]).toBe(JSON.stringify({ kept: "visible" }));
    expect(seen).toEqual([seen[0], seen[0], seen[0]]);
  });

  it("DOC-1d a class tool whose guard fields sit behind a #private getter is still guarded", async () => {
    const tool = new PrivateMutatingTool();
    const { result, requests } = await run(AUTO, [tool as unknown as ToolDefinition], updateCalls);
    expect(tool.inner).not.toHaveBeenCalled();
    expect(toolTexts(requests).join("\n")).toContain("Refused: record_id was not returned");
    expect(result.writeGuard?.provenanceRefusals).toBe(1);
  });

  it("DOC-1e a guarded class tool keeps its getters and methods on the original instance, with no getter run while building the guard", async () => {
    let reads = 0;
    const receivers: unknown[] = [];
    class Counting {
      #a = NEVER_ASK;
      readonly name = "read_record";
      readonly description = "Read";
      readonly inputSchema = INPUT_SCHEMA;
      execute(): JsonValue { receivers.push(this); return this.#a === NEVER_ASK ? "ok" : "lost"; }
      get annotations() { reads += 1; return this.#a; }
      projectResultForModel(output: JsonValue): JsonValue { return { saw: this.#a === NEVER_ASK, output }; }
    }
    const original = new Counting();
    const before = Object.getOwnPropertyDescriptors(original);
    const guard = createWriteGuard();
    guard.middleware("agent", [original as unknown as ToolDefinition]);
    expect(reads).toBe(0);
    const through = callsThroughGuard(guard, [original as unknown as ToolDefinition]);
    await expect(through("read_record").execute({}, ctx)).resolves.toBe("ok");
    expect(receivers).toEqual([original]);
    expect(Object.getOwnPropertyDescriptors(original)).toEqual(before);
    expect(Object.getPrototypeOf(original)).toBe(Counting.prototype);
    expect(original.annotations).toBe(NEVER_ASK);
    expect(original.projectResultForModel("x")).toEqual({ saw: true, output: "x" });
  });

  it("DOC-1f a plain tool without guard fields is unaffected: same own fields and values, and its own execute runs", async () => {
    const execute = vi.fn(function (this: unknown): JsonValue { return "x"; });
    const plain = Object.freeze({ name: "p", description: "p", inputSchema: INPUT_SCHEMA, annotations: NEVER_ASK, execute }) as ToolDefinition;
    const keys = Object.keys(plain);
    const before = Object.getOwnPropertyDescriptors(plain);
    const through = callsThroughGuard(createWriteGuard(), [plain]);
    await expect(through("p").execute({}, ctx)).resolves.toBe("x");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.contexts[0]).toBe(plain);
    expect(Object.keys(plain)).toEqual(keys);
    expect(Object.getOwnPropertyDescriptors(plain)).toEqual(before);
    expect(Object.getPrototypeOf(plain)).toBe(Object.prototype);
    expect(Object.isFrozen(plain)).toBe(true);
    expect(plain.annotations).toBe(NEVER_ASK);
  });
});
