import { describe, expect, it, vi } from "vitest";
import { EchoModelProvider } from "./models.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import { protectProviderMessageOrigin } from "./provider-secret-mask.js";
import type { Message, ModelRequest } from "./types.js";

function makeHint(content: string): Message {
  return protectProviderMessageOrigin(
    { role: "user", content, metadata: { origin: "prompt-cache-hint" } },
    "prompt-cache-hint"
  );
}

describe("Gemini consecutive user-text coalescing and EchoModelProvider protected-origin", () => {
  it("coalesces consecutive text-only user messages into a single user content in Vertex Gemini generate and stream", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const provider = createVertexGeminiStreamingProvider({
      project: "test-proj",
      location: "us-central1",
      model: "gemini-2.5-flash",
      tokenSource: async () => "ya29.test-token-1234567890",
      fetch: fetchImpl
    });

    const req: ModelRequest = {
      agent: { id: "a", name: "a", instructions: "sys", model: "gemini-2.5-flash" },
      messages: [
        { role: "system", content: "sys" },
        makeHint("hint-1"),
        makeHint("hint-2"),
        { role: "user", content: "caller-question" }
      ]
    };
    await provider.generate(req);
    const body = bodies[0] as { contents: Array<{ role: string; parts: Array<{ text?: string }> }> };
    expect(body.contents).toHaveLength(1);
    expect(body.contents[0]!.role).toBe("user");
    expect(body.contents[0]!.parts.map((p) => p.text)).toEqual(["hint-1", "hint-2", "caller-question"]);

    // Also verify streaming provider uses the same coalesced contents
    const streamBodies: unknown[] = [];
    const streamFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      streamBodies.push(JSON.parse(String(init?.body ?? "{}")));
      const sse = `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`;
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const streamProvider = createVertexGeminiStreamingProvider({
      project: "test-proj",
      location: "us-central1",
      model: "gemini-2.5-flash",
      tokenSource: async () => "ya29.test-token-1234567890",
      fetch: streamFetch
    });
    for await (const _ev of streamProvider.stream!(req)) {
      // drain
    }
    const streamBody = streamBodies[0] as { contents: Array<{ role: string; parts: Array<{ text?: string }> }> };
    expect(streamBody.contents).toEqual(body.contents);
  });

  it("EchoModelProvider answers the last caller user message, ignoring protected-origin user messages", async () => {
    const echo = new EchoModelProvider();
    const res = await echo.generate({
      agent: { id: "a", name: "a", instructions: "sys", model: "echo" },
      messages: [
        { role: "user", content: "real caller prompt" },
        makeHint("internal protected hint")
      ]
    });
    expect(res.content).toContain("real caller prompt");
    expect(res.content).not.toContain("internal protected hint");
  });
});
