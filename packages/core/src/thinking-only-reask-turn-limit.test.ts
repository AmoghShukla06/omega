// A thinking-only re-ask never leaves a run worse off than without it: it is sent only when a turn, a model call
// and spend are left for it. On the last turn the run does what it did before the re-ask existed (the finalization retry).
import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { THINKING_ONLY_ANSWER_NUDGE, THINKING_ONLY_NUDGE } from "./thinking-only-reask.js";
import type { AgentSpec, JsonObject } from "./index.js";

type Reply = { readonly content?: string; readonly reasoning?: JsonObject; readonly toolCalls?: JsonObject[] };
const thinking: Reply = { content: "", reasoning: { reasoning_content: "hmm" } };
const answer = (content: string): Reply => ({ content });
const toolCall: Reply = { content: "", toolCalls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] };

function runtimeFor(replies: readonly Reply[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const bodies: JsonObject[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    const reply = replies[Math.min(bodies.length - 1, replies.length - 1)]!;
    const message = { role: "assistant", content: reply.content ?? "", ...(reply.reasoning ?? {}), ...(reply.toolCalls ? { tool_calls: reply.toolCalls } : {}) };
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    const finish = reply.toolCalls ? "tool_calls" : "stop";
    if ((bodies.at(-1) as JsonObject).stream !== true) {
      return new Response(JSON.stringify({ id: "c", choices: [{ index: 0, message, finish_reason: finish }], usage }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const chunk = (delta: JsonObject, reason: string | null) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    const { role: _role, tool_calls, ...rest } = message as JsonObject;
    const delta = { role: "assistant", ...rest, ...(tool_calls ? { tool_calls: (tool_calls as JsonObject[]).map((c, index) => ({ index, ...c })) } : {}) };
    const text = chunk(delta, null) + chunk({}, finish) + `data: ${JSON.stringify({ id: "c", choices: [], usage })}\n\ndata: [DONE]\n\n`;
    return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const provider = new ChatCompletionsCompatibleProvider({ id: "cc-model", model: "cc-model", baseUrl: "https://proxy.invalid/v1", apiKey: "k", fetch: fetchImpl });
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: "lookup", description: "Look up.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, async execute() { return { ok: true }; } }));
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace: new InMemoryTraceSink(), ...extra });
  return { runtime, bodies };
}
const spec = (tools: string[] = []): AgentSpec => ({ id: "a", name: "A", instructions: "Answer.", model: "cc-model", tools, sandbox: { mode: "none" } });
const NUDGES = new Set<unknown>([THINKING_ONLY_NUDGE, THINKING_ONLY_ANSWER_NUDGE]);
const nudged = (bodies: JsonObject[]) => bodies.filter((b) => (b.messages as { content: unknown }[]).some((m) => NUDGES.has(m.content))).length;

describe("thinking-only re-ask keeps the run's caps", () => {
  it("maxTurns 1: a thinking-only reply is not re-asked; the run ends as without the re-ask, with the answer", async () => {
    const { runtime, bodies } = runtimeFor([thinking, answer("A")], { maxTurns: 1 });
    await expect(runtime.run(spec(), { input: "q" })).resolves.toMatchObject({ content: "A" });
    expect(bodies).toHaveLength(2);
    expect(nudged(bodies)).toBe(0);
  });

  it("a tool turn then a thinking-only reply at maxTurns 2 is not re-asked and returns the answer", async () => {
    const { runtime, bodies } = runtimeFor([toolCall, thinking, answer("A")], { maxTurns: 2 });
    await expect(runtime.run(spec(["lookup"]), { input: "q" })).resolves.toMatchObject({ content: "A" });
    expect(bodies).toHaveLength(3);
    expect(nudged(bodies)).toBe(0);
  });

  it("the re-ask budget used up mid-run: three thinking-only replies then an answer returns the answer", async () => {
    const { runtime, bodies } = runtimeFor([thinking, thinking, thinking, answer("A")], { maxTurns: 6 });
    await expect(runtime.run(spec(), { input: "q" })).resolves.toMatchObject({ content: "A" });
    expect(bodies).toHaveLength(4);
    expect(nudged(bodies)).toBe(2);
  });

  it("a re-ask with a turn left succeeds and returns its answer (control)", async () => {
    const { runtime, bodies } = runtimeFor([thinking, answer("Paris.")], { maxTurns: 2 });
    await expect(runtime.run(spec(), { input: "q" })).resolves.toMatchObject({ content: "Paris." });
    expect(bodies).toHaveLength(2);
    expect(nudged(bodies)).toBe(1);
  });

  it("the nudge count is per turn: a second thinking-only turn after a tool turn is re-asked again", async () => {
    const { runtime, bodies } = runtimeFor([thinking, thinking, toolCall, thinking, thinking, answer("A")], { maxTurns: 10 });
    await expect(runtime.run(spec(["lookup"]), { input: "q" })).resolves.toMatchObject({ content: "A" });
    expect(nudged(bodies)).toBe(4);
  });
});
