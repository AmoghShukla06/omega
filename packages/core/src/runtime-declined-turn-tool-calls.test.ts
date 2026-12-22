import { describe, expect, it } from "vitest";

import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifier } from "./adversarial-verify.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { CONTROL_PROTOCOL_ARGUMENTS_ERROR } from "./tool-call-arguments.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "./types.js";

/**
 * A turn the provider DECLINED, or stopped at its output limit, runs none of its tool calls.
 *
 * Before this change the runtime read `response.decline` only on a turn with no tool calls: a decline that came
 * with tool calls was dropped, the tools ran, the model was called again, and `result.decline` stayed unset.
 * A turn the provider cut at its output limit ran its tool calls too, including the one whose arguments the
 * stop cut short. Every provider here is a bring-your-own provider with scripted replies: no model is called.
 */

const DECLINED = "not run: the provider declined this turn";
const cutAt = (reason: string) =>
  `not run: the provider stopped this turn at its output limit (${reason}), so its tool calls may be cut short; ` +
  "send them again, fewer or smaller";

const writeCall: ToolCall = { id: "call_write", name: "write_note", arguments: { path: "notes.txt", text: "hello" } };
const readCall: ToolCall = { id: "call_read", name: "read_note", arguments: { path: "notes.txt" } };

interface Scripted {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
}

/** A provider that answers each request with the next scripted reply, from generate() or from stream(). */
function scripted(replies: readonly ModelResponse[], transport: "generate" | "stream"): Scripted {
  const queue = [...replies];
  const requests: ModelRequest[] = [];
  const next = (request: ModelRequest): ModelResponse => {
    requests.push({ ...request, messages: [...request.messages] });
    const reply = queue.shift();
    if (reply === undefined) throw new Error("scripted provider: no reply left");
    return reply;
  };
  const base = { id: "scripted-model", supports: ["text"] as const };
  if (transport === "generate") {
    return { requests, provider: { ...base, generate: async (request) => next(request) } };
  }
  return {
    requests,
    provider: {
      ...base,
      generate: async () => {
        throw new Error("the streaming case must not call generate()");
      },
      async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const reply = next(request);
        yield { kind: "model.stream.started" };
        if (typeof reply.content === "string" && reply.content.length > 0) {
          yield { kind: "model.stream.delta", content: reply.content };
        }
        for (const toolCall of reply.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
        yield { kind: "model.stream.completed", response: reply };
      }
    }
  };
}

interface Harness {
  readonly runtime: OmegaRuntime;
  readonly trace: InMemoryTraceSink;
  /** Every tool body that ran, in order. Empty means no side effect happened. */
  readonly executed: string[];
}

function harness(provider: ModelProvider, options: { maxTurns?: number; verifier?: AdversarialVerifier } = {}): Harness {
  const executed: string[] = [];
  const trace = new InMemoryTraceSink();
  const tools = new ToolRegistry()
    .register(defineTool({
      name: "write_note",
      description: "Write a note to a file.",
      inputSchema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } } },
      execute: (input) => {
        executed.push(`write_note ${String(input.path)} ${String(input.text)}`);
        return { written: true };
      }
    }))
    .register(defineTool({
      name: "read_note",
      description: "Read a note.",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      annotations: { readOnly: true },
      execute: (input) => {
        executed.push(`read_note ${String(input.path)}`);
        return { text: "hello" };
      }
    }));
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    trace,
    maxTurns: options.maxTurns ?? 6,
    ...(options.verifier !== undefined ? { adversarialVerify: { verifier: options.verifier } } : {})
  });
  return { runtime, trace, executed };
}

const agent: AgentSpec = {
  id: "declined-turn-agent",
  name: "Declined turn agent",
  instructions: "Use the tools when they help.",
  model: "scripted-model",
  tools: ["write_note", "read_note"],
  sandbox: { mode: "none" }
};

const refusal = {
  kind: "classifier_refusal",
  providerReason: "refusal",
  category: "cyber",
  explanation: "This request was declined."
} as const;

function kinds(trace: InMemoryTraceSink): string[] {
  return trace.events.map((event) => event.kind);
}

describe.each(["generate", "stream"] as const)("a decline beside tool calls (%s)", (transport) => {
  it("ends the run: no tool runs, each call is recorded as not run, result.decline is set, the model is not called again", async () => {
    const { provider, requests } = scripted([
      { content: "I can't help with that.", toolCalls: [writeCall, readCall], decline: refusal },
      { content: "This reply must never be requested." }
    ], transport);
    const { runtime, trace, executed } = harness(provider);
    const result = await runtime.run(agent, { input: "Write the note.", sessionId: `declined-${transport}` });

    expect(executed).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(result.decline).toEqual(refusal);
    expect(result.content).toBe("I can't help with that.");
    expect(result.toolResults).toEqual([
      {
        id: "call_write",
        name: "write_note",
        ok: false,
        content: null,
        error: DECLINED,
        metadata: { runtimeNotRun: "provider_declined", providerReason: "refusal" }
      },
      {
        id: "call_read",
        name: "read_note",
        ok: false,
        content: null,
        error: DECLINED,
        metadata: { runtimeNotRun: "provider_declined", providerReason: "refusal" }
      }
    ]);
    // The transcript keeps the calls as the model made them, each answered with the not-run result.
    const tail = result.messages.slice(-3);
    expect(tail[0]).toMatchObject({ role: "assistant", content: "I can't help with that.", toolCalls: [writeCall, readCall] });
    expect(tail.slice(1)).toEqual([
      { role: "tool", name: "write_note", toolCallId: "call_write", content: JSON.stringify({ ok: false, error: DECLINED }) },
      { role: "tool", name: "read_note", toolCallId: "call_read", content: JSON.stringify({ ok: false, error: DECLINED }) }
    ]);
    // The trace records the decline and each call that did not run; no tool started.
    expect(kinds(trace)).not.toContain("tool.started");
    const responded = trace.events.find((event) => event.kind === "model.responded");
    expect(responded?.data).toMatchObject({
      hasToolCalls: true,
      decline: { kind: "classifier_refusal", providerReason: "refusal", category: "cyber" }
    });
    const finished = trace.events.filter((event) => event.kind === "tool.finished").map((event) => event.data);
    expect(finished).toEqual([
      { name: "write_note", callId: "call_write", ok: false, runtimeNotRun: "provider_declined", providerReason: "refusal" },
      { name: "read_note", callId: "call_read", ok: false, runtimeNotRun: "provider_declined", providerReason: "refusal" }
    ]);
    expect(kinds(trace).at(-1)).toBe("run.finished");
  });

  it("ends the run on a content_blocked decline with no text, without the empty-reply retry", async () => {
    const blocked = { kind: "content_blocked", providerReason: "SAFETY" } as const;
    const { provider, requests } = scripted([
      { content: "", toolCalls: [writeCall], decline: blocked },
      { content: "This reply must never be requested." }
    ], transport);
    const { runtime, executed } = harness(provider);
    const result = await runtime.run(agent, { input: "Write the note.", sessionId: `blocked-${transport}` });

    expect(executed).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(result.decline).toEqual(blocked);
    expect(result.content).toBe("");
    expect(result.toolResults.map((toolResult) => [toolResult.id, toolResult.ok, toolResult.error])).toEqual([
      ["call_write", false, DECLINED]
    ]);
  });
});

describe("protocol marker argument denials", () => {
  it("marks the finished trace when the runtime refuses a guarded tool call", async () => {
    const denied: ToolCall = {
      ...writeCall,
      arguments: {},
      argumentsError: CONTROL_PROTOCOL_ARGUMENTS_ERROR
    };
    const scriptedRun = scripted([{ content: "No.", toolCalls: [denied] }, { content: "Done." }], "generate");
    const { runtime, trace, executed } = harness(scriptedRun.provider);
    const result = await runtime.run(agent, { input: "Write the note.", sessionId: "protocol-marker-denial" });

    expect(executed).toEqual([]);
    expect(result.toolResults).toMatchObject([{ id: "call_write", ok: false }]);
    expect(trace.events.find((event) => event.kind === "tool.finished")?.data).toMatchObject({
      callId: "call_write", ok: false, protocolMarkerDenied: true
    });
  });
});

describe("a decline beside tool calls, on any turn", () => {
  it("a later turn's decline stops that turn's tools; the earlier turn's tool ran", async () => {
    const { provider, requests } = scripted([
      { content: "", toolCalls: [readCall] },
      { content: "I won't write that.", toolCalls: [writeCall], decline: refusal },
      { content: "This reply must never be requested." }
    ], "generate");
    const { runtime, executed } = harness(provider);
    const result = await runtime.run(agent, { input: "Read, then write.", sessionId: "later-decline" });

    expect(executed).toEqual(['read_note notes.txt']);
    expect(requests).toHaveLength(2);
    expect(result.decline).toEqual(refusal);
    expect(result.content).toBe("I won't write that.");
    expect(result.toolResults.map((toolResult) => [toolResult.id, toolResult.ok, toolResult.error ?? null])).toEqual([
      ["call_read", true, null],
      ["call_write", false, DECLINED]
    ]);
  });

  it("on the final-response turn, a decline beside a tool call ends the run instead of the denial retry", async () => {
    const { provider, requests } = scripted([
      { content: "", toolCalls: [readCall] },
      { content: "I can't.", toolCalls: [writeCall], decline: refusal },
      { content: "This reply must never be requested." }
    ], "generate");
    const { runtime, executed } = harness(provider, { maxTurns: 1 });
    const result = await runtime.run(agent, { input: "Read, then write.", sessionId: "final-turn-decline" });

    expect(requests).toHaveLength(2);
    expect(requests[1]!.toolChoice).toBe("none");
    expect(executed).toEqual(['read_note notes.txt']);
    expect(result.decline).toEqual(refusal);
    expect(result.toolResults.at(-1)).toMatchObject({ id: "call_write", ok: false, error: DECLINED });
  });

  it("the hosts' hooks see the plan and each not-run result; no execution hook fires", async () => {
    const { provider } = scripted([{ content: "No.", toolCalls: [writeCall], decline: refusal }], "generate");
    const { runtime, executed } = harness(provider);
    const plans: string[][] = [];
    const results: string[] = [];
    let started = 0;
    await runtime.run(agent, { input: "Write the note.", sessionId: "declined-hooks" }, {
      onToolPlan: (calls) => {
        plans.push(calls.map((call) => call.id));
      },
      onToolExecutionStarted: () => {
        started += 1;
      },
      onToolResult: (result) => {
        results.push(`${result.id} ${result.ok} ${result.error}`);
        return undefined;
      }
    });

    expect(executed).toEqual([]);
    expect(plans).toEqual([["call_write"]]);
    expect(results).toEqual([`call_write false ${DECLINED}`]);
    expect(started).toBe(0);
  });

  it("an adversarial verifier is not asked, and the receipt says declined", async () => {
    let verifierCalls = 0;
    const verifier: AdversarialVerifier = {
      async verify() {
        verifierCalls += 1;
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "not done" };
      }
    };
    const { provider } = scripted([{ content: "No.", toolCalls: [writeCall], decline: refusal }], "generate");
    const { runtime, executed } = harness(provider, { verifier });
    const result = await runtime.run(agent, { input: "Write the note.", sessionId: "declined-verifier" });

    expect(executed).toEqual([]);
    expect(verifierCalls).toBe(0);
    expect((result.metadata?.adversarialVerification as { status?: string } | undefined)?.status).toBe("declined");
  });
});

describe.each(["generate", "stream"] as const)("a tool-call turn stopped at the output limit (%s)", (transport) => {
  it.each([
    ["raw.finishReason", { finishReason: "length" }, "length"],
    ["raw.stopReason", { stopReason: "max_tokens" }, "max_tokens"],
    ["raw.finishReasons", { finishReasons: ["MAX_TOKENS"] }, "MAX_TOKENS"]
  ])("none of its calls runs (%s); each is recorded with the stop, and the model is asked again", async (_label, raw, reason) => {
    const cut: ToolCall = { id: "call_cut", name: "write_note", arguments: { path: "notes.txt", text: "hel" } };
    const { provider, requests } = scripted([
      { content: "Writing both.", toolCalls: [readCall, cut], raw },
      { content: "", toolCalls: [writeCall] },
      { content: "Done." }
    ], transport);
    const { runtime, trace, executed } = harness(provider);
    const result = await runtime.run(agent, { input: "Read, then write.", sessionId: `cut-${transport}-${reason}` });

    // Nothing from the cut turn ran; the call the model sent again on the next turn did.
    expect(executed).toEqual(['write_note notes.txt hello']);
    expect(requests).toHaveLength(3);
    expect(result.decline).toBeUndefined();
    expect(result.content).toBe("Done.");
    const metadata = { runtimeNotRun: "output_limit_stop", providerStopReason: reason };
    expect(result.toolResults).toEqual([
      { id: "call_read", name: "read_note", ok: false, content: null, error: cutAt(reason), metadata },
      { id: "call_cut", name: "write_note", ok: false, content: null, error: cutAt(reason), metadata },
      expect.objectContaining({ id: "call_write", ok: true })
    ]);
    // The model reads the reason on its next request, paired with each call id.
    const toolMessages = requests[1]!.messages.filter((message) => message.role === "tool");
    expect(toolMessages).toEqual([
      { role: "tool", name: "read_note", toolCallId: "call_read", content: JSON.stringify({ ok: false, error: cutAt(reason) }) },
      { role: "tool", name: "write_note", toolCallId: "call_cut", content: JSON.stringify({ ok: false, error: cutAt(reason) }) }
    ]);
    const notRun = trace.events
      .filter((event) => event.kind === "tool.finished" && event.data.runtimeNotRun !== undefined)
      .map((event) => event.data);
    expect(notRun).toEqual([
      { name: "read_note", callId: "call_read", ok: false, runtimeNotRun: "output_limit_stop", providerStopReason: reason },
      { name: "write_note", callId: "call_cut", ok: false, runtimeNotRun: "output_limit_stop", providerStopReason: reason }
    ]);
  });
});

describe("a cut tool-call turn on the final-response turn", () => {
  it("gets the final-response denial, as any tool call there does, and one more no-tool turn", async () => {
    const cut: ToolCall = { id: "call_cut", name: "write_note", arguments: { path: "notes.txt", text: "hel" } };
    const { provider, requests } = scripted([
      { content: "", toolCalls: [readCall] },
      { content: "", toolCalls: [cut], raw: { finishReason: "length" } },
      { content: "Done." }
    ], "generate");
    const { runtime, executed } = harness(provider, { maxTurns: 1 });
    const result = await runtime.run(agent, { input: "Read, then write.", sessionId: "final-turn-cut" });

    expect(executed).toEqual(["read_note notes.txt"]);
    expect(requests.map((request) => request.toolChoice ?? null)).toEqual([null, "none", "none"]);
    expect(result.content).toBe("Done.");
    expect(result.toolResults.at(-1)).toMatchObject({
      id: "call_cut",
      ok: false,
      error: "Tool call skipped: final-response turns do not execute tools. Return the final answer now.",
      metadata: { runtimeFinalizationToolCallDenied: true }
    });
  });
});

describe("controls: an ordinary tool turn still runs its tools", () => {
  it.each([
    ["no stop reason", undefined],
    ["finish_reason tool_calls", { finishReasons: ["tool_calls"] }],
    ["stop_reason tool_use", { stopReason: "tool_use" }],
    ["finishReason STOP", { finishReason: "STOP" }]
  ])("%s", async (_label, raw) => {
    const { provider, requests } = scripted([
      { content: "", toolCalls: [writeCall, readCall], ...(raw !== undefined ? { raw } : {}) },
      { content: "Done." }
    ], "generate");
    const { runtime, trace, executed } = harness(provider);
    const result = await runtime.run(agent, { input: "Write, then read.", sessionId: "control" });

    expect(executed).toEqual(['write_note notes.txt hello', 'read_note notes.txt']);
    expect(requests).toHaveLength(2);
    expect(result.decline).toBeUndefined();
    expect(result.content).toBe("Done.");
    expect(result.toolResults.map((toolResult) => toolResult.ok)).toEqual([true, true]);
    expect(trace.events.some((event) => event.data.runtimeNotRun !== undefined)).toBe(false);
    expect(trace.events.find((event) => event.kind === "model.responded")?.data.decline).toBeUndefined();
  });

  it("a decline on a turn with no tool call still ends the run, now recorded on model.responded", async () => {
    const { provider, requests } = scripted([{ content: "I can't help with that.", decline: refusal }], "generate");
    const { runtime, trace, executed } = harness(provider);
    const result = await runtime.run(agent, { input: "Write the note.", sessionId: "plain-decline" });

    expect(executed).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(result.decline).toEqual(refusal);
    expect(result.toolResults).toEqual([]);
    expect(result.messages.at(-1)).toEqual({ role: "assistant", content: "I can't help with that." });
    expect(trace.events.find((event) => event.kind === "model.responded")?.data).toMatchObject({
      hasToolCalls: false,
      decline: { kind: "classifier_refusal", providerReason: "refusal", category: "cyber" }
    });
  });
});
