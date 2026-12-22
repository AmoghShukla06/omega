import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  PidBudgetController,
  ProviderRegistry,
  ToolRegistry,
  createEmbodimentProfile,
  createOpenAIAdaptiveProvider,
  defineTool,
  gatewayModel,
  type AgentSpec,
  type ModelProvider,
} from "./index.js";

function makeEmbodiment() {
  let tick = 0;
  const clock = () => 1_700_000_000_000 + (tick += 1_000);
  return createEmbodimentProfile({
    enabled: true,
    memory: { now: clock, lifecycle: { now: clock, backend: { now: clock } } },
  });
}

function makeChatToolFetch(
  bodies: Array<{ messages: Array<Record<string, unknown>> }>,
  turns = 3,
): typeof fetch {
  let call = 0;
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages: Array<Record<string, unknown>>;
      stream?: boolean;
      model?: string;
    };
    bodies.push(body);
    call += 1;
    const model = body.model ?? "qwen4-35b";
    const toolCalls =
      call <= turns
        ? [
            {
              id: `call_${call}`,
              type: "function",
              function: { name: "read_note", arguments: JSON.stringify({ step: call }) },
            },
          ]
        : undefined;
    if (body.stream === true) {
      const base = { id: `chatcmpl_${call}`, object: "chat.completion.chunk", created: 1, model };
      const chunks = [
        JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: toolCalls ? "" : "All steps done.",
                ...(toolCalls
                  ? { tool_calls: toolCalls.map((tc, index) => ({ index, ...tc })) }
                  : {}),
              },
              finish_reason: null,
            },
          ],
        }),
        JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? "tool_calls" : "stop" }],
          usage: {
            prompt_tokens: 100 * call,
            completion_tokens: 20,
            total_tokens: 100 * call + 20,
          },
        }),
      ];
      return new Response(`${chunks.map((c) => `data: ${c}\n\n`).join("")}data: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(
      JSON.stringify({
        id: `chatcmpl_${call}`,
        object: "chat.completion",
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: toolCalls ? "" : "All steps done.",
              ...(toolCalls ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: toolCalls ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 100 * call, completion_tokens: 20, total_tokens: 100 * call + 20 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

async function runMultiStep(provider: ModelProvider, compactTurnHints: boolean) {
  const providers = new ProviderRegistry();
  providers.register(provider);
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      name: "read_note",
      description: "Read a note",
      inputSchema: { type: "object", properties: { step: { type: "number" } }, required: ["step"] },
      execute: async ({ step }) => ({ note: `step-${String(step)}` }),
    }),
  );
  const runtime = new OmegaRuntime({
    providers,
    tools,
    trace: new InMemoryTraceSink(),
    embodiment: makeEmbodiment(),
    compactTurnHints,
  });
  const agent: AgentSpec = {
    id: "cache-test",
    name: "CacheTest",
    instructions: "Be concise.",
    model: provider.id,
    tools: ["read_note"],
  };
  return await runtime.run(
    agent,
    { input: "Check steps 1 to 3." },
    {
      pidBudgetController: new PidBudgetController({ autonomousExecutionAdvisory: true }),
    },
  );
}

describe("ChatCompletionsCompatibleProvider turn-hint prefix immutability", () => {
  it("keeps consecutive Chat Completions requests append-only and places post-tool reminders in a user turn without corrupting JSON tool results", async () => {
    const defaultProvider = gatewayModel({
      env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL: "qwen4-35b" },
    });
    expect(Object.hasOwn(defaultProvider, "keepsTurnHints")).toBe(false);

    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const provider = gatewayModel({
      env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL: "qwen4-35b" },
      keepsTurnHints: true,
      fetch: makeChatToolFetch(bodies, 3),
    });
    expect(provider.keepsTurnHints).toBe(true);

    const output = await runMultiStep(provider, true);
    expect(output.content).toBe("All steps done.");
    expect(bodies).toHaveLength(4);

    // Every request N must be a byte-for-byte prefix of request N+1.
    for (let i = 0; i < bodies.length - 1; i += 1) {
      const before = bodies[i]!.messages;
      const after = bodies[i + 1]!.messages;
      expect(after.length).toBeGreaterThan(before.length);
      expect(after.slice(0, before.length), `request ${i} -> ${i + 1}`).toEqual(before);
    }

    // Inline turn hints are folded into user turns rather than mutating JSON tool payloads or emitting mid-conversation system turns.
    expect(bodies[0]!.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(String(bodies[0]!.messages[1]!.content)).toContain("[CLTH v3.4 AUTONOMOUS EXECUTION]");
    expect(String(bodies[0]!.messages[1]!.content)).toContain("<system-reminder>");
    expect(bodies.every((b) => b.messages.filter((m) => m.role === "system").length === 1)).toBe(
      true,
    );
    expect(bodies[1]!.messages[3]!.role).toBe("tool");
    expect(JSON.parse(String(bodies[1]!.messages[3]!.content))).toEqual({ note: "step-1" });
    expect(bodies[1]!.messages[4]!.role).toBe("user");
    expect(String(bodies[1]!.messages[4]!.content)).toContain("<system-reminder>");
    expect(String(bodies[1]!.messages[4]!.content)).toContain("[MEMORY CONTEXT");
  });

  it("also keeps turn hints append-only on ChatCompletionsCompatibleProvider when compactTurnHints is off", async () => {
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "chat-test",
      model: "qwen4-35b",
      baseUrl: "http://127.0.0.1:9/v1",
      keepsTurnHints: true,
      fetch: makeChatToolFetch(bodies, 2),
    });

    await runMultiStep(provider, false);
    expect(bodies).toHaveLength(3);
    for (let i = 0; i < bodies.length - 1; i += 1) {
      const before = bodies[i]!.messages;
      const after = bodies[i + 1]!.messages;
      expect(after.slice(0, before.length), `request ${i} -> ${i + 1}`).toEqual(before);
    }
  });

  it("supports adaptive providers in auto chat mode and respects keepsTurnHints defaults and opt-out", async () => {
    const defaultAdaptive = createOpenAIAdaptiveProvider({
      id: "adaptive-qwen-default",
      model: "qwen4-35b",
      baseUrl: "http://127.0.0.1:9/v1",
      apiMode: "auto",
    });
    expect(defaultAdaptive.activeTransport).toBe("chat");
    expect(Object.hasOwn(defaultAdaptive, "keepsTurnHints")).toBe(false);

    const chatBodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const adaptive = createOpenAIAdaptiveProvider({
      id: "adaptive-qwen",
      model: "qwen4-35b",
      baseUrl: "http://127.0.0.1:9/v1",
      apiMode: "auto",
      keepsTurnHints: true,
      fetch: makeChatToolFetch(chatBodies, 2),
    });
    expect(adaptive.activeTransport).toBe("chat");
    expect((adaptive as ModelProvider).keepsTurnHints).toBe(true);

    await runMultiStep(adaptive, true);
    expect(chatBodies).toHaveLength(3);
    for (let i = 0; i < chatBodies.length - 1; i += 1) {
      const before = chatBodies[i]!.messages;
      const after = chatBodies[i + 1]!.messages;
      expect(after.slice(0, before.length)).toEqual(before);
    }

    const optOut = createOpenAIAdaptiveProvider({
      id: "opt-out",
      model: "gpt-5",
      baseUrl: "http://127.0.0.1:9/v1",
      apiMode: "auto",
      keepsTurnHints: false,
      fetch: makeChatToolFetch([], 1),
    });
    expect(Object.hasOwn(optOut, "keepsTurnHints")).toBe(false);
  });

  function makeReasoningReplyFetch(
    bodies: Array<{ messages: Array<Record<string, unknown>> }>,
    replies: ReadonlyArray<Record<string, unknown>>,
  ): typeof fetch {
    let call = 0;
    return (async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<Record<string, unknown>>;
        stream?: boolean;
      };
      bodies.push(req);
      const reply = replies[Math.min(call, replies.length - 1)]!;
      call += 1;
      const message = { role: "assistant", ...reply };
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (req.stream !== true) {
        return new Response(
          JSON.stringify({
            id: `r_${call}`,
            choices: [{ index: 0, message, finish_reason: "stop" }],
            usage,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const { role: _role, ...rest } = message;
      return new Response(
        `data: ${JSON.stringify({ id: `r_${call}`, choices: [{ index: 0, delta: { role: "assistant", ...rest }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: `r_${call}`, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
          `data: ${JSON.stringify({ id: `r_${call}`, choices: [], usage })}\n\n` +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;
  }

  it("preserves non-opt-in Chat Completions re-ask message bytes and [user nudge, system BUDGET] ordering", async () => {
    const NUDGE = "Reply now: give your answer or call a tool.";
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "reask-default-cc",
      model: "qwen4-35b",
      baseUrl: "http://127.0.0.1:9/v1",
      fetch: makeReasoningReplyFetch(bodies, [
        { content: "", reasoning_content: "hmm" },
        { content: "", reasoning_content: "still thinking" },
        { content: "Final answer." },
      ]),
    });
    expect(Object.hasOwn(provider, "keepsTurnHints")).toBe(false);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: new InMemoryTraceSink(),
      maxTurns: 3,
    });
    const out = await runtime.run(
      {
        id: "a",
        name: "A",
        instructions: "Answer.",
        model: "reask-default-cc",
        sandbox: { mode: "none" },
      },
      { input: "q" },
    );
    expect(out.content).toBe("Final answer.");
    expect(bodies).toHaveLength(3);
    // Call 1 (turn 0 of maxTurns 3): initial prompt only.
    expect(bodies[0]!.messages.map((m) => m.role)).toEqual(["system", "user"]);
    // Call 2 (turn 1 re-ask at maxTurns 3): user re-ask nudge precedes the transient system [BUDGET] warning.
    expect(bodies[1]!.messages.map((m) => m.role)).toEqual(["system", "user", "user", "system"]);
    expect(bodies[1]!.messages[2]).toEqual({ role: "user", content: NUDGE });
    expect(String(bodies[1]!.messages[3]!.content)).toContain("[BUDGET] 2 turns remain");
    // Call 3 (finalization retry): transient re-ask nudge and [BUDGET] warning are not retained on non-opt-in routes.
    expect(bodies[2]!.messages.map((m) => m.role)).toEqual(["system", "user", "system", "user"]);
    expect(
      bodies.map((b) => [
        b.messages.some((m) => m.content === NUDGE),
        b.messages.some((m) => String(m.content).includes("[BUDGET]")),
      ]),
    ).toEqual([
      [false, false],
      [true, true],
      [false, false],
    ]);
    expect(String(bodies[2]!.messages[2]!.content)).toContain("[FINAL RESPONSE REQUIRED]");
  });

  it("retains shown re-ask nudges and budget warnings in prefix order when keepsTurnHints is enabled", async () => {
    const NUDGE = "Reply now: give your answer or call a tool.";
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "reask-kept-cc",
      model: "qwen4-35b",
      baseUrl: "http://127.0.0.1:9/v1",
      keepsTurnHints: true,
      fetch: makeReasoningReplyFetch(bodies, [
        { content: "", reasoning_content: "hmm" },
        { content: "", reasoning_content: "still thinking" },
        { content: "Final answer." },
      ]),
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: new InMemoryTraceSink(),
      maxTurns: 3,
    });
    const out = await runtime.run(
      {
        id: "a",
        name: "A",
        instructions: "Answer.",
        model: "reask-kept-cc",
        sandbox: { mode: "none" },
      },
      { input: "q" },
    );
    expect(out.content).toBe("Final answer.");
    expect(bodies).toHaveLength(3);
    for (let i = 0; i < bodies.length - 1; i += 1) {
      const before = bodies[i]!.messages;
      const after = bodies[i + 1]!.messages;
      expect(after.length).toBeGreaterThan(before.length);
      expect(after.slice(0, before.length), `request ${i} -> ${i + 1}`).toEqual(before);
    }
    expect(bodies[1]!.messages.map((m) => m.role)).toEqual(["system", "user", "user", "system"]);
    expect(bodies[1]!.messages[2]).toEqual({ role: "user", content: NUDGE });
    expect(String(bodies[1]!.messages[3]!.content)).toContain("[BUDGET] 2 turns remain");
    expect(
      bodies.map((b) => [
        b.messages.some((m) => m.content === NUDGE),
        b.messages.some((m) => String(m.content).includes("[BUDGET]")),
      ]),
    ).toEqual([
      [false, false],
      [true, true],
      [true, true],
    ]);
  });

  it("folds inline reminders after assistant turns into a user turn and masks held secrets", async () => {
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const secret = "sk-test-secret-prefix-987654321";
    const prior = process.env.OMEGA_TEST_HINT_MASK_SECRET;
    process.env.OMEGA_TEST_HINT_MASK_SECRET = secret;
    try {
      const provider = new ChatCompletionsCompatibleProvider({
        id: "mask-test",
        model: "qwen4-35b",
        baseUrl: "http://127.0.0.1:9/v1",
        fetch: makeChatToolFetch(bodies, 0),
      });
      await provider.generate({
        agent: { id: "a", name: "A", instructions: "Rules", model: "mask-test" },
        messages: [
          { role: "system", content: "Rules" },
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Thinking..." },
          {
            role: "system",
            content: `Do not leak ${secret}`,
            metadata: { omegaTurnHint: true, omegaTurnHintInline: true },
          },
        ],
        tools: [],
        modalities: ["text"],
      });
      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.messages.map((m) => m.role)).toEqual([
        "system",
        "user",
        "assistant",
        "user",
      ]);
      const reminder = String(bodies[0]!.messages[3]!.content);
      expect(reminder).toContain("<system-reminder>");
      expect(reminder).not.toContain(secret);
    } finally {
      if (prior === undefined) delete process.env.OMEGA_TEST_HINT_MASK_SECRET;
      else process.env.OMEGA_TEST_HINT_MASK_SECRET = prior;
    }
  });
});
