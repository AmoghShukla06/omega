/**
 * The conformance-kit builder must build its provider from EVERY provider option it accepts, not from a
 * fixed list: a kit run with only `token` used to send no Authorization header.
 */
import { OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentSpec } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  createOmegaResponseModelProvider,
  createOmegaResponseModelProviderConformanceKitOptions,
  runOmegaResponseModelProviderConformanceKit
} from "./index.js";

type WireCall = { readonly headers: Record<string, string>; readonly body: Record<string, unknown> };

// Core masks the sent credential in HTTP-error diagnostics, so the leak these tests need is a provider that
// echoes the credential in a successful reply: only the kit's live redaction list can catch that.
function responsesEcho(text: (authorization: string) => string): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => Response.json({
    id: "resp_echo",
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: text((init?.headers as Record<string, string>).authorization!) }] }]
  })) as typeof fetch;
}

function responsesFetch(calls: WireCall[]): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: JSON.parse(String(init?.body)) as Record<string, unknown>
    });
    return Response.json({
      id: "resp_1",
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 }
    });
  }) as typeof fetch;
}

describe("responses conformance-kit builder forwards provider options", () => {
  it("redacts every callback token from evidence, including tokens used after building the kit", async () => {
    const tokens = ["fixture-response-token-one", "fixture-response-token-two"];
    let call = 0;
    const options = createOmegaResponseModelProviderConformanceKitOptions({
      baseUrl: "http://127.0.0.1/v1",
      model: "fixture",
      live: true,
      token: async () => tokens[Math.min(call++, 1)]!,
      fetch: responsesEcho((authorization) => `echo ${authorization}; previous=${tokens[0]}`)
    });
    const { runOmegaModelProviderConformanceKit } = await import("@omega/model-provider-adapter");
    for (let index = 0; index < 2; index += 1) {
      const result = await runOmegaModelProviderConformanceKit(options);
      for (const token of tokens) expect(JSON.stringify(result)).not.toContain(token);
      expect(result.report.gates.find((gate) => gate.id === "no_secret_values")?.status).toBe("failed");
    }
    expect(options.redactionSecrets).toEqual(expect.arrayContaining(tokens));
  });

  it("redacts a rotating callback token through the one-call runOmegaResponseModelProviderConformanceKit as well", async () => {
    let call = 0;
    const secret = (n: number) => `fixture-response-one-call-token-${n}`;
    const result = await runOmegaResponseModelProviderConformanceKit({
      baseUrl: "http://127.0.0.1/v1",
      model: "fixture",
      live: true,
      token: async () => secret((call += 1)),
      fetch: responsesEcho((authorization) => `echo ${authorization}`)
    });
    expect(call).toBeGreaterThan(0);
    for (let n = 1; n <= call; n += 1) expect(JSON.stringify(result)).not.toContain(secret(n));
    expect(result.report.gates.find((gate) => gate.id === "no_secret_values")?.status).toBe("failed");
  });

  it("token and provider metadata reach the wire", async () => {
    const calls: WireCall[] = [];
    await runOmegaResponseModelProviderConformanceKit({
      baseUrl: "http://gateway.test/v1",
      model: "gpt-test",
      live: true,
      fetch: responsesFetch(calls),
      token: () => "rotating-token",
      parallelToolCalls: false
    });
    expect(calls[0]?.headers.authorization).toBe("Bearer rotating-token");
  });

  it("kit-only options stay with the kit and do not leak into the provider", () => {
    const options = createOmegaResponseModelProviderConformanceKitOptions({
      baseUrl: "http://gateway.test/v1",
      model: "m",
      timeoutMs: 1234,
      prompt: "say ok",
      parallelToolCalls: false
    });
    expect(options.timeoutMs).toBe(1234);
    expect(options.prompt).toBe("say ok");
    expect("parallelToolCalls" in options).toBe(false);
  });

  it("streamIntegrity stays with the kit and runs its stream-integrity gate", async () => {
    const streamIntegrity = {
      wire: "openai-responses" as const,
      createProvider: (fetch: typeof globalThis.fetch) => createOmegaResponseModelProvider({ baseUrl: "http://127.0.0.1/v1", model: "m", fetch })
    };
    const options = createOmegaResponseModelProviderConformanceKitOptions({ baseUrl: "http://127.0.0.1/v1", model: "m", streamIntegrity, fetch: responsesFetch([]) });
    expect(options.streamIntegrity).toBe(streamIntegrity);
    const result = await runOmegaResponseModelProviderConformanceKit({ baseUrl: "http://127.0.0.1/v1", model: "m", streamIntegrity, fetch: responsesFetch([]) });
    expect(result.report.gates.find((gate) => gate.id === "model_provider_stream_integrity")?.status).toBe("passed");
  });
});

describe("a stored conversation through the packaged provider", () => {
  it("sends a tool result whose call only the conversation holds", async () => {
    const calls: WireCall[] = [];
    const provider = createOmegaResponseModelProvider({
      id: "stored", model: "m", baseUrl: "https://example.test/v1", conversation: "conv_1", fetch: responsesFetch(calls)
    });
    const agent = { id: "a", name: "A", instructions: "Help.", model: "stored" } as AgentSpec;
    await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), streaming: "off" })
      .run(agent, { input: "Continue.", history: [{ role: "tool", toolCallId: "call_1", content: "FOUND" }] });
    expect(calls[0]!.body.input).toContainEqual({ type: "function_call_output", call_id: "call_1", output: "FOUND" });
  });

  it("does not claim a stored conversation when none is set", () => {
    const provider = createOmegaResponseModelProvider({ id: "plain", model: "m", baseUrl: "https://example.test/v1" });
    expect(provider).not.toHaveProperty("holdsConversation");
  });
});
