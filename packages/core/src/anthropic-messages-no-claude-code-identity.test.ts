// The Anthropic provider adds the subscription OAuth beta only when its caller opts in. It never
// presents itself as Claude Code. A local fake `fetch` records each request; nothing leaves the process.
import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import { AnthropicMessagesProvider, type AnthropicAuthMode, type ModelRequest } from "./index.js";

// The exact strings the provider used to send. Kept here as literals so this test can never import them.
const OLD_SYSTEM_BLOCK = "You are Claude Code, Anthropic's official CLI for Claude.";
const OLD_BETA_HEADER = "oauth-2025-04-20";

interface CapturedRequest {
  readonly headers: Record<string, string>;
  readonly body: string;
}

const MESSAGE_BODY = {
  id: "msg_1",
  model: "claude-test",
  content: [{ type: "text", text: "ok" }],
  usage: { input_tokens: 5, output_tokens: 1 }
};

const STREAM_EVENTS = [
  { type: "message_start", message: { id: "msg_2", model: "claude-test", usage: { input_tokens: 3 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" }
];

function request(): ModelRequest {
  return {
    agent: { id: "tester", instructions: "test" } as unknown as ModelRequest["agent"],
    messages: [
      { role: "system", content: "House rules." },
      { role: "user", content: "hi" }
    ],
    tools: [],
    modalities: ["text"]
  };
}

function provider(authMode: AnthropicAuthMode, requests: CapturedRequest[]): AnthropicMessagesProvider {
  return new AnthropicMessagesProvider({
    id: "anthropic",
    model: "claude-test",
    authMode, promptCacheTtl: false, contextManagement: false, serverTools: {},
    ...(authMode === "oauth" ? { betas: [OLD_BETA_HEADER] } : {}),
    token: () => "test-token",
    // Set on purpose: it used to choose the version in a `claude-code/<version>` user-agent.
    clientVersion: "9.9.9",
    fetch: (async (_url: string, init: RequestInit) => {
      const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      requests.push({ headers, body: String(init.body) });
      if (headers.accept === "text/event-stream") {
        const text = STREAM_EVENTS.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
        return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify(MESSAGE_BODY), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch
  });
}

async function sendBoth(authMode: AnthropicAuthMode): Promise<CapturedRequest[]> {
  const requests: CapturedRequest[] = [];
  const claude = provider(authMode, requests);
  await claude.generate(request());
  for await (const _event of claude.stream(request())) {
    // drain
  }
  expect(requests).toHaveLength(2);
  return requests;
}

describe("Anthropic provider: no request presents itself as Claude Code", () => {
  it("oauth mode sends the caller-selected OAuth beta header, on generate and stream", async () => {
    for (const sent of await sendBoth("oauth")) {
      expect(sent.headers["anthropic-beta"] ?? "").toContain(OLD_BETA_HEADER);
    }
  });

  it("oauth mode sends no claude-code user-agent, even with clientVersion set", async () => {
    for (const sent of await sendBoth("oauth")) {
      expect(sent.headers["user-agent"] ?? "").not.toMatch(/claude-code/i);
    }
  });

  it("oauth mode adds no Claude Code system block: the agent's own system prompt is the only system text", async () => {
    for (const sent of await sendBoth("oauth")) {
      expect(sent.body).not.toContain(OLD_SYSTEM_BLOCK);
      expect((JSON.parse(sent.body) as { system: unknown }).system).toEqual([{ type: "text", text: "House rules." }]);
    }
  });

  it("apiKey mode carries none of the three either", async () => {
    for (const sent of await sendBoth("apiKey")) {
      expect(sent.headers["anthropic-beta"]).toBeUndefined();
      expect(sent.headers["user-agent"]).toBeUndefined();
      expect(sent.body).not.toContain(OLD_SYSTEM_BLOCK);
    }
  });

  it("oauth mode still works as a bearer-token mode: Authorization: Bearer, no x-api-key", async () => {
    for (const sent of await sendBoth("oauth")) {
      expect(sent.headers.authorization).toBe("Bearer test-token");
      expect(sent.headers["x-api-key"]).toBeUndefined();
    }
  });

  it("@omega/core exports neither the Claude Code system block nor a forced identity", () => {
    const exported = Object.values(core).filter((value): value is string => typeof value === "string");
    expect(exported).not.toContain(OLD_SYSTEM_BLOCK);
  });
});
