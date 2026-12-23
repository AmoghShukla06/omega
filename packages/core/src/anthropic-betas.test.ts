import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest, type ModelStreamEvent } from "./index.js";

// The `betas` option on the Anthropic Messages provider: it is sent as one comma-separated `anthropic-beta` header
// (https://docs.anthropic.com/en/api/beta-headers), without duplicates and in the order given.

const request: ModelRequest = {
  agent: { id: "betas", name: "Betas", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "Hello." }],
  modalities: ["text"]
};

function sse(): Response {
  const events = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" }
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function anthropic(options: Partial<AnthropicMessagesOptions> & Record<string, unknown> = {}) {
  const headers: Record<string, string>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    headers.push({ ...(init?.headers as Record<string, string>) });
    if ((JSON.parse(String(init?.body)) as { stream?: boolean }).stream) return sse();
    return Response.json({
      id: "msg_1", model: "test", role: "assistant", content: [{ type: "text", text: "done" }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }
    });
  });
  const build = () => new AnthropicMessagesProvider({
    id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options
  } as AnthropicMessagesOptions);
  return { build, fetch, headers };
}

async function drain(stream: AsyncIterable<ModelStreamEvent>): Promise<void> {
  for await (const _event of stream) void _event;
}

describe("Anthropic betas option", () => {
  it("sends the betas as one anthropic-beta header on generate", async () => {
    const t = anthropic({ betas: ["a", "b"] });
    await t.build().generate(request);
    expect(t.headers[0]?.["anthropic-beta"]).toBe("a,b");
  });

  it("sends the betas as one anthropic-beta header on stream", async () => {
    const t = anthropic({ betas: ["a", "b"] });
    await drain(t.build().stream!(request));
    expect(t.headers[0]?.["anthropic-beta"]).toBe("a,b");
  });

  it("removes duplicates and keeps the first-seen order", async () => {
    const t = anthropic({ betas: ["b", "a", "b", "c", "a"] });
    await t.build().generate(request);
    expect(t.headers[0]?.["anthropic-beta"]).toBe("b,a,c");
  });

  it("sends the header in oauth mode too", async () => {
    const t = anthropic({ authMode: "oauth", betas: ["a"] });
    await t.build().generate(request);
    expect(t.headers[0]?.["anthropic-beta"]).toBe("a");
    expect(t.headers[0]?.authorization).toBe("Bearer unused");
  });

  it("merges a defaultHeaders anthropic-beta value (the CLI code-worker) without duplicates", async () => {
    const t = anthropic({ betas: ["a", "b"], defaultHeaders: { "anthropic-beta": "b,c" } });
    await t.build().generate(request);
    expect(t.headers[0]?.["anthropic-beta"]).toBe("a,b,c");
    expect(Object.keys(t.headers[0] ?? {}).filter((name) => name.toLowerCase() === "anthropic-beta")).toHaveLength(1);
  });

  it("resolves a session header template from the request cache key", async () => {
    const t = anthropic({ defaultHeaders: { "x-conversation-id": "{session_id}" } });
    await t.build().generate({ ...request, promptCache: { key: "omega-anthropic-session" } });
    expect(t.headers[0]?.["x-conversation-id"]).toBe("omega-anthropic-session");
  });

  it("merges a differently cased defaultHeaders name into one header", async () => {
    const t = anthropic({ betas: ["a"], defaultHeaders: { "Anthropic-Beta": "c" } });
    await t.build().generate(request);
    const names = Object.keys(t.headers[0] ?? {}).filter((name) => name.toLowerCase() === "anthropic-beta");
    expect(names).toHaveLength(1);
    expect(t.headers[0]?.[names[0]!]).toBe("a,c");
  });

  it("(control) a defaultHeaders anthropic-beta alone is sent as given", async () => {
    const t = anthropic({ defaultHeaders: { "anthropic-beta": "context-1m-2025-08-07" } });
    await t.build().generate(request);
    expect(t.headers[0]?.["anthropic-beta"]).toBe("context-1m-2025-08-07");
  });

  it("(control) no option sends no anthropic-beta header", async () => {
    const t = anthropic();
    await t.build().generate(request);
    expect(Object.keys(t.headers[0] ?? {}).some((name) => name.toLowerCase() === "anthropic-beta")).toBe(false);
    expect(t.headers[0]).toEqual({ "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "unused" });
  });

  it("(control) an empty array sends no header", async () => {
    const t = anthropic({ betas: [] });
    expect(() => t.build()).not.toThrow();
    await t.build().generate(request);
    expect(Object.keys(t.headers[0] ?? {}).some((name) => name.toLowerCase() === "anthropic-beta")).toBe(false);
  });

  it("is a snapshot: changing the array afterwards does not change the header", async () => {
    const betas = ["a"];
    const t = anthropic({ betas });
    const provider = t.build();
    betas.push("late");
    await provider.generate(request);
    expect(t.headers[0]?.["anthropic-beta"]).toBe("a");
  });

  it.each([
    ["a string", "a,b"],
    ["an object", {}],
    ["null", null],
    ["a non-string entry", ["a", 1]],
    ["an empty string", ["a", ""]],
    ["a comma", ["a,b"]],
    ["a space", ["a b"]],
    ["a tab", ["a\tb"]],
    ["a newline", ["a\nb"]]
  ])("refuses %s at construction", (_name, betas) => {
    expect(() => anthropic({ betas }).build()).toThrow(TypeError);
  });

  it("(control) a betas value on Object.prototype is never read", async () => {
    const t = anthropic();
    Object.defineProperty(Object.prototype, "betas", { value: ["polluted"], configurable: true, writable: true });
    try {
      await t.build().generate(request);
    } finally {
      delete (Object.prototype as Record<string, unknown>)["betas"];
    }
    expect(Object.keys(t.headers[0] ?? {}).some((name) => name.toLowerCase() === "anthropic-beta")).toBe(false);
  });
});
