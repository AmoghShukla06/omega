import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  carryProviderRequestMask, collectModelStream, composeProviderText, createSandbox, defineTool, generateViaStream, maskModelRequestForProvider,
  registerKnownSecretValuesSource, resolveOtelEgressFromEnv,
  type Message, type ModelProvider, type ModelRequest, type OtlpSpan, type RunOutput
} from "@omega/core";
import * as benchAttemptComposition from "./bench-attempt-composition.js";
import type { AgentTaskInput } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, leanProfile, type HarnessProfile } from "./profiles.js";
import { JsonlFileTraceSink } from "./trace.js";

const START = 1_800_000_000_000;
const NOTICE = "Time budget notice:";
const GOAL = "Complete the work and verify it.";
let now = START;
let root: string;

beforeEach(() => {
  now = START;
  root = mkdtempSync(join(tmpdir(), "harness-deadline-wrapup-"));
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const MEMORY_STAMP_KEYS = ["omegaMemoryInputAcceptedAtMs", "omegaMemoryResponseProducedAtMs"];
// Memory source stamps are wall-clock times that differ between two runs under different mocked clocks.
// Drops only those two keys from message metadata, and an emptied metadata object, leaving everything else strict.
function withoutMemoryStamps<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutMemoryStamps) as T;
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "metadata" && entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const kept = Object.fromEntries(Object.entries(entry).filter(([k]) => !MEMORY_STAMP_KEYS.includes(k)));
      if (Object.keys(kept).length > 0) out[key] = withoutMemoryStamps(kept);
    } else out[key] = withoutMemoryStamps(entry);
  }
  return out as T;
}

function notices(messages: readonly Message[]): Message[] {
  return messages.filter((message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith(NOTICE));
}

// Only the provider and elapsed time are scripted; the runtime, tool dispatch and transcript are real.
function scenario(elapsedAtSteps: readonly number[], batchSize = 1, options: {
  profile?: HarnessProfile;
  repeatArguments?: boolean;
  stream?: boolean;
  hostSuppliedSandbox?: boolean;
  beforeAnswer?: () => void;
} = {}) {
  const requests: { messages: Message[]; tools: string[]; toolChoice: ModelRequest["toolChoice"] }[] = [];
  let step = 0;
  let executions = 0;
  let streamCalls = 0;
  const work = defineTool({
    name: "work_step",
    description: "Complete one unit of work.",
    inputSchema: { type: "object", properties: { step: { type: "integer" } }, required: ["step"] },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async () => {
      now = START + elapsedAtSteps[executions++]!;
      return "Step complete.";
    }
  });
  const provider: ModelProvider = {
    id: "deadline-wrapup-scripted",
    supports: ["text"],
    async generate(request) {
      requests.push({
        messages: structuredClone(request.messages),
        tools: request.tools.map((tool) => tool.name),
        toolChoice: request.toolChoice
      });
      if (step >= elapsedAtSteps.length) {
        options.beforeAnswer?.();
        return { content: "Work verified and finished." };
      }
      const toolCalls = [];
      for (let index = 0; index < batchSize && step < elapsedAtSteps.length; index += 1) {
        toolCalls.push({ id: `step-${step}`, name: work.name, arguments: { step: options.repeatArguments ? 0 : step } });
        step += 1;
      }
      return { content: "Working.", toolCalls };
    }
  };
  if (options.stream) {
    provider.stream = async function* (request) {
      streamCalls += 1;
      yield { kind: "model.stream.completed", response: await provider.generate(request) };
    };
  }
  const handle = createHarnessAgent({
    profile: options.profile ?? leanProfile({ webSearch: false, toolConcurrency: 1 }),
    provider,
    instructions: "Complete the requested work.",
    extraTools: [work],
    // A host sandbox forces direct assembly: the binding cannot describe its private restrictions.
    ...(options.hostSuppliedSandbox ? { sandboxFor: () => createSandbox({ mode: "local", root }) } : {}),
    workdirRoot: root,
    sandboxKind: "local"
  });
  const run = (options: Partial<AgentTaskInput> = {}) => handle.runTask({
    taskId: "deadline-wrapup", goal: GOAL, workdir: root, allowedTools: [work.name], ...options
  });
  return { run, requests, executions: () => executions, streamCalls: () => streamCalls };
}

// Keep the real full-profile context manager, isolating it from unrelated organ side calls.
function contextProfile(): HarnessProfile {
  return fullProfile({
    webSearch: false,
    toolConcurrency: 1,
    organs: { ...leanProfile().organs, contextManager: fullProfile().organs.contextManager }
  });
}

describe("deadline wrap-up", () => {
  it.each(["generate", "stream"] as const)("preserves the mask snapshot and single notice across a pending fresh start (%s)", async (mode) => {
    const { createDeadlineWrapup } = await import("./deadline-wrapup.js");
    const held = ["fixture", "deadline", "mask", "snapshot"].join("-");
    const source = vi.fn(() => [held]);
    const unregister = registerKnownSecretValuesSource(source);
    try {
      const wrapUp = createDeadlineWrapup({ wallClockBudgetMs: 100_000 })!;
      now += 85_000;
      const notice = wrapUp()!;
      const requests: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "deadline-wrapup-mask",
        supports: ["text"],
        async generate(request) {
          requests.push(request);
          return { content: "Complete." };
        },
        async *stream(request) {
          requests.push(request);
          yield { kind: "model.stream.completed", response: { content: "Complete." } };
        }
      };
      const before = maskModelRequestForProvider({
        agent: { id: "deadline-mask-agent", name: "Deadline mask agent", instructions: "Complete the work.", model: provider.id },
        messages: [{ role: "user", content: GOAL }, notice],
        tools: [],
        modalities: ["text"]
      });
      // Rotate out after collection: restoring context must carry, not recollect, the snapshot.
      source.mockReturnValue([]);
      const fresh = carryProviderRequestMask(before, { ...before, messages: [{ role: "user", content: GOAL }] });
      const wrapped = wrapUp.wrapProvider(provider, before.agent.id);
      const dispatch = async (request: ModelRequest) => {
        if (mode === "generate") await wrapped.generate(request);
        else for await (const _event of wrapped.stream!(request)) { /* drain the fixture */ }
      };
      // No accepted response yet: a fresh start/retry must restore the SAME pending notice once.
      await dispatch(before);
      await dispatch(fresh);
      await dispatch(fresh);
      wrapUp.onModelResponse();
      await dispatch(fresh);
      expect(requests.map((request) => notices(request.messages).length)).toEqual([1, 1, 1, 0]);
      expect(requests.slice(0, 3).map((request) => notices(request.messages))).toEqual([[notice], [notice], [notice]]);
      expect(notices(fresh.messages)).toEqual([]);
      expect(wrapUp()).toBeUndefined();
      expect(source).toHaveBeenCalledTimes(1);
      expect(requests.map((request) => composeProviderText(request, [held]))).toEqual(Array(4).fill("[redacted]"));
    } finally {
      unregister();
    }
  });

  it.each(["generate", "stream"] as const)("delivers exactly one notice when the threshold turn fresh-starts (%s)", async (mode) => {
    // Four identical tool calls trigger the real context manager's stuck rule on the threshold turn.
    const script = scenario([1_000, 2_000, 84_999, 85_000, 86_000], 1, {
      profile: contextProfile(), repeatArguments: true, stream: mode === "stream"
    });
    const result = await script.run({ wallClockBudgetMs: 100_000 });
    expect(result.status).toBe("completed");
    expect(script.executions()).toBe(5);
    expect(script.streamCalls()).toBe(mode === "stream" ? 6 : 0);
    const reseeded = script.requests[4]!.messages;
    expect(reseeded.some((message) => typeof message.content === "string" && message.content.includes("[FRESH-START attempt 1,"))).toBe(true);
    expect(reseeded.some((message) => message.role === "tool")).toBe(false);
    expect(notices(reseeded)).toEqual([{
      role: "user",
      content: "Time budget notice: about 15 seconds remain. Please verify your work and finish with your final answer."
    }]);
    expect(script.requests.map((request) => notices(request.messages).length)).toEqual([0, 0, 0, 0, 1, 0]);
  });

  it.each([
    ["surface-binding", "generate"],
    ["surface-binding", "stream"],
    ["unmigrated-direct-assembly", "generate"],
    ["unmigrated-direct-assembly", "stream"]
  ] as const)("captures exactly one dispatched notice in OTLP on the threshold fresh-start turn (%s, %s)", async (assembly, mode) => {
    const bodies: string[] = [];
    const sink = resolveOtelEgressFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
      OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "true"
    }, {
      flushOnExit: false,
      flushIntervalMs: 60_000,
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response("{}", { status: 200 });
      }
    })!;
    // Replace only the harness's trace transport; core still captures and exports real requests.
    const record = vi.spyOn(JsonlFileTraceSink.prototype, "record").mockImplementation((event) => sink.record(event));
    const compose = vi.spyOn(benchAttemptComposition, "composeBenchAttempt");
    try {
      const script = scenario([1_000, 2_000, 84_999, 85_000, 86_000], 1, {
        profile: contextProfile(), repeatArguments: true, stream: mode === "stream",
        hostSuppliedSandbox: assembly === "unmigrated-direct-assembly"
      });
      const result = await script.run({
        wallClockBudgetMs: 100_000,
        metadata: { traceFile: join(root, "trace.jsonl") }
      });
      // Observe the real composition result; identical attestations alone cannot distinguish paths.
      expect(compose).toHaveBeenCalledOnce();
      expect(compose.mock.results[0]?.value).toMatchObject({
        path: assembly,
        gaps: assembly === "surface-binding" ? [] : [{ member: "SurfaceSandboxBinding.restrictions" }]
      });
      expect(result.status).toBe("completed");
      expect(script.executions()).toBe(5);
      expect(script.streamCalls()).toBe(mode === "stream" ? 6 : 0);
      const reseeded = script.requests[4]!.messages;
      expect(reseeded.some((message) => typeof message.content === "string" && message.content.includes("[FRESH-START attempt 1,"))).toBe(true);
      expect(reseeded.some((message) => message.role === "tool")).toBe(false);
      expect(notices(reseeded)).toEqual([{
        role: "user",
        content: "Time budget notice: about 15 seconds remain. Please verify your work and finish with your final answer."
      }]);
      expect(script.requests.map((request) => notices(request.messages).length)).toEqual([0, 0, 0, 0, 1, 0]);

      await sink.flush();
      type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
      const chats = bodies.flatMap((body) => (JSON.parse(body) as Envelope).resourceSpans
        .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)))
        .filter((span) => span.name.startsWith("chat "));
      expect(chats).toHaveLength(script.requests.length);
      const threshold = chats.find((span) => span.attributes.some(({ key, value }) => key === "omega.turn" && "intValue" in value && value.intValue === "4"))!;
      const input = threshold.attributes.find(({ key }) => key === "gen_ai.input.messages")?.value;
      expect(input).toHaveProperty("stringValue");
      const captured = JSON.parse((input as { stringValue: string }).stringValue) as Array<{ role: string; parts: Array<{ type: string; content?: string }> }>;
      expect(captured.filter((message) => message.role === "user" && message.parts.some((part) => part.type === "text" && part.content?.startsWith(NOTICE)))).toHaveLength(1);
      expect(captured).toEqual(reseeded
        .filter((message) => message.role !== "system" && message.role !== "developer")
        .map((message) => ({ role: message.role, parts: [{ type: "text", content: message.content }] })));
    } finally {
      compose.mockRestore();
      record.mockRestore();
      sink.close();
    }
  });

  it("does not reissue a delivered notice after a later fresh start", async () => {
    const script = scenario([85_000, 86_000, 87_000, 88_000, 89_000], 1, {
      profile: contextProfile(), repeatArguments: true
    });
    const result = await script.run({ wallClockBudgetMs: 100_000 });
    expect(result.status).toBe("completed");
    expect(script.requests[4]!.messages.some((message) => typeof message.content === "string" && message.content.includes("[FRESH-START attempt 1,"))).toBe(true);
    expect(script.requests.map((request) => notices(request.messages).length)).toEqual([0, 1, 1, 1, 0, 0]);
  });
  it("adds one notice at the default threshold, persists it, and keeps tools available", async () => {
    const script = scenario([84_999, 85_000, 86_000, 110_000]);
    const result = await script.run({ wallClockBudgetMs: 100_000 });
    expect(result.status).toBe("completed");
    expect(result.output).toBe("Work verified and finished.");
    expect(script.executions()).toBe(4);
    expect(script.requests.map((request) => notices(request.messages).length)).toEqual([0, 0, 1, 1, 1]);
    const messages = (result.transcriptRef as RunOutput).messages;
    expect(notices(messages)).toEqual([{
      role: "user",
      content: "Time budget notice: about 15 seconds remain. Please verify your work and finish with your final answer."
    }]);
    expect(script.requests.every((request) => request.tools.includes("work_step") && request.toolChoice !== "none")).toBe(true);
    expect(result.toolFailures).toBe(0);
  });

  it("never adds a notice before the threshold", async () => {
    const script = scenario([1_000, 50_000, 84_999]);
    const result = await script.run({ wallClockBudgetMs: 100_000 });
    expect(result.status).toBe("completed");
    expect(script.requests.every((request) => notices(request.messages).length === 0)).toBe(true);
    expect(notices((result.transcriptRef as RunOutput).messages)).toEqual([]);
  });

  it("leaves the complete transcript and requests unchanged without a budget", async () => {
    const baseline = scenario([0, 0, 0]);
    const baselineResult = await baseline.run();
    now = START;
    const elapsed = scenario([85_000, 100_000, 28_800_000]);
    const elapsedResult = await elapsed.run({ wrapUpAtFraction: 0.5 });
    expect(elapsedResult.status).toBe("completed");
    expect(withoutMemoryStamps(elapsed.requests)).toStrictEqual(withoutMemoryStamps(baseline.requests));
    expect(withoutMemoryStamps((elapsedResult.transcriptRef as RunOutput).messages)).toStrictEqual(withoutMemoryStamps((baselineResult.transcriptRef as RunOutput).messages));
    expect(notices((elapsedResult.transcriptRef as RunOutput).messages)).toEqual([]);
  });

  it.each([0.5, 0.99])("honors the inclusive custom fraction %s", async (wrapUpAtFraction) => {
    const threshold = 100_000 * wrapUpAtFraction;
    const script = scenario([threshold - 1, threshold]);
    const result = await script.run({ wallClockBudgetMs: 100_000, wrapUpAtFraction });
    expect(result.status).toBe("completed");
    expect(script.requests.map((request) => notices(request.messages).length)).toEqual([0, 0, 1]);
  });

  it("appends only one notice after all sibling tool results", async () => {
    const script = scenario([85_000, 86_000, 87_000], 3);
    const result = await script.run({ wallClockBudgetMs: 100_000 });
    const messages = (result.transcriptRef as RunOutput).messages;
    expect(result.status).toBe("completed");
    expect(notices(messages)).toHaveLength(1);
    const noticeIndex = messages.findIndex((message) => notices([message]).length > 0);
    expect(messages.slice(0, noticeIndex).filter((message) => message.role === "tool")).toHaveLength(3);
    expect(script.requests.map((request) => notices(request.messages).length)).toEqual([0, 1]);
  });

  it("reports zero remaining after expiry without stopping the run", async () => {
    const script = scenario([150_000]);
    const result = await script.run({ wallClockBudgetMs: 100_000 });
    expect(result.status).toBe("completed");
    expect(notices((result.transcriptRef as RunOutput).messages)[0]?.content).toContain("0 seconds remain");
    expect(script.requests).toHaveLength(2);
  });

  it("keeps one notice across the task completion repair", async () => {
    // This base exposes requiredOutputs/completionContract, not completionCheck/taskCheck.
    let answers = 0;
    const script = scenario([85_000], 1, {
      beforeAnswer: () => {
        if (++answers === 2) writeFileSync(join(root, "answer.txt"), "Work verified and finished.");
      }
    });
    const result = await script.run({
      wallClockBudgetMs: 100_000,
      requiredOutputs: ["answer.txt"]
    });
    expect(result.status).toBe("completed");
    expect(answers).toBe(2);
    expect(result.completionContract).toMatchObject({ status: "met", continuations: 1, missingOutputs: [] });
    expect(script.requests.map((request) => notices(request.messages).length)).toEqual([0, 1, 1]);
    expect(notices((result.transcriptRef as RunOutput).messages)).toHaveLength(1);
  });

  it.each([-1, 0, 0.499, 0.991, 1, NaN, Infinity, -Infinity])("rejects invalid fraction %s at task start", async (wrapUpAtFraction) => {
    const script = scenario([]);
    await expect(script.run({ wallClockBudgetMs: 100_000, wrapUpAtFraction })).rejects.toThrow(/wrapUpAtFraction.*0\.5.*0\.99/);
    expect(script.requests).toEqual([]);
    expect(script.executions()).toBe(0);
  });

  it.each([0, -1, NaN, Infinity])("rejects invalid wall-clock budget %s at task start", async (wallClockBudgetMs) => {
    const script = scenario([]);
    await expect(script.run({ wallClockBudgetMs })).rejects.toThrow(/wallClockBudgetMs.*positive.*finite/);
    expect(script.requests).toEqual([]);
  });

  it("accepts an injected clock and starts fresh for each run", async () => {
    const { createDeadlineWrapup } = await import("./deadline-wrapup.js");
    let elapsed = 500;
    const clock = () => elapsed;
    const first = createDeadlineWrapup({ wallClockBudgetMs: 100_000 }, clock)!;
    elapsed += 84_999;
    expect(first()).toBeUndefined();
    elapsed += 1;
    expect(first()?.content).toContain("15 seconds remain");
    const second = createDeadlineWrapup({ wallClockBudgetMs: 100_000 }, clock)!;
    expect(second()).toBeUndefined();
    elapsed += 85_000;
    expect(first()).toBeUndefined();
    expect(second()?.content).toContain("15 seconds remain");
  });

  it("does not read the clock when no budget is configured", async () => {
    const { createDeadlineWrapup } = await import("./deadline-wrapup.js");
    const clock = vi.fn(() => { throw new Error("clock must not be used"); });
    expect(createDeadlineWrapup({}, clock)).toBeUndefined();
    expect(clock).not.toHaveBeenCalled();
  });
});

describe("the deadline wrap-up's provider layer over a generate-only layer", () => {
  it("keeps an internal call on the layer's generate, while its own stream() still streams for a main turn", async () => {
    const { createDeadlineWrapup } = await import("./deadline-wrapup.js");
    const request: ModelRequest = { agent: { id: "agent", name: "Agent", instructions: "", model: "layered" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] };
    const layered = () => {
      const calls: ("generate" | "stream")[] = [];
      let layerCalls = 0;
      const transport: ModelProvider = {
        id: "layered",
        supports: ["text"],
        async generate() { calls.push("generate"); return { content: "answer" }; },
        async *stream() {
          calls.push("stream");
          yield { kind: "model.stream.completed" as const, response: { content: "answer" } };
        }
      };
      // A caller's layer that replaces only generate and inherits stream.
      const layer = Object.create(transport, {
        generate: { value: (input: ModelRequest) => { layerCalls += 1; return transport.generate(input); } }
      }) as ModelProvider;
      return { layer, calls, layerCalls: () => layerCalls };
    };

    const internal = layered();
    const wrapped = createDeadlineWrapup({ wallClockBudgetMs: 100_000 })!.wrapProvider(internal.layer, "agent");
    expect(wrapped.stream).toBeTypeOf("function");
    expect((await generateViaStream(wrapped, request)).content).toBe("answer");
    expect(internal.calls).toEqual(["generate"]);
    expect(internal.layerCalls()).toBe(1);

    const main = layered();
    const streamed = createDeadlineWrapup({ wallClockBudgetMs: 100_000 })!.wrapProvider(main.layer, "agent");
    expect((await collectModelStream(streamed.stream!(request))).content).toBe("answer");
    expect(main.calls).toEqual(["stream"]);
    expect(main.layerCalls()).toBe(0);
  });
});
