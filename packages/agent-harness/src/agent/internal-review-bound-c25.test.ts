// Fake transport/request captures, never live inference.
import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider,
  createVertexGeminiStreamingProvider, gatewayModel, modelCapabilitySetFrom, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  type ModelProvider, type ModelRequest, type RuntimeContextManager,
} from "@omega/core";
import { buildOrgans } from "./organs.js";
import { fullProfile } from "./profiles.js";

const INPUT = {
  task: "Fix the range bound", claimedSolution: "Fixed the bound and ran the tests.",
  evidence: "range.test.ts passed",
};
const MAIN: ModelRequest = {
  agent: { id: "main-control", name: "Main", instructions: "Answer the task.", model: "fixture" },
  messages: [{ role: "user", content: "Explain the range." }], tools: [], modalities: ["text"],
};
const STAGES = ["skeptic", "metacognition"] as const;
type Stage = typeof STAGES[number];

async function monitor(manager: RuntimeContextManager): Promise<void> {
  const result = await manager.reviewTurn({
    turn: 4, anchor: { systemPrompt: "Follow the task.", goal: INPUT.task, constraints: [] },
    messages: [{ role: "user", content: INPUT.task }], estTokens: 9000,
    repeatCount: 4, repeatedToolKey: "check-range", turnsSinceCoreProgress: 4,
    rotSignals: [], sandboxId: "fixture", lastAction: "check range",
  });
  expect(result.fokSource).toBe("model");
}

async function review(provider: ModelProvider, stage: Stage): Promise<void> {
  const organs = buildOrgans({ provider, organs: { ...fullProfile().organs, sideCallCaching: false }, env: {} });
  if (stage === "metacognition") return monitor(organs.contextManager!);
  const config = organs.adversarialVerify!;
  if (!("verifier" in config)) throw new Error("Expected the default model skeptic");
  expect(await config.verifier.verify(INPUT)).toMatchObject({ accept: true });
}

const ADAPTERS = ["chat-completions", "responses", "anthropic", "vertex", "gateway"] as const;
type Adapter = typeof ADAPTERS[number];
function adapter(kind: Adapter, reply: string) {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (kind === "responses") return Response.json({
      id: "response-fixture", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }],
    });
    if (kind === "anthropic") return Response.json({
      id: "message-fixture", type: "message", role: "assistant",
      content: [{ type: "text", text: reply }], stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 10 },
    });
    if (kind === "vertex") return Response.json({ candidates: [{
      content: { role: "model", parts: [{ text: reply }] }, finishReason: "STOP",
    }] });
    return Response.json({ choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }] });
  };
  const opts = { id: "fixture-route", model: "fixture-model", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", fetch: fetchImpl };
  const provider: ModelProvider = kind === "chat-completions" ? new ChatCompletionsCompatibleProvider(opts)
    : kind === "responses" ? new StructuredResponsesProvider(opts)
    : kind === "anthropic" ? new AnthropicMessagesProvider({ ...opts, authMode: "apiKey", token: () => "fixture", maxTokens: 32000 })
    : kind === "gateway" ? gatewayModel({ ...opts, env: {} })
    : createVertexGeminiStreamingProvider({
      project: "fixture", location: "global", model: "gemini-3.5-flash",
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      tokenSource: async () => "fixture-token", fetch: fetchImpl,
    });
  // Review calls stream when the route can; this fake fetch answers the generate path, whose wire caps it pins.
  Object.defineProperty(provider, "stream", { value: undefined });
  const limit = (body: Record<string, unknown>): unknown => kind === "vertex"
    ? (body["generationConfig"] as Record<string, unknown> | undefined)?.["maxOutputTokens"]
    : body[kind === "responses" ? "max_output_tokens" : "max_tokens"];
  return { provider, bodies, limit };
}

for (const stage of STAGES) {
  describe(`C25 ${stage} request boundary`, () => {
    for (const effort of ["yes", "no", "unknown"] as const) {
      it(`selects the parity allowance for reasoningEffort=${effort}`, async () => {
        const seen: ModelRequest[] = [];
        const provider: ModelProvider = {
          id: "capture", supports: ["text"], honorsMaxOutputTokens: true,
          capabilities: modelCapabilitySetFrom({ reasoningEffort: effort }, "endpoint"),
          async generate(request) {
            seen.push(request);
            return { content: stage === "skeptic" ? "VERDICT: CORRECT" : '{"confidence":0.9,"rationale":"checked"}' };
          },
        };
        await review(provider, stage);
        expect(seen).toHaveLength(1);
        expect(seen[0]?.agent.id).toBe(stage === "skeptic" ? "harness-skeptic" : "harness-metacognition");
        expect(seen[0]?.maxOutputTokens).toBe(effort === "yes" ? 4096 : 16384);
        expect(seen[0]?.reasoningEffort).toBeUndefined(); // bound-only, no effort policy change
      });
    }
    for (const support of [false, undefined]) {
      it(`does not invent output support when honorsMaxOutputTokens=${String(support)}`, async () => {
        const seen: ModelRequest[] = [];
        const provider: ModelProvider = {
          id: "unsupported", supports: ["text"],
          ...(support !== undefined ? { honorsMaxOutputTokens: support } : {}),
          async generate(request) {
            seen.push(request);
            return { content: stage === "skeptic" ? "VERDICT: CORRECT" : '{"confidence":0.9,"rationale":"checked"}' };
          },
        };
        await review(provider, stage);
        expect(seen).toHaveLength(1);
        expect(seen[0]).not.toHaveProperty("maxOutputTokens");
      });
    }
    for (const kind of ADAPTERS) {
      for (const effort of ["yes", "unknown"] as const) {
        it(`${kind} sends the ${effort === "yes" ? 4096 : 16384} parity allowance on the wire`, async () => {
          const { provider, bodies, limit } = adapter(kind,
            stage === "skeptic" ? "VERDICT: CORRECT" : '{"confidence":0.9,"rationale":"checked"}');
          const caps = modelCapabilitySetFrom({ reasoningEffort: effort }, "endpoint");
          const setCaps = (target: ModelProvider): ModelProvider => {
            Object.defineProperty(target, "capabilities", { value: caps });
            return target;
          };
          const configured = provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]
            ? provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP](setCaps)
            : setCaps(provider);
          Object.defineProperty(configured, "stream", { value: undefined });
          await review(configured, stage);
          expect(bodies).toHaveLength(1);
          expect(limit(bodies[0]!)).toBe(effort === "yes" ? 4096 : 16384);
        });
      }
    }
  });
}

describe("C25 ordinary main-turn controls", () => {
  for (const kind of ADAPTERS) {
    it(`${kind} main requests retain the adapter default, not the review bound`, async () => {
      const { provider, bodies, limit } = adapter(kind, "Main answer.");
      buildOrgans({ provider, organs: { ...fullProfile().organs, sideCallCaching: false }, env: {} });
      await provider.generate({ ...MAIN, agent: { ...MAIN.agent, model: provider.id } });
      expect(bodies).toHaveLength(1);
      expect(limit(bodies[0]!)).toBe(kind === "anthropic" ? 32000 : undefined);
      expect(MAIN).not.toHaveProperty("maxOutputTokens");
    });
  }
});
