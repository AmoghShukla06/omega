import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, StructuredResponsesProvider } from "./models.js";
import type { ModelRequest } from "./types.js";

type Protocol = "chat-completions" | "responses";
type Mode = "generate" | "stream";
type CapturedRequest = {
  url: string;
  method: string | undefined;
  body: BodyInit | null | undefined;
  entries: [string, string][];
  headers: Headers;
};

const request: ModelRequest = {
  agent: { id: "header-test", name: "Header test", instructions: "Reply briefly.", model: "header-test" },
  messages: [{ role: "user", content: "Hello." }],
  tools: []
};

async function capture(
  protocol: Protocol,
  mode: Mode,
  defaultHeaders?: Record<string, string>,
  token?: () => Promise<string>,
  requestOverride: ModelRequest = request
): Promise<CapturedRequest> {
  const calls: CapturedRequest[] = [];
  const options = {
    id: "header-test",
    model: "header-test",
    baseUrl: "https://headers.example.test/v1",
    apiKey: "fixture-provider-key",
    ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
    ...(token !== undefined ? { token } : {}),
    fetch: (async (url, init) => {
      const raw = init?.headers;
      const entries: [string, string][] = raw instanceof Headers
        ? [...raw.entries()]
        : Array.isArray(raw) ? raw : Object.entries(raw ?? {});
      calls.push({ url: String(url), method: init?.method, body: init?.body, entries, headers: new Headers(raw) });
      const reply = protocol === "chat-completions"
        ? { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }
        : { id: "fixture-response", status: "completed", output: [] };
      if (mode === "generate") return Response.json(reply);
      const event = protocol === "chat-completions"
        ? { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }
        : { type: "response.completed", response: reply };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" }
      });
    }) as typeof fetch
  };
  const provider = protocol === "chat-completions"
    ? new ChatCompletionsCompatibleProvider(options)
    : new StructuredResponsesProvider(options);
  if (mode === "generate") {
    await provider.generate(requestOverride);
  } else {
    for await (const event of provider.stream(requestOverride)) void event;
  }
  expect(calls).toHaveLength(1);
  return calls[0]!;
}

function expectSingleHeader(sent: CapturedRequest, name: string, value: string): void {
  const matches = sent.entries.filter(([key]) => key.toLowerCase() === name.toLowerCase());
  expect(matches).toHaveLength(1);
  expect(matches[0]![1]).toBe(value);
  expect(sent.headers.get(name)).toBe(value);
}

for (const protocol of ["chat-completions", "responses"] as const) {
  for (const mode of ["generate", "stream"] as const) {
    describe(`${protocol} ${mode}: defaultHeaders`, () => {
      it.each(["authorization", "Authorization", "aUtHoRiZaTiOn"])(
        "replaces the provider authorization with %s",
        async (name) => {
          const sent = await capture(protocol, mode, { [name]: "Bearer fixture-custom" });
          expectSingleHeader(sent, "authorization", "Bearer fixture-custom");
          expectSingleHeader(sent, "content-type", "application/json");
        }
      );

      it.each(["content-type", "Content-Type"])(
        "replaces the provider content type with %s",
        async (name) => {
          const sent = await capture(protocol, mode, { [name]: "application/x-custom" });
          expectSingleHeader(sent, "content-type", "application/x-custom");
          expectSingleHeader(sent, "authorization", "Bearer fixture-provider-key");
        }
      );

      it("adds a distinct x-trace-id without changing the endpoint, method, or body", async () => {
        const baseline = await capture(protocol, mode);
        const sent = await capture(protocol, mode, { "x-trace-id": "fixture-trace" });
        expectSingleHeader(sent, "x-trace-id", "fixture-trace");
        expect(sent.entries.filter(([name]) => name !== "x-trace-id")).toEqual(baseline.entries);
        expect({ url: sent.url, method: sent.method, body: sent.body }).toEqual({
          url: baseline.url, method: baseline.method, body: baseline.body
        });
        expect(sent.url).toBe(`https://headers.example.test/v1/${protocol === "responses" ? "responses" : "chat/completions"}`);
        expect(sent.method).toBe("POST");
      });

      it("resolves a session header template on every request", async () => {
        const sent = await capture(protocol, mode, { "x-conversation-id": "{session_id}" }, undefined, {
          ...request,
          promptCache: { key: "omega-sess-header-test" }
        } as ModelRequest);
        expectSingleHeader(sent, "x-conversation-id", "omega-sess-header-test");
        if (protocol === "chat-completions") {
          expect(JSON.parse(String(sent.body))).toMatchObject({ prompt_cache_key: "omega-sess-header-test" });
        }
      });

      it("does not send an unresolved session header template", async () => {
        const sent = await capture(protocol, mode, { "x-conversation-id": "{session_id}" });
        expect(sent.headers.has("x-conversation-id")).toBe(false);
      });

      it("preserves the exact built-in headers when defaultHeaders is absent", async () => {
        const sent = await capture(protocol, mode);
        const expected: [string, string][] = [["content-type", "application/json"]];
        if (mode === "stream" && protocol === "chat-completions") expected.push(["accept", "text/event-stream"]);
        expected.push(["authorization", "Bearer fixture-provider-key"]);
        if (mode === "stream" && protocol === "responses") expected.push(["accept", "text/event-stream"]);
        expect(sent.entries).toEqual(expected);
      });

      it("uses the last default when an extra header is repeated with different casing", async () => {
        const defaults = { "X-Trace-Id": "fixture-first", "x-trace-id": "fixture-last" };
        const sent = await capture(protocol, mode, defaults);
        expectSingleHeader(sent, "x-trace-id", "fixture-last");
        expect(defaults).toEqual({ "X-Trace-Id": "fixture-first", "x-trace-id": "fixture-last" });
      });

      it("replaces authorization from a dynamic token without changing token precedence", async () => {
        let tokenCalls = 0;
        const token = async () => { tokenCalls += 1; return "fixture-dynamic-token"; };
        const baseline = await capture(protocol, mode, undefined, token);
        expectSingleHeader(baseline, "authorization", "Bearer fixture-dynamic-token");
        const sent = await capture(protocol, mode, { Authorization: "Bearer fixture-custom" }, token);
        expectSingleHeader(sent, "authorization", "Bearer fixture-custom");
        expect(tokenCalls).toBe(2);
      });

      if (mode === "stream") {
        it.each(["accept", "Accept"])("replaces the streaming accept header with %s", async (name) => {
          const sent = await capture(protocol, mode, { [name]: "text/x-custom-stream" });
          expectSingleHeader(sent, "accept", "text/x-custom-stream");
        });
      }
    });
  }
}
