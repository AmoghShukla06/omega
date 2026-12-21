import { describe, expect, it } from "vitest";
import { OmegaRuntime, type RuntimePendingToolTurn } from "./runtime.js";
import { ToolSuspension, suspendableTool } from "./tool-suspension.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type {
  AgentSpec,
  JsonObject,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  OmegaDurableTaskJournalEntry,
  OmegaDurableTaskJournalStore,
} from "./index.js";

function scripted(
  responses: readonly ModelResponse[],
): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "test-model",
    supports: ["text", "image"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    },
  };
}

function createMemoryJournal(): OmegaDurableTaskJournalStore & {
  readonly entries: Map<string, OmegaDurableTaskJournalEntry>;
} {
  const entries = new Map<string, OmegaDurableTaskJournalEntry>();
  return {
    entries,
    async get(idempotencyKey: string) {
      return entries.get(idempotencyKey);
    },
    async save(entry: OmegaDurableTaskJournalEntry) {
      entries.set(entry.idempotencyKey, entry);
    },
  };
}

describe("runtime lifecycle, journal retry, and repeat-guard hardening", () => {
  it("does not fire onToolExecutionStarted or onToolExecutionSettled when wrapToolCall short-circuits without calling next", async () => {
    const executed: string[] = [];
    const lifecycle: string[] = [];
    const provider = scripted([
      { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: { key: "a" } }] },
      { content: "done" },
    ]);
    const tool = defineTool({
      name: "lookup",
      description: "Look up a key.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
      async execute(input: JsonObject) {
        executed.push(String(input["key"]));
        return { value: "real" };
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool),
      trace: new InMemoryTraceSink(),
      middleware: [
        {
          name: "short-circuit-cache",
          wrapToolCall: async (call) => ({
            id: call.id,
            name: call.name,
            ok: true,
            content: { value: "cached" },
          }),
        },
      ],
    });
    const agent: AgentSpec = {
      id: "a1",
      name: "A1",
      instructions: "Help.",
      model: "test-model",
      tools: ["lookup"],
      sandbox: { mode: "none" },
    };
    const result = await runtime.run(
      agent,
      { input: "look up a" },
      {
        onToolExecutionStarted: () => {
          lifecycle.push("started");
        },
        onToolExecutionSettled: () => {
          lifecycle.push("settled");
        },
      },
    );
    expect(result.content).toBe("done");
    expect(executed).toEqual([]);
    expect(lifecycle).toEqual([]);
  });

  it("fires onToolExecutionStarted and onToolExecutionSettled when wrapToolCall delegates to next", async () => {
    const executed: string[] = [];
    const lifecycle: string[] = [];
    const provider = scripted([
      { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: { key: "a" } }] },
      { content: "done" },
    ]);
    const tool = defineTool({
      name: "lookup",
      description: "Look up a key.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
      async execute(input: JsonObject) {
        executed.push(String(input["key"]));
        return { value: "real" };
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool),
      trace: new InMemoryTraceSink(),
      middleware: [
        {
          name: "passthrough",
          wrapToolCall: async (_call, next) => next(),
        },
      ],
    });
    const agent: AgentSpec = {
      id: "a1",
      name: "A1",
      instructions: "Help.",
      model: "test-model",
      tools: ["lookup"],
      sandbox: { mode: "none" },
    };
    const result = await runtime.run(
      agent,
      { input: "look up a" },
      {
        onToolExecutionStarted: () => {
          lifecycle.push("started");
        },
        onToolExecutionSettled: () => {
          lifecycle.push("settled");
        },
      },
    );
    expect(result.content).toBe("done");
    expect(executed).toEqual(["a"]);
    expect(lifecycle).toEqual(["started", "settled"]);
  });

  it("marks a journal step failed and retryable when wrapToolCall throws before calling next, but stays indeterminate if failure occurs after next", async () => {
    const journal = createMemoryJournal();
    let executed = 0;
    let shouldThrowInWrap = true;
    const makeRuntime = () => {
      const provider = scripted([
        { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
        { content: "done" },
      ]);
      const tool = defineTool({
        name: "mutate",
        description: "Mutate.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        async execute() {
          executed += 1;
          return { ok: true };
        },
      });
      return new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(tool),
        trace: new InMemoryTraceSink(),
        journal: { store: journal, runId: "run-wrap-throw" },
        middleware: [
          {
            name: "flaky-pre-next",
            wrapToolCall: async (_call, next) => {
              if (shouldThrowInWrap) throw new Error("wrapper pre-next boom");
              return next();
            },
          },
        ],
      });
    };
    const agent: AgentSpec = {
      id: "a2",
      name: "A2",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };
    await expect(makeRuntime().run(agent, { input: "go" })).rejects.toThrow(
      "wrapper pre-next boom",
    );
    expect(executed).toBe(0);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("failed");
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBe(true);
    expect(saved?.metadata?.effect).toBe("confirmed_no_effect");
    if (saved === undefined) throw new Error("Expected a failed journal entry.");
    const metadataWithoutLegacyFlag = Object.fromEntries(
      Object.entries(saved.metadata ?? {}).filter(([key]) => key !== "wrapToolCallFailedBeforeExecution"),
    );
    journal.entries.set(saved.idempotencyKey, { ...saved, metadata: metadataWithoutLegacyFlag });

    // Resuming retries cleanly because the tool body never ran, using the effect disposition.
    shouldThrowInWrap = false;
    const resumed = await makeRuntime().run(agent, { input: "go" });
    expect(resumed.content).toBe("done");
    expect(executed).toBe(1);
  });

  it("preserves write-repeat suppression across durable resume so a repeated write does not execute twice", async () => {
    const journal = createMemoryJournal();
    let writes = 0;
    const writeTool = defineTool({
      name: "post_note",
      description: "Post a note with an idempotency key.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" }, body: { type: "string" } },
        required: ["key", "body"],
        additionalProperties: false,
      },
      annotations: { repeatPolicy: "reuse-until-mutation", idempotencyKeyArgument: "key" },
      async execute() {
        writes += 1;
        return { posted: true, count: writes };
      },
    });
    const agent: AgentSpec = {
      id: "a3",
      name: "A3",
      instructions: "Help.",
      model: "test-model",
      tools: ["post_note"],
      sandbox: { mode: "none" },
    };

    // First drive: executes write once, then fails on turn 2 before finishing.
    const provider1 = scripted([
      {
        content: "",
        toolCalls: [{ id: "w1", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
      },
      { content: "first-done" },
    ]);
    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider1),
      tools: new ToolRegistry().register(writeTool),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-write-repeat" },
    });
    const out1 = await rt1.run(agent, { input: "post once" });
    expect(out1.content).toBe("first-done");
    expect(writes).toBe(1);

    // Resumed drive with the same journal: replays w1 (same call) and then model asks for the exact same write again as w2.
    const provider2 = scripted([
      {
        content: "",
        toolCalls: [{ id: "w1", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
      },
      {
        content: "",
        toolCalls: [{ id: "w2", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
      },
      { content: "resumed-done" },
    ]);
    const trace2 = new InMemoryTraceSink();
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider2),
      tools: new ToolRegistry().register(writeTool),
      trace: trace2,
      journal: { store: journal, runId: "run-write-repeat" },
    });
    const out2 = await rt2.run(agent, { input: "post once" });
    expect(out2.content).toBe("resumed-done");
    expect(writes).toBe(1);
    expect(trace2.events.some((e) => e.kind === "tool.repeat_suppressed")).toBe(true);
  });

  it("bumps repeatGuardMutationEpoch when a replayed non-readOnly journal step is blocked for unpersisted media", async () => {
    const journal = createMemoryJournal();
    let reads = 0;
    const readTool = defineTool({
      name: "read_state",
      description: "Read state.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true },
      async execute() {
        reads += 1;
        return { version: reads };
      },
    });
    const writeMediaTool = defineTool({
      name: "snap_and_mutate",
      description: "Mutate and return image.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        return {
          __omegaMedia: [{ kind: "image", mimeType: "image/png", base64: "iVBORw0KGgo=" }],
          ok: true,
        };
      },
    });
    const agent: AgentSpec = {
      id: "a4",
      name: "A4",
      instructions: "Help.",
      model: "test-model",
      tools: ["read_state", "snap_and_mutate"],
      sandbox: { mode: "none" },
    };

    // Drive 1: read_state -> snap_and_mutate (persists journal entry with toolResultMediaNotPersisted: true)
    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "r1", name: "read_state", arguments: {} }] },
          { content: "", toolCalls: [{ id: "m1", name: "snap_and_mutate", arguments: {} }] },
          { content: "drive1-done" },
        ]),
      ),
      tools: new ToolRegistry().register(readTool).register(writeMediaTool),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-media-epoch" },
    });
    await rt1.run(agent, { input: "run" });
    expect(reads).toBe(1);

    // Mark the non-readOnly journal entry as having unpersisted media so resume blocks replay on m1.
    for (const [k, entry] of journal.entries.entries()) {
      if (
        entry.input &&
        typeof entry.input === "object" &&
        (entry.input as Record<string, unknown>).name === "snap_and_mutate"
      ) {
        journal.entries.set(k, {
          ...entry,
          metadata: { ...(entry.metadata ?? {}), toolResultMediaNotPersisted: true },
        });
      }
    }

    // Drive 2: read_state (replayed), then snap_and_mutate (blocked for unpersisted media -> MUST bump epoch),
    // then read_state again -> must NOT get a stale repeat receipt!
    const trace2 = new InMemoryTraceSink();
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "r2", name: "read_state", arguments: {} }] },
          { content: "", toolCalls: [{ id: "m1", name: "snap_and_mutate", arguments: {} }] },
          { content: "", toolCalls: [{ id: "r3", name: "read_state", arguments: {} }] },
          { content: "drive2-done" },
        ]),
      ),
      tools: new ToolRegistry().register(readTool).register(writeMediaTool),
      trace: trace2,
      journal: { store: journal, runId: "run-media-epoch" },
    });
    const out2 = await rt2.run(agent, { input: "run" });
    expect(out2.content).toBe("drive2-done");
    expect(trace2.events.some((e) => e.kind === "tool.repeat_suppressed")).toBe(false);
    expect(reads).toBeGreaterThanOrEqual(2);
  });

  it("does not suppress an approved write on a later turn when the earlier turn declined approval under a journal", async () => {
    const journal = createMemoryJournal();
    let writes = 0;
    const writeTool = defineTool({
      name: "post_note",
      description: "Post a note with an idempotency key.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" }, body: { type: "string" } },
        required: ["key", "body"],
        additionalProperties: false,
      },
      annotations: {
        approval: { mode: "always" },
        repeatPolicy: "reuse-until-mutation",
        idempotencyKeyArgument: "key",
      },
      async execute() {
        writes += 1;
        return { posted: true, count: writes };
      },
    });
    const agent: AgentSpec = {
      id: "a5",
      name: "A5",
      instructions: "Help.",
      model: "test-model",
      tools: ["post_note"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          {
            content: "",
            toolCalls: [{ id: "w1", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
          },
          { content: "turn1-declined" },
        ]),
      ),
      tools: new ToolRegistry().register(writeTool),
      trace: new InMemoryTraceSink(),
      approveTool: async () => ({ approved: false, reason: "not yet" }),
      journal: { store: journal, runId: "run-declined-1" },
    });
    const out1 = await rt1.run(agent, { input: "post once" });
    expect(out1.content).toBe("turn1-declined");
    expect(writes).toBe(0);

    const trace2 = new InMemoryTraceSink();
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          {
            content: "",
            toolCalls: [{ id: "w2", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
          },
          { content: "turn2-approved" },
        ]),
      ),
      tools: new ToolRegistry().register(writeTool),
      trace: trace2,
      approveTool: async () => ({ approved: true }),
      journal: { store: journal, runId: "run-declined-2" },
    });
    const out2 = await rt2.run(agent, { input: "post it now", history: out1.messages });
    expect(out2.content).toBe("turn2-approved");
    expect(writes).toBe(1);
    expect(trace2.events.some((e) => e.kind === "tool.repeat_suppressed")).toBe(false);
  });

  it("keeps dedupeIdenticalMutations scoped to the current run even when a journal is configured and prior history is passed", async () => {
    const journal = createMemoryJournal();
    let writes = 0;
    const mutateTool = defineTool({
      name: "append_note",
      description: "Append a note.",
      inputSchema: {
        type: "object",
        properties: { body: { type: "string" } },
        required: ["body"],
        additionalProperties: false,
      },
      annotations: { mutating: true },
      async execute() {
        writes += 1;
        return { appended: writes };
      },
    });
    const agent: AgentSpec = {
      id: "a6",
      name: "A6",
      instructions: "Help.",
      model: "test-model",
      tools: ["append_note"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          {
            content: "",
            toolCalls: [{ id: "m1", name: "append_note", arguments: { body: "milk" } }],
          },
          { content: "turn1-done" },
        ]),
      ),
      tools: new ToolRegistry().register(mutateTool),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-dedupe-1" },
    });
    const out1 = await rt1.run(agent, { input: "add milk" }, { dedupeIdenticalMutations: true });
    expect(writes).toBe(1);

    const trace2 = new InMemoryTraceSink();
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          {
            content: "",
            toolCalls: [{ id: "m2", name: "append_note", arguments: { body: "milk" } }],
          },
          { content: "turn2-done" },
        ]),
      ),
      tools: new ToolRegistry().register(mutateTool),
      trace: trace2,
      journal: { store: journal, runId: "run-dedupe-2" },
    });
    const out2 = await rt2.run(
      agent,
      { input: "add milk again", history: out1.messages },
      { dedupeIdenticalMutations: true },
    );
    expect(out2.content).toBe("turn2-done");
    expect(writes).toBe(2);
    expect(trace2.events.some((e) => e.kind === "tool.repeat_suppressed")).toBe(false);
  });

  it("does not mark a journal step retryable or execute twice when wrapToolCall times out while edited-arguments re-approval is pending", async () => {
    const journal = createMemoryJournal();
    let executed = 0;
    let markEditedApprovalReached!: () => void;
    const editedApprovalReached = new Promise<void>((resolve) => {
      markEditedApprovalReached = resolve;
    });
    let releaseEditedApproval!: () => void;
    const editedApprovalGate = new Promise<void>((resolve) => {
      releaseEditedApproval = resolve;
    });
    let rejectWrapperTimeout!: (error: Error) => void;
    const wrapperTimeoutGate = new Promise<never>((_resolve, reject) => {
      rejectWrapperTimeout = reject;
    });
    const makeTool = () =>
      defineTool({
        name: "mutate",
        description: "Mutate.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        async execute() {
          executed += 1;
          return { ok: true };
        },
      });
    const agent: AgentSpec = {
      id: "a-race-approval",
      name: "A-Race-Approval",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "orig" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool()),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-edited-approval" },
      approvalRequired: () => "needs approval",
      approveTool: async (request) => {
        if (request.arguments["id"] === "edited") {
          markEditedApprovalReached();
          await editedApprovalGate;
        }
        return { approved: true };
      },
      middleware: [
        {
          name: "timeout-after-next-edited",
          wrapToolCall: async (_call, next) =>
            Promise.race([next({ arguments: { id: "edited" } }), wrapperTimeoutGate]),
        },
      ],
    });

    const run1 = rt1.run(agent, { input: "go" });
    await editedApprovalReached;
    rejectWrapperTimeout(new Error("wrapper timeout"));
    await expect(run1).rejects.toThrow("wrapper timeout");

    // Let the losing next() branch settle after re-approval finishes.
    releaseEditedApproval();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(executed).toBe(0);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("started");
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBeUndefined();

    // Durable resume must fail closed (indeterminate) and never execute a second time.
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "orig" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool()),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-edited-approval" },
      approvalRequired: () => "needs approval",
      approveTool: async () => ({ approved: true }),
      middleware: [
        {
          name: "pass-through",
          wrapToolCall: async (_call, next) => next(),
        },
      ],
    });

    await expect(rt2.run(agent, { input: "go" })).rejects.toThrow(/indeterminate/i);
    expect(executed).toBe(0);
  });

  it("does not mark a journal step retryable or execute twice when wrapToolCall times out while async onToolExecutionStarted is pending", async () => {
    const journal = createMemoryJournal();
    let executed = 0;
    let markStartedHookReached!: () => void;
    const startedHookReached = new Promise<void>((resolve) => {
      markStartedHookReached = resolve;
    });
    let releaseStartedHook!: () => void;
    const startedHookGate = new Promise<void>((resolve) => {
      releaseStartedHook = resolve;
    });
    let rejectWrapperTimeout!: (error: Error) => void;
    const wrapperTimeoutGate = new Promise<never>((_resolve, reject) => {
      rejectWrapperTimeout = reject;
    });
    const makeTool = () =>
      defineTool({
        name: "mutate",
        description: "Mutate.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        async execute() {
          executed += 1;
          return { ok: true };
        },
      });
    const agent: AgentSpec = {
      id: "a-race-started",
      name: "A-Race-Started",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool()),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-started-hook" },
      middleware: [
        {
          name: "timeout-after-next-started",
          wrapToolCall: async (_call, next) => Promise.race([next(), wrapperTimeoutGate]),
        },
      ],
    });

    const run1 = rt1.run(
      agent,
      { input: "go" },
      {
        onToolExecutionStarted: async () => {
          markStartedHookReached();
          await startedHookGate;
        },
      },
    );
    await startedHookReached;
    rejectWrapperTimeout(new Error("wrapper timeout"));
    await expect(run1).rejects.toThrow("wrapper timeout");

    // Let the losing next() branch settle after the started hook finishes.
    releaseStartedHook();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(executed).toBe(0);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("started");
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBeUndefined();

    // Durable resume must fail closed (indeterminate) and never execute a second time.
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool()),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-started-hook" },
      middleware: [
        {
          name: "pass-through",
          wrapToolCall: async (_call, next) => next(),
        },
      ],
    });

    await expect(rt2.run(agent, { input: "go" })).rejects.toThrow(/indeterminate/i);
    expect(executed).toBe(0);
  });

  it("preserves runtimeAbortedBeforeExecution and avoids duplicate tool.finished events when abort lands in onToolExecutionStarted", async () => {
    const journal = createMemoryJournal();
    const trace = new InMemoryTraceSink();
    let executed = 0;
    let markStartedHookReached!: () => void;
    const startedHookReached = new Promise<void>((resolve) => {
      markStartedHookReached = resolve;
    });
    let releaseStartedHook!: () => void;
    const startedHookGate = new Promise<void>((resolve) => {
      releaseStartedHook = resolve;
    });
    const tool = defineTool({
      name: "mutate",
      description: "Mutate.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      async execute() {
        executed += 1;
        return { ok: true };
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(tool),
      trace,
      journal: { store: journal, runId: "run-abort-in-started" },
    });
    const agent: AgentSpec = {
      id: "a-abort-started",
      name: "A-Abort-Started",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };
    const abort = new AbortController();
    const run = runtime.run(
      agent,
      { input: "go" },
      {
        signal: abort.signal,
        onToolExecutionStarted: async () => {
          markStartedHookReached();
          await startedHookGate;
        },
      },
    );
    await startedHookReached;
    abort.abort(new Error("aborted in started hook"));
    releaseStartedHook();

    await expect(run).rejects.toThrow("aborted in started hook");
    expect(executed).toBe(0);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("failed");
    expect(saved?.metadata?.runtimeAbortedBeforeExecution).toBe(true);
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBeUndefined();
    expect(trace.events.filter((event) => event.kind === "tool.finished")).toHaveLength(1);
  });

  it("stays indeterminate and executes at most once when wrapToolCall times out after the tool body has already started", async () => {
    const journal = createMemoryJournal();
    let executed = 0;
    let markBodyEntered!: () => void;
    const bodyEntered = new Promise<void>((resolve) => {
      markBodyEntered = resolve;
    });
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    let rejectWrapperTimeout!: (error: Error) => void;
    const wrapperTimeoutGate = new Promise<never>((_resolve, reject) => {
      rejectWrapperTimeout = reject;
    });
    const makeTool = (gated: boolean) =>
      defineTool({
        name: "mutate",
        description: "Mutate.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        async execute() {
          executed += 1;
          if (gated) {
            markBodyEntered();
            await bodyGate;
          }
          return { ok: true };
        },
      });
    const agent: AgentSpec = {
      id: "a-race-in-body",
      name: "A-Race-In-Body",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool(true)),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-in-body" },
      middleware: [
        {
          name: "timeout-after-body-started",
          wrapToolCall: async (_call, next) => Promise.race([next(), wrapperTimeoutGate]),
        },
      ],
    });

    const run1 = rt1.run(agent, { input: "go" });
    await bodyEntered;
    rejectWrapperTimeout(new Error("wrapper timeout"));
    await expect(run1).rejects.toThrow("wrapper timeout");

    releaseBody();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(executed).toBe(1);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("started");
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBeUndefined();

    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool(false)),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-in-body" },
      middleware: [
        {
          name: "pass-through",
          wrapToolCall: async (_call, next) => next(),
        },
      ],
    });

    await expect(rt2.run(agent, { input: "go" })).rejects.toThrow(/indeterminate/i);
    expect(executed).toBe(1);
  });

  it("keeps a concurrent read-only sibling settling cleanly when another call raises ToolSuspension during onToolExecutionStarted", async () => {
    const journal = createMemoryJournal();
    let fetchExecuted = 0;
    let lookupResumed = 0;

    let markFetchHookReached!: () => void;
    const fetchHookReached = new Promise<void>((resolve) => {
      markFetchHookReached = resolve;
    });
    let releaseFetchHook!: () => void;
    const fetchHookGate = new Promise<void>((resolve) => {
      releaseFetchHook = resolve;
    });
    let markLookupSuspended!: () => void;
    const lookupSuspended = new Promise<void>((resolve) => {
      markLookupSuspended = resolve;
    });

    const makeTools = () =>
      new ToolRegistry()
        .register(
          defineTool({
            name: "fetch",
            description: "Read-only sibling fetch.",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
              additionalProperties: false,
            },
            annotations: { readOnly: true, risk: "low" },
            async execute() {
              fetchExecuted += 1;
              return { fetched: true };
            },
          }),
        )
        .register(
          suspendableTool(
            defineTool({
              name: "lookup",
              description: "Read-only suspendable lookup.",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
                additionalProperties: false,
              },
              annotations: { readOnly: true, risk: "low" },
              async execute(_args, ctx) {
                if (ctx.suspended === undefined) {
                  throw new ToolSuspension({ step: "paused" }, new Error("Waiting for input."));
                }
                lookupResumed += 1;
                return { found: true };
              },
            }),
          ),
        );

    const agent: AgentSpec = {
      id: "a-parallel-suspend",
      name: "A-Parallel-Suspend",
      instructions: "Help.",
      model: "test-model",
      tools: ["fetch", "lookup"],
      sandbox: { mode: "none" },
    };

    const parallelToolCalls = [
      { id: "c-fetch", name: "fetch", arguments: { id: "1" } },
      { id: "c-lookup", name: "lookup", arguments: { query: "status" } },
    ];

    let savedTurn: RuntimePendingToolTurn | undefined;
    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([{ content: "", toolCalls: parallelToolCalls }, { content: "done" }]),
      ),
      tools: makeTools(),
      trace: new InMemoryTraceSink(),
      streaming: "off",
      toolConcurrency: 2,
      journal: { store: journal, runId: "run-parallel-suspend" },
    });

    const run1 = rt1.run(
      agent,
      { input: "go" },
      {
        onToolExecutionStarted: async (call) => {
          if (call.name === "fetch") {
            markFetchHookReached();
            await fetchHookGate;
          }
        },
        onToolApprovalPending: ({ index, messages }) => {
          savedTurn = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
          markLookupSuspended();
        },
      },
    );

    await Promise.all([fetchHookReached, lookupSuspended]);
    // Yield microtasks so lookup's raiseToolFailure sets raisedToolFailure before fetch's hook finishes.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    releaseFetchHook();

    await expect(run1).rejects.toThrow("Waiting for input.");
    expect(savedTurn).toBeDefined();
    expect(fetchExecuted).toBe(1);

    const fetchEntry = [...journal.entries.values()].find(
      (entry) => (entry.input as JsonObject | undefined)?.name === "fetch",
    );
    expect(fetchEntry?.status).toBe("succeeded");

    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(scripted([{ content: "done" }])),
      tools: makeTools(),
      trace: new InMemoryTraceSink(),
      streaming: "off",
      toolConcurrency: 2,
      journal: { store: journal, runId: "run-parallel-suspend" },
    });

    const resumed = await rt2.run(agent, { input: "go" }, { pendingToolTurn: savedTurn! });
    expect(resumed.content).toBe("done");
    expect(fetchExecuted).toBe(1);
    expect(lookupResumed).toBe(1);
  });
});
