import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  StructuredResponsesProvider,
  ToolRegistry,
  codexResponsesTransportFlags,
  createProviderFromModel,
  defineTool,
  type ModelProvider,
} from "./index.js";
import { responsesTransportFlags } from "./model-registry/transport-flags.js";
import { unknownModelCapabilitySet } from "./model-registry/capabilities.js";

// The built-in OpenAI Responses routes declare `keepsTurnHints`: a per-turn runtime hint is sent as a `developer` input
// item where it was shown, never appended to `instructions`, so the instructions and the history before the newest
// item stay the same from one request to the next and the prompt cache keeps matching them.

function recordingFetch(bodies: Record<string, any>[]): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>;
    bodies.push(body);
    const n = bodies.length;
    const output =
      n < 3
        ? [
            {
              type: "function_call",
              id: `fc_${n}`,
              call_id: `call_${n}`,
              name: "lookup",
              arguments: "{}",
              status: "completed",
            },
          ]
        : [
            {
              type: "message",
              id: `m_${n}`,
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Done.", annotations: [] }],
            },
          ];
    return Response.json({
      id: `resp_${n}`,
      object: "response",
      model: body.model,
      status: "completed",
      output,
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    });
  }) as typeof fetch;
}

const keeps = (provider: ModelProvider): unknown =>
  Object.getOwnPropertyDescriptor(provider, "keepsTurnHints")?.value;

describe("OpenAI Responses routes keep a turn's hints out of the cached instructions", () => {
  it("declares keepsTurnHints on the openai: route and in the shared Responses transport flags", () => {
    expect(keeps(createProviderFromModel("openai:gpt-5", { apiKey: "placeholder", env: {} }))).toBe(
      true,
    );
    expect(codexResponsesTransportFlags("gpt-5.6-terra").keepsTurnHints).toBe(true);
    expect(codexResponsesTransportFlags("an-unlisted-model").keepsTurnHints).toBe(true);
    expect(responsesTransportFlags(unknownModelCapabilitySet("inferred")).keepsTurnHints).toBe(
      true,
    );
    const fromFlags = new StructuredResponsesProvider({
      id: "codex",
      model: "gpt-5.6-terra",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      ...codexResponsesTransportFlags("gpt-5.6-terra"),
    });
    expect(keeps(fromFlags)).toBe(true);
    // A direct construction still declares nothing unless asked.
    expect(
      Object.hasOwn(
        new StructuredResponsesProvider({
          id: "plain",
          model: "gpt-5",
          baseUrl: "https://api.openai.com/v1",
        }),
        "keepsTurnHints",
      ),
    ).toBe(false);
  });

  it("keeps instructions the same on every request of a hinted tool loop on the openai: route", async () => {
    const bodies: Record<string, any>[] = [];
    const provider = createProviderFromModel("openai:gpt-5", {
      apiKey: "placeholder",
      env: {},
      fetch: recordingFetch(bodies),
    });
    const tool = defineTool({
      name: "lookup",
      description: "Looks a thing up.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "found it",
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool),
      maxTurns: 3,
      streaming: "off",
    });
    const result = await runtime.run(
      { id: "a", name: "A", instructions: "Be brief.", model: provider.id, tools: ["lookup"] },
      { input: "Look it up." },
    );
    expect(result.content).toBe("Done.");
    expect(bodies).toHaveLength(3);
    const developer = (body: Record<string, any>) =>
      (body.input as { role?: string; content?: unknown }[]).filter(
        (item) => item.role === "developer",
      );
    expect(bodies.some((body) => JSON.stringify(developer(body)).includes("[BUDGET]"))).toBe(true);
    for (const body of bodies) {
      expect(body.instructions).toBe(bodies[0]!.instructions);
      expect(String(body.instructions)).not.toContain("[BUDGET]");
    }
    // Each request's input begins with the previous request's input: a shown hint stays where it was.
    for (let index = 1; index < bodies.length; index += 1) {
      const before = bodies[index - 1]!.input as unknown[];
      expect((bodies[index]!.input as unknown[]).slice(0, before.length)).toEqual(before);
    }
  });
});
