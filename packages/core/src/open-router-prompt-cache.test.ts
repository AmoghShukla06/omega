import { expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import type { ModelRequest } from "./types.js";

const router = "https://openrouter.ai/api/v1";
const model = "anthropic/claude-sonnet-4";
const marker = { cache_control: { type: "ephemeral" } };
const prompts = [
  { role: "system", content: "First system." }, { role: "system", content: "Second system." },
  { role: "user", content: "Earlier question." }, { role: "assistant", content: "Earlier answer." },
  { role: "user", content: "Latest." },
] satisfies ModelRequest["messages"];
const tools = ["first", "last"].map((name) => ({ name, description: name, inputSchema: { type: "object" } }));
type Breakpoint = "system" | "lastMessage" | "tools";
function input(breakpoints?: Breakpoint[]): ModelRequest {
  return { agent: { id: "fixture", name: "Fixture", instructions: "", model }, messages: prompts, modalities: ["text"], tools,
    ...(breakpoints ? { promptCache: { breakpoints } } : {}) };
}

// Capture the serialized POST, never contact the service. The same body builder serves stream and generate.
async function wire(request: ModelRequest, selected = model, baseUrl = router, stream = false, models?: string[]) {
  let bytes = "";
  const provider = new ChatCompletionsCompatibleProvider({ id: "fixture", baseUrl, model: selected, ...(models ? { openRouter: { models } } : {}), fetch: async (_, init) => {
    bytes = String(init?.body);
    if (stream) return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    return Response.json({ choices: [{ message: { content: "done" } }] });
  } });
  if (stream) { for await (const _event of provider.stream(request)) { /* drain */ } }
  else await provider.generate(request);
  return bytes;
}
// Direct OpenRouter requests with tools also ask for providers that support every parameter.
function expected(selected: string, at?: Breakpoint, direct = true, defaultBreakpoints: readonly Breakpoint[] = []) {
  return JSON.stringify({ model: selected,
    messages: prompts.map(({ role, content }, i) => ({ role, content: (defaultBreakpoints.includes("system") && i === 1) || (at === "system" && i === 1) || (defaultBreakpoints.includes("lastMessage") && i === 4) || (at === "lastMessage" && i === 4)
      ? [{ type: "text", text: content, ...marker }] : content })),
    tools: tools.map(({ name, description, inputSchema }, i) => ({ type: "function", function: { name, description, parameters: inputSchema },
      ...((defaultBreakpoints.includes("tools") || at === "tools") && i === 1 ? marker : {}) })),
    ...(direct ? { provider: { require_parameters: true } } : {}) });
}

it.each(["system", "lastMessage", "tools"] as const)("marks only the requested %s breakpoint on routed Anthropic requests", async (at) => {
  expect(await wire(input())).toBe(expected(model, undefined, true, ["system", "tools", "lastMessage"]));
  expect(await wire(input([]))).toBe(expected(model));
  const request = input([at, at]), before = JSON.stringify(request);
  expect(await wire(request, model, `${router}/`)).toBe(expected(model, at));
  expect(JSON.stringify(request)).toBe(before);
});

it("does not add the agent-loop default to a one-shot OpenRouter request", async () => {
  const request: ModelRequest = {
    ...input(),
    messages: [{ role: "user", content: "One shot." }],
    tools: []
  };
  const body = JSON.parse(await wire(request));
  expect(body.messages).toEqual([{ role: "user", content: "One shot." }]);
  expect(body).not.toHaveProperty("tools");
});

it("marks Gemini text parts but leaves other vendors and non-OpenRouter endpoints byte-identical", async () => {
  const selected = "google/gemini-2.5-pro";
  for (const other of ["openai/gpt-4o", "google/gemma-3-27b-it", "vendor/anthropic/model"]) {
    expect(await wire(input(["system"]), other)).toBe(expected(other));
  }
  expect(await wire(input(["system"]), model, "https://proxy.invalid/api/v1")).toBe(expected(model, undefined, false));
  const off = input(["system"]);
  expect(await wire({ ...off, agent: { ...off.agent, promptCaching: false } }, selected)).toBe(expected(selected));
  expect(await wire(input(["lastMessage"]), selected)).toBe(expected(selected, "lastMessage"));
});

it.each(["generate", "stream"] as const)("honors inherited promptCaching: false for routed Gemini in %s", async (mode) => {
  const selected = "google/gemini-2.5-pro";
  const validAgent = { ...input().agent, model: selected };
  const send = (request: ModelRequest) => wire(request, selected, router, mode === "stream");
  const unmarked = await send({ ...input([]), agent: validAgent });
  expect(unmarked).not.toContain('"cache_control"');
  const agent = Object.assign(Object.create({ promptCaching: false }), validAgent);
  expect(await send({ ...input(["lastMessage"]), agent })).toBe(unmarked);
});

it("marks the final eligible text part while streaming without changing image parts", async () => {
  const request: ModelRequest = { ...input(["lastMessage"]), messages: [{ role: "user", content: [
    { type: "text", text: "Describe this." }, { type: "image", url: "https://example.invalid/x.png" }
  ] }] };
  const before = JSON.stringify(request);
  const body = JSON.parse(await wire(request, model, router, true));
  expect(body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Describe this.", ...marker },
    { type: "image_url", image_url: { url: "https://example.invalid/x.png" } }] }]);
  expect(JSON.stringify(request)).toBe(before);
});

it("places the last-message marker on tool result text, preserving the call ID", async () => {
  const request: ModelRequest = { ...input(["lastMessage"]), messages: [{ role: "tool", toolCallId: "call-id", content: "result" }] };
  expect(JSON.parse(await wire(request)).messages).toEqual([{ role: "tool", tool_call_id: "call-id", content: [
    { type: "text", text: "result", ...marker }
  ] }]);
});

it("gates routed cache markers on the final POST origin and path without broadening native options", async () => {
  const equivalent = "https://OPENROUTER.AI:443/api/v1";
  const attribution = { openRouterAttribution: { user: "fixture-only" } };
  const marked = { ...input(["system"]), ...attribution };
  const unmarked = { ...input([]), ...attribution };
  for (const stream of [false, true]) {
    const suffix = stream ? { stream: true, stream_options: { include_usage: true } } : {};
    const bytes = (at?: Breakpoint, direct = true) => JSON.stringify({ ...JSON.parse(expected(model, at, direct)), ...suffix });
    // Attribution follows the existing native-options gate, not the marker gate.
    expect(await wire(unmarked, model, equivalent, stream)).toBe(bytes(undefined, false)); // the native-options gate is exact, so no provider field
    for (const other of ["https://openrouter.ai.example.invalid/api/v1", `${router}?unused=1`]) {
      expect(await wire(marked, model, other, stream)).toBe(bytes(undefined, false));
    }
    expect(await wire(marked, model, equivalent, stream)).toBe(bytes("system", false));
  }
});

it("keeps the system breakpoint off the wire when an OpenRouter fallback is ineligible", async () => {
  for (const stream of [false, true]) {
    for (const fallback of ["openai/gpt-4o-mini", "anthropic/claude-opus-4", "google/gemini-2.5-pro"]) {
      const models = [model, fallback];
      const send = (request: ModelRequest) => wire(request, model, router, stream, models);
      const unmarked = await send(input());
      const defaultBreakpoints = fallback.startsWith("anthropic/")
        ? ["system", "tools", "lastMessage"] as const
        : [] as const; // a Gemini fallback turns the default off, as any other vendor's does
      const unmarkedBody = JSON.parse(unmarked) as Record<string, unknown>;
      delete unmarkedBody.stream;
      delete unmarkedBody.stream_options;
      expect(unmarkedBody).toEqual({ ...JSON.parse(expected(model, undefined, true, defaultBreakpoints)), models });
      const noCache = await send(input([]));
      const requested = await send(input(["system"]));
      if (fallback.startsWith("anthropic/")) {
        expect(JSON.parse(requested)).toEqual({ ...JSON.parse(unmarked), ...JSON.parse(expected(model, "system")) });
      } else {
        expect(requested).toBe(noCache);
      }
      if (fallback.startsWith("google/")) {
        expect(JSON.parse(await send(input(["system", "tools", "lastMessage"])))).toEqual({
          ...JSON.parse(unmarked), ...JSON.parse(expected(model, "lastMessage"))
        });
      }
    }
  }
});

it("restricts routed Gemini to the last-message breakpoint in generate and stream", async () => {
  const selected = "google/gemini-2.5-pro";
  for (const stream of [false, true]) {
    const send = (request: ModelRequest) => wire(request, selected, router, stream);
    const unmarked = await send(input());
    expect(unmarked).not.toContain('"cache_control"'); // Gemini alone gets no default: it caches by itself, and a marker is a paid write
    const all = await send(input(["system", "lastMessage", "tools"]));
    expect(JSON.parse(all)).toEqual({ ...JSON.parse(unmarked), ...JSON.parse(expected(selected, "lastMessage")) });
    const noCache = await send(input([]));
    expect(unmarked).toBe(noCache);
    expect(await send(input(["system", "tools"]))).toBe(noCache);
    const off = input(["lastMessage"]);
    expect(await send({ ...off, agent: { ...off.agent, promptCaching: false } })).toBe(noCache);
  }
});
