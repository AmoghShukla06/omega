import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, readBitemporalEnvelope } from "@omega/memory";
import { OmegaRuntime, type RuntimePendingToolTurn } from "./runtime.js";
import { createOmega, jsonObjectOutput } from "./framework.js";
import { ToolRegistry } from "./tools.js";
import { createSocietyCriterionReceipt } from "./society-criterion-receipt.js";
import { ProviderRegistry } from "./models.js";
import { InMemoryTraceSink } from "./tracing.js";
import { omegaAgentSpecSchema } from "./schema.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

const USER_TIME = "2026-11-01T12:00:00.000Z";
const ANSWER_TIME = "2026-11-01T12:00:05.000Z";
const CHECKPOINT_TIME = "2026-11-01T12:00:08.000Z";
const STORED_TIME = "2026-11-01T12:00:18.000Z";
type Policy = NonNullable<AgentSpec["memory"]> & { readonly sourceTimestamps?: boolean };
const policy = (): Policy => ({ enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true });
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function capture(memoryPolicy: Policy, options: { file?: boolean; envelope?: boolean; facts?: boolean; guardrail?: boolean; observer?: boolean; dualProcess?: boolean; middleware?: "observe" | "replace" | "replace-observe" | "restore-original" } = {}) {
  vi.restoreAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(USER_TIME));
  const now = vi.spyOn(Date, "now");
  let ids = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`);
  vi.spyOn(performance, "now").mockReturnValue(100);
  let file: string | undefined;
  if (options.file) {
    const root = path.resolve(import.meta.dirname, "../../../.omega/task-2729/fixtures");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "off-"));
    directories.push(directory);
    file = path.join(directory, "memory.json");
  }
  const storeOptions = { embedder: null, selector: null, lexical: null, graph: false, sourceTimeEnvelope: options.envelope === true };
  const store = file === undefined ? new InMemoryMemoryStore(storeOptions) : new FileMemoryStore(file, { ...storeOptions, encryption: false });
  // Persistence is deliberately later than both production and the awaited turn checkpoint.
  const put = store.put.bind(store);
  vi.spyOn(store, "put").mockImplementation(async (record) => {
    vi.setSystemTime(new Date(STORED_TIME));
    return put(record);
  });
  const prompts: ModelRequest["messages"][] = [];
  const provider: ModelProvider = {
    id: "source-time-model", supports: ["text"],
    async generate(request) {
      prompts.push(request.messages);
      await Promise.resolve();
      vi.setSystemTime(new Date(ANSWER_TIME));
      return { content: "Noted." };
    }
  };
  const agent: AgentSpec = {
    id: "source-time-agent", name: "Source Time", instructions: "Take notes.",
    model: provider.id, sandbox: { mode: "none" }, memory: memoryPolicy,
    ...(options.guardrail ? { guardrails: [{ id: "output", description: "Fixture", severity: "block" as const }] } : {})
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), memory: store, trace,
    ...(options.facts ? { conversationFactWriter: async () => ({ facts: [] }) } : {}),
    ...(options.dualProcess ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low" as const }),
      fast: async () => { vi.setSystemTime(new Date(ANSWER_TIME)); return { content: "Noted." }; },
      slow: async () => { throw new Error("Unexpected slow call"); }
    } } : {}),
    ...(options.middleware ? { middleware: [
      // afterModel runs in reverse order: replacement, optional restoration, slow observer.
      ...(options.middleware === "replace-observe" || options.middleware === "restore-original" ? [
        { name: "slow-observer", afterModel: async () => {
          vi.setSystemTime(new Date("2026-11-01T12:00:11.000Z"));
        } }
      ] : []),
      ...(options.middleware === "restore-original" ? [
        { name: "restore", afterModel: async () => {
          vi.setSystemTime(new Date("2026-11-01T12:00:09.000Z"));
          return { content: "Noted." };
        } }
      ] : []),
      { name: "fixture", afterModel: async () => {
        vi.setSystemTime(new Date("2026-11-01T12:00:07.000Z"));
        return options.middleware === "observe" ? undefined : { content: "Replaced." };
      } }
    ] } : {}),
    ...(options.guardrail ? { guardrailChecks: [{ id: "output", stages: ["output" as const], check: async () => {
      vi.setSystemTime(new Date("2026-11-01T12:00:09.000Z"));
      return { action: "redact" as const, text: "Sanitized answer." };
    } }] } : {})
  });
  const output = await runtime.run(agent, { input: "My seat is 14C.", sessionId: "source-time-session" }, {
    onTurnCommitted: async () => { vi.setSystemTime(new Date(CHECKPOINT_TIME)); },
    ...(options.observer ? { onModelResponse: async () => { vi.setSystemTime(new Date("2026-11-01T12:00:06.000Z")); } } : {})
  });
  const records = await store.list();
  const operations = await store.listOperations();
  return {
    output, records, operations, prompts,
    bytes: file === undefined ? JSON.stringify({ records, operations }) : await readFile(file, "utf8"),
    traceBytes: JSON.stringify(trace.events), nowCalls: now.mock.calls.length
  };
}

async function captureResumedUser(mode: "saved" | "off" | "legacy" | "accessor" | "inherited" | "invalid", facts: boolean) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(USER_TIME));
  const provider: ModelProvider = { id: "resume-user", supports: ["text"], async generate() {
    vi.setSystemTime(new Date(ANSWER_TIME));
    return { content: "Original preamble.", toolCalls: [{ id: "call", name: "inspect", arguments: {} }] };
  } };
  const tools = new ToolRegistry().register({ name: "inspect", description: "Fixture", inputSchema: {},
    annotations: { approval: { mode: "always" } }, execute() { throw new Error("Fixture failure"); } });
  const agent: AgentSpec = { id: "resume-user", name: "Resume", model: provider.id, instructions: "Inspect", tools: ["inspect"],
    reliabilityPolicy: { default: "fail_fast" }, sandbox: { mode: "none" }, memory: { ...policy(), sourceTimestamps: mode !== "off" } };
  const makeRuntime = (resuming: boolean) => new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools,
    memory: new InMemoryMemoryStore({ embedder: null, selector: null, lexical: null, graph: false, sourceTimeEnvelope: true }),
    ...(facts ? { conversationFactWriter: async () => ({ facts: [] }) } : {}),
    approveTool: () => { if (!resuming) throw new Error("PAUSE"); return { approved: true }; }
  });
  let pending: RuntimePendingToolTurn | undefined;
  await expect(makeRuntime(false).run(agent, { input: "Inspect", sessionId: "resume-user-session" }, {
    onToolApprovalPending: (checkpoint) => { pending = JSON.parse(JSON.stringify(checkpoint)) as RuntimePendingToolTurn; }
  })).rejects.toThrow("PAUSE");
  expect(pending).toBeDefined();
  const metadata = pending!.messages.at(-1)!.metadata ?? {};
  const key = "omegaMemoryInputAcceptedAtMs";
  const getter = vi.fn(() => { throw new Error("checkpoint source time getter must not run"); });
  if (mode !== "saved" && mode !== "off") delete metadata[key];
  if (mode === "accessor") Object.defineProperty(metadata, key, { get: getter });
  if (mode === "inherited") Object.setPrototypeOf(metadata, { [key]: Date.parse(USER_TIME) });
  if (mode === "invalid") metadata[key] = "not a timestamp";
  vi.setSystemTime(new Date(STORED_TIME));
  const output = await makeRuntime(true).run({ ...agent, memory: { ...policy(), sourceTimestamps: true } },
    { input: "Inspect", sessionId: "resume-user-session" }, { pendingToolTurn: pending! });
  expect(getter).not.toHaveBeenCalled();
  return { output, metadata };
}

function offPolicy(mode: string, base: Policy = policy()) {
  const memory = base;
  const getter = vi.fn(() => { throw new Error("sourceTimestamps getter must not run"); });
  if (mode === "false") Object.defineProperty(memory, "sourceTimestamps", { value: false, enumerable: true });
  if (mode === "inherited") Object.setPrototypeOf(memory, { sourceTimestamps: true });
  if (mode === "accessor") Object.defineProperty(memory, "sourceTimestamps", { get: getter, enumerable: true });
  if (mode === "inherited-accessor") Object.setPrototypeOf(memory, Object.defineProperty({}, "sourceTimestamps", { get: getter }));
  if (mode === "truthy") Object.defineProperty(memory, "sourceTimestamps", { value: "true", enumerable: true });
  return { memory, getter };
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

describe("runtime automatic memory source time", () => {
  it("ON_USER_WRITE_CARRIES_SOURCE_TIME", async () => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true });
    expect(output.memoriesWritten[0]).toMatchObject({
      content: "My seat is 14C.", scope: "session", tags: ["conversation"], importance: 0.3,
      createdAt: STORED_TIME, metadata: { runId: output.id, source: { timestamp: USER_TIME } }
    });
  });

  it("ON_ASSISTANT_WRITE_CARRIES_SOURCE_TIME", async () => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true });
    expect(output.memoriesWritten[1]).toMatchObject({
      content: "Noted.", scope: "session", tags: ["conversation"], importance: 0.3,
      createdAt: STORED_TIME, metadata: { runId: output.id, source: { timestamp: ANSWER_TIME } }
    });
  });

  it("ON_WITH_STORE_SOURCE_TIME_ENVELOPE", async () => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true }, { envelope: true });
    expect(output.memoriesWritten.map((record) => readBitemporalEnvelope(record.metadata))).toEqual([
      expect.objectContaining({ validFrom: USER_TIME, recordedAt: STORED_TIME, coverage: "asserted" }),
      expect.objectContaining({ validFrom: ANSWER_TIME, recordedAt: STORED_TIME, coverage: "asserted" })
    ]);
  });

  it("ON_NON_ENUMERABLE_OWN_TRUE", async () => {
    const memory = policy();
    Object.defineProperty(memory, "sourceTimestamps", { value: true });
    const { output } = await capture(memory);
    expect(output.memoriesWritten.map((record) => record.metadata?.source)).toEqual([
      { timestamp: USER_TIME }, { timestamp: ANSWER_TIME }
    ]);
  });

  it("ON_CONVERSATION_FACT_PROVENANCE_PRESERVES_SOURCE_TIMES", async () => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true }, { facts: true });
    expect(output.memoriesWritten.map((record) => record.metadata?.source)).toEqual([
      expect.objectContaining({ role: "user", timestamp: USER_TIME, conversationId: "source-time-session" }),
      expect.objectContaining({ role: "assistant", timestamp: ANSWER_TIME, conversationId: "source-time-session" })
    ]);
  });

  it("ON_GUARDRAIL_REPLACEMENT_HAS_ITS_PRODUCTION_TIME", async () => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true }, { guardrail: true });
    expect(output.memoriesWritten[1]).toMatchObject({
      content: "Sanitized answer.", metadata: { source: { timestamp: "2026-11-01T12:00:09.000Z" } }
    });
  });

  it.each([false, true])("ON_RESPONSE_OBSERVERS_DO_NOT_ADVANCE_TIME: dualProcess=%s", async (dualProcess) => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true }, { observer: true, dualProcess, middleware: "observe" });
    expect(output.memoriesWritten[1]?.metadata?.source).toEqual({ timestamp: ANSWER_TIME });
  });

  it("ON_MIDDLEWARE_REPLACEMENT_UPDATES_TIME", async () => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true }, { observer: true, middleware: "replace" });
    expect(output.memoriesWritten[1]).toMatchObject({ content: "Replaced.", metadata: { source: { timestamp: "2026-11-01T12:00:07.000Z" } } });
  });

  it("ON_EARLY_MIDDLEWARE_REPLACEMENT_PRECEDES_SLOW_UNCHANGED_OBSERVER", async () => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true }, { middleware: "replace-observe", envelope: true });
    expect(output.memoriesWritten[1]).toMatchObject({ content: "Replaced.", metadata: { source: { timestamp: "2026-11-01T12:00:07.000Z" } } });
    expect(readBitemporalEnvelope(output.memoriesWritten[1]?.metadata)?.validFrom).toBe("2026-11-01T12:00:07.000Z");
  });

  it("ON_MIDDLEWARE_ORIGINAL_TEXT_RESTORATION_HAS_ITS_OWN_PRODUCTION_TIME", async () => {
    const { output } = await capture({ ...policy(), sourceTimestamps: true }, { middleware: "restore-original", envelope: true });
    expect(output.memoriesWritten[1]).toMatchObject({ content: "Noted.", metadata: { source: { timestamp: "2026-11-01T12:00:09.000Z" } } });
    expect(readBitemporalEnvelope(output.memoriesWritten[1]?.metadata)?.validFrom).toBe("2026-11-01T12:00:09.000Z");
  });

  it.each([false, true])("ON_RESUMED_USER_PRESERVES_ACCEPTED_INPUT_TIME_AND_ENVELOPE: facts=%s", async (facts) => {
    const { output, metadata } = await captureResumedUser("saved", facts);
    expect(output.memoriesWritten[0]).toMatchObject({ content: "Inspect", metadata: { source: {
      timestamp: USER_TIME, ...(facts ? { role: "user", conversationId: "resume-user-session" } : {})
    } } });
    expect(readBitemporalEnvelope(output.memoriesWritten[0]?.metadata)).toMatchObject({ validFrom: USER_TIME, recordedAt: STORED_TIME });
    expect(Object.getOwnPropertyDescriptor(metadata, "omegaMemoryInputAcceptedAtMs")?.value).toBe(Date.parse(USER_TIME));
  });

  describe.each([false, true])("resumed unknown user source time: facts=%s", (facts) => {
    it.each(["off", "legacy", "accessor", "inherited", "invalid"] as const)("ON_RESUMED_USER_OMITS_UNKNOWN_TIME_AND_ENVELOPE: %s", async (mode) => {
      const { output, metadata } = await captureResumedUser(mode, facts);
      expect(output.memoriesWritten[0]).toMatchObject({ content: "Inspect" });
      expect(output.memoriesWritten[0]?.metadata?.source).toBeUndefined();
      expect(readBitemporalEnvelope(output.memoriesWritten[0]?.metadata)).toBeUndefined();
      if (mode === "off") expect(Object.hasOwn(metadata, "omegaMemoryInputAcceptedAtMs")).toBe(false);
    });
  });

  it.each(["first", "named", "custom"] as const)("ON_TOOL_SELECTION_PRODUCTION_PRECEDES_CHECKPOINT: %s", async (selection) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(USER_TIME));
    const secondTime = "2026-11-01T12:00:06.000Z";
    const customTime = "2026-11-01T12:00:10.000Z";
    const provider: ModelProvider = { id: "tools", supports: ["text"], async generate() {
      return { content: "Working.", toolCalls: ["first", "second"].map((name) => ({ id: name, name, arguments: {} })) };
    } };
    const tools = new ToolRegistry();
    for (const name of ["first", "second"]) tools.register({ name, description: "Fixture", inputSchema: {}, execute() {
      vi.setSystemTime(new Date(name === "first" ? ANSWER_TIME : secondTime));
      return `${name} answer`;
    } });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools,
      memory: new InMemoryMemoryStore({ embedder: null, selector: null, lexical: null, graph: false }) });
    const output = await runtime.run({ id: "tools", name: "Tools", instructions: "Use tools", model: provider.id,
      tools: ["first", "second"], sandbox: { mode: "none" }, memory: { ...policy(), sourceTimestamps: true },
      toolUseBehavior: selection === "first" ? "stop_on_first_tool" : selection === "named" ? { stopAtTools: ["second"] } : async () => {
        vi.setSystemTime(new Date(customTime)); return { isFinalOutput: true, finalOutput: "custom answer" };
      }
    }, { input: "Go" }, {
      onToolExecutionSettled: async () => { vi.setSystemTime(new Date("2026-11-01T12:00:07.000Z")); },
      onToolResult: async () => { vi.setSystemTime(new Date("2026-11-01T12:00:07.500Z")); },
      onTurnCommitted: async () => { vi.setSystemTime(new Date(CHECKPOINT_TIME)); }
    });
    expect(output.content).toBe(`${selection === "named" ? "second" : selection} answer`);
    expect(output.memoriesWritten[1]?.metadata?.source).toEqual({ timestamp: selection === "first" ? ANSWER_TIME : selection === "named" ? secondTime : customTime });
  });

  it.each(["non-enumerable", "accessor"])("RUN_JSON_REPAIR_PRESERVES_OWN_DATA_CONTRACT: %s", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(USER_TIME));
    const memory = policy();
    const getter = vi.fn(() => { throw new Error("sourceTimestamps getter must not run"); });
    Object.defineProperty(memory, "sourceTimestamps", mode === "non-enumerable" ? { value: true } : { enumerable: true, get: getter });
    let calls = 0;
    const provider: ModelProvider = { id: "repair", supports: ["text"], async generate() {
      vi.setSystemTime(new Date(ANSWER_TIME));
      return { content: ++calls === 1 ? "not JSON" : '{"ok":true}' };
    } };
    const app = createOmega({ providers: [provider],
      memory: new InMemoryMemoryStore({ embedder: null, selector: null, lexical: null, graph: false }),
      agents: [{ id: "repair", name: "Repair", instructions: "Answer JSON", model: provider.id, memory, sandbox: { mode: "none" } }]
    });
    const result = await app.runJson("Go", { output: jsonObjectOutput({ ok: "boolean" }) });
    expect(result.repairs).toBe(1);
    expect(result.run.memoriesWritten).toHaveLength(1);
    expect(result.run.memoriesWritten[0]?.metadata?.source).toEqual({ timestamp: ANSWER_TIME }); // W-ON-1: an accessor is ignored unread, so the default (ON) applies
    expect(getter).not.toHaveBeenCalled();
  });

  it.each([true, false])("ON_RESUMED_RESPONSE_PRESERVES_KNOWN_TIME_OR_OMITS_UNKNOWN: saved=%s", async (saveTime) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(USER_TIME));
    let calls = 0;
    const provider: ModelProvider = { id: "resume", supports: ["text"], async generate() {
      calls++;
      vi.setSystemTime(new Date(ANSWER_TIME));
      return { content: "Original preamble.", toolCalls: [{ id: "call", name: "inspect", arguments: {} }] };
    } };
    const tools = new ToolRegistry().register({ name: "inspect", description: "Fixture", inputSchema: {},
      annotations: { approval: { mode: "always" } }, execute() { throw new Error("Fixture failure"); } });
    const agent: AgentSpec = { id: "resume", name: "Resume", model: provider.id, instructions: "Inspect", tools: ["inspect"],
      reliabilityPolicy: { default: "fail_fast" }, sandbox: { mode: "none" }, memory: { ...policy(), sourceTimestamps: saveTime } };
    const makeRuntime = (resuming: boolean) => new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools,
      memory: new InMemoryMemoryStore({ embedder: null, selector: null, lexical: null, graph: false, sourceTimeEnvelope: true }),
      approveTool: () => { if (!resuming) throw new Error("PAUSE"); return { approved: true }; }
    });
    let pending: RuntimePendingToolTurn | undefined;
    await expect(makeRuntime(false).run(agent, { input: "Inspect" }, {
      onToolApprovalPending: (checkpoint) => { pending = JSON.parse(JSON.stringify(checkpoint)) as RuntimePendingToolTurn; }
    })).rejects.toThrow("PAUSE");
    expect(pending).toBeDefined();
    vi.setSystemTime(new Date(STORED_TIME));
    const output = await makeRuntime(true).run({ ...agent, memory: { ...policy(), sourceTimestamps: true } }, { input: "Inspect" }, { pendingToolTurn: pending! });
    expect(calls).toBe(1);
    expect(output.content).toBe("Original preamble.");
    expect(output.memoriesWritten[1]?.metadata?.source).toEqual(saveTime ? { timestamp: ANSWER_TIME } : undefined);
    expect(readBitemporalEnvelope(output.memoriesWritten[1]?.metadata)?.validFrom).toBe(saveTime ? ANSWER_TIME : undefined);
  });

  it("ON_QUALIFICATION_USES_PRODUCTION_TIME_BEFORE_STREAM_RELEASE", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(USER_TIME));
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, lexical: null, graph: false });
    const put = store.put.bind(store);
    vi.spyOn(store, "put").mockImplementation(async (record) => {
      vi.setSystemTime(new Date(STORED_TIME));
      return put(record);
    });
    const receipt = createSocietyCriterionReceipt({ status: "unverified", societyId: "society", subtaskId: "task", assignee: "member", attempt: 1,
      successCriterion: "Checked", artifact: "Unchecked", evidence: [], reason: "Not verified" });
    const provider: ModelProvider = { id: "qualify", supports: ["text"], async generate() {
      vi.setSystemTime(new Date(ANSWER_TIME)); return { content: "The team confirmed." };
    } };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), memory: store,
      guardrailChecks: [{ id: "pass", stages: ["output"], check: () => ({ action: "pass" }) }] });
    const released: string[] = [];
    const output = await runtime.run({ id: "qualify", name: "Qualify", model: provider.id, instructions: "Answer", sandbox: { mode: "none" },
      memory: { ...policy(), sourceTimestamps: true }, guardrails: [{ id: "pass", description: "Fixture", severity: "block" }]
    }, { input: "Report", history: [{ role: "tool", name: "delegate_to_society", toolCallId: "delegation",
      content: JSON.stringify({ criterionVerificationReceipts: [receipt] }) }] }, {
      onModelStreamEvent: async (event) => {
        if (event.kind === "model.stream.delta" && event.content) released.push(event.content);
        vi.setSystemTime(new Date("2026-11-01T12:00:22.000Z"));
      }
    });
    expect(output.content).toContain("Verification notice");
    expect(released.join("")).toBe(output.content);
    expect(output.memoriesWritten[1]).toMatchObject({ content: output.content, metadata: { source: { timestamp: STORED_TIME } } });
  });

  it("ON_PUBLIC_SCHEMA_ALLOWS_SOURCE_TIMESTAMPS", async () => {
    const schema = JSON.parse(await readFile(new URL("../../../schemas/agent-spec.schema.json", import.meta.url), "utf8"));
    for (const document of [omegaAgentSpecSchema, schema]) {
      expect(document.$defs.MemoryPolicy.properties).toHaveProperty("sourceTimestamps", { type: "boolean", default: true });
    }
  });

  // Both arms pin an explicit `retrieval` policy, so the bytes stay those of the unmodified runtime under any recall default.
  // It carries an own `echoDemotion: false`: echo demotion is on by default and makes the runtime add `metadata.turnRole`
  // to each automatic conversation record (.changeset/memory-echo-demotion.md:6, :8), which the unmodified runtime does not write.
  // They also pin `workingMemory: false`: a session-scoped policy otherwise gets the default working-memory block and
  // its `update_working_memory` tool, which adds a tool to the model request and changes the trace bytes.
  const explicitRecall = (): Policy => ({ ...policy(), retrieval: { echoDemotion: false }, workingMemory: false });
  // W-ON-1: only an own data false is OFF now; the other modes are ON (see the next test).
  it.each(["false"])(
    "OFF_BYTE_IDENTICAL: %s", async (mode) => {
      // W-ON-1: the unmodified-runtime baseline needs sourceTimestamps pinned OFF now that the default is ON.
      const baseline = await capture({ ...explicitRecall(), sourceTimestamps: false }, { file: true });
      const { memory, getter } = offPolicy(mode, explicitRecall());
      const actual = await capture(memory, { file: true });
      expect(actual).toEqual(baseline);
      expect(actual.bytes).toBe(baseline.bytes);
      expect(actual.traceBytes).toBe(baseline.traceBytes);
      expect(getter).not.toHaveBeenCalled();
      expect(actual.output.memoriesWritten.map((record) => record.metadata)).toEqual([
        { runId: actual.output.id }, { runId: actual.output.id }
      ]);
      // Pinned against the unmodified runtime in the RED commit, not just another OFF run.
      // ki6: one Date.now read fewer than the unmodified runtime (8): the run's recall now reads the run's one clock; stored and trace bytes are unchanged.
      // The first automatic sweep of a file store claims its interval under the file lock (the stamp lives in the store), which reads the clock twice more: 9,
      // and automaticConversationWriteHeld now reads Date.now() once per automatic conversation write (user + assistant): 11.
      expect({ stored: digest(actual.bytes), trace: digest(actual.traceBytes), nowCalls: actual.nowCalls }).toEqual({
        stored: "ee2e0a585e0785531d6ba87e6d63f1732ae9dbd12e6db9698ffe5d6e50e7b53b",
        trace: "374e6492305c5342f281210fdb9ee5e2d4b6644ae12a61c41dd41d1334dd60ce", nowCalls: 11
      });
    }
  );

  it("ON_BY_DEFAULT_BYTE_IDENTICAL: omitted, inherited, accessor and truthy values match an explicit true under the RTL2 recall default", async () => {
    const baseline = await capture({ ...policy(), sourceTimestamps: true }, { file: true });
    expect(baseline.traceBytes).toContain('"mode":"hybrid"');
    for (const mode of ["omitted", "inherited", "accessor", "inherited-accessor", "truthy"]) {
      const { memory, getter } = offPolicy(mode);
      const actual = await capture(memory, { file: true });
      expect(actual.bytes, mode).toBe(baseline.bytes);
      expect(actual.traceBytes, mode).toBe(baseline.traceBytes);
      expect(actual.nowCalls, mode).toBe(baseline.nowCalls);
      expect(getter).not.toHaveBeenCalled();
    }
  });
});

describe("W-ON-1 sourceTimestamps defaults ON", () => {
  it("ABSENT_STAMPS_AND_OWN_FALSE_DOES_NOT", async () => {
    const stamped = await capture(policy());
    expect(stamped.output.memoriesWritten.map((record) => record.metadata?.source)).toEqual([{ timestamp: USER_TIME }, { timestamp: ANSWER_TIME }]);
    const off = await capture(offPolicy("false").memory);
    expect(off.output.memoriesWritten.map((record) => record.metadata?.source)).toEqual([undefined, undefined]);
  });
});
