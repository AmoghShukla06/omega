import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createModelAdversarialVerifier, type AdversarialVerifier } from "./adversarial-verify.js";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "./models.js";
import {
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
  secretValueSpellingsOf
} from "./provider-secret-mask.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonValue } from "./types.js";

// phase 1: the model skeptic's whole provider request is masked for known credential values, in every
// entry it carries (its role text, the task, the claim and each transcript entry of any role).
// Synthetic values only, assembled at run time so a static secret scanner does not read them as live keys. No live
// model or network: both providers are Chat Completions adapters over a recording `fetch`.
const INSTR_SECRET = ["sk", "synthetic", "skmask", "instructions", "0123456789ab"].join("-");
const TOOL_SECRET = ["sk", "synthetic", 'skmask"tool\\output', "9876543210cd"].join("-");
const USER_SECRET = ["sk", "synthetic", "skmask+user/turn=", "abcdef012345"].join("-");
const UNRELATED_SECRET = ["sk", "synthetic", "skmask", "unrelated", "112233445566"].join("-");

const SKEPTIC_SYSTEM = "You are an independent skeptic. Reply with a verdict line.";
const PLAIN = {
  instructions: "Follow every workspace verification requirement before answering.",
  userInput: "Check config.txt and summarize its status.",
  toolOutput: "status=ready retries=0",
  finalAnswer: "config.txt reports status=ready."
} as const;

// SHA-256 of the skeptic and main provider request bodies of the scenarios below, recorded at BASE f2b36d83.
const BASE_SKEPTIC_BODY_SHA256 = "d8433200bdc622ecb3ab0312a7a0a382cb77e23150aee6eb7e259757e7438f65";
const BASE_MAIN_BODIES_SHA256 = "0f6df55de15892652d6c483a4aa584994726565e3a66dad40b0c3b58915ca158";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** The run's `adversarialVerification` receipt, read as the JSON object the runtime records. */
const receiptOf = (output: { readonly metadata?: Record<string, JsonValue> }): Record<string, JsonValue> | undefined =>
  output.metadata?.["adversarialVerification"] as Record<string, JsonValue> | undefined;

afterEach(() => resetKnownSecretValuesSourcesForTests());

function recordingProvider(id: string, reply: (call: number) => Response): { provider: ChatCompletionsCompatibleProvider; bodies: string[] } {
  const bodies: string[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id,
    model: `${id}-model`,
    baseUrl: "https://provider.example.invalid/v1",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return reply(bodies.length);
    }) as typeof fetch
  });
  return { provider, bodies };
}

function chatReply(content: string, toolCall?: { id: string; name: string; arguments: Record<string, unknown> }): Response {
  const message: Record<string, unknown> = { role: "assistant", content };
  if (toolCall !== undefined) {
    message["tool_calls"] = [{ id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }];
  }
  return new Response(JSON.stringify({
    choices: [{ message, finish_reason: toolCall === undefined ? "stop" : "tool_calls" }],
    usage: { prompt_tokens: 10, completion_tokens: 5 }
  }), { status: 200, headers: { "content-type": "application/json" } });
}

/** A model skeptic whose injected `generate` sends the prompt through a recording Chat Completions provider. */
function recordedSkeptic(): { verifier: AdversarialVerifier; bodies: string[] } {
  const skeptic = recordingProvider("skmask-skeptic-provider", () => chatReply("VERDICT: CORRECT"));
  const agent: AgentSpec = { id: "skmask-skeptic", name: "Skeptic", model: skeptic.provider.id, instructions: SKEPTIC_SYSTEM, sandbox: { mode: "none" } };
  const verifier = createModelAdversarialVerifier({
    onError: "block",
    generate: async (prompt) => {
      const response = await skeptic.provider.generate({
        agent,
        messages: [{ role: "system", content: SKEPTIC_SYSTEM }, { role: "user", content: prompt }],
        tools: [],
        modalities: ["text"]
      });
      return typeof response.content === "string" ? response.content : JSON.stringify(response.content);
    }
  });
  return { verifier, bodies: skeptic.bodies };
}

/** One agent run: a tool call that reads a fixture, then the final answer, checked by `verifier`. */
async function runWithSkeptic(verifier: AdversarialVerifier, scenario: { instructions: string; userInput: string; toolOutput: string; finalAnswer: string }) {
  const main = recordingProvider("skmask-main-provider", (call) => call === 1
    ? chatReply("", { id: "call-skmask-1", name: "read_config", arguments: { path: "config.txt" } })
    : chatReply(scenario.finalAnswer));
  const tools = new ToolRegistry().register(defineTool({
    name: "read_config",
    description: "Read a synthetic fixture config.",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async () => scenario.toolOutput
  }));
  const agent: AgentSpec = {
    id: "skmask-agent", name: "Skmask agent", model: main.provider.id,
    instructions: scenario.instructions, tools: ["read_config"], sandbox: { mode: "none" }
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(main.provider), tools, trace, maxTurns: 4, streaming: "off",
    adversarialVerify: { verifier, maxRetries: 0, exhaustion: "deliver_refuted" }
  });
  const output = await runtime.run(agent, { input: scenario.userInput });
  return { output, mainBodies: main.bodies, trace };
}

/** Every string leaf of a parsed JSON body (decoded once, so a JSON-escaped spelling is checked in its raw form too). */
function jsonLeaves(value: JsonValue): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(jsonLeaves);
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(jsonLeaves) : [];
}

/** No spelling of `secret` (raw, JSON-escaped, percent-encoded) in the body bytes or in any decoded leaf. */
function expectAbsentFromBody(body: string, secret: string): void {
  const texts = [body, ...jsonLeaves(JSON.parse(body) as JsonValue)];
  for (const spelling of secretValueSpellingsOf(secret)) {
    for (const text of texts) expect(text.includes(spelling), `a spelling of the credential reached the skeptic provider`).toBe(false);
  }
}

describe("model skeptic provider request: known credential masking", () => {
  const placements = [
    { name: "the agent's instructions", secret: INSTR_SECRET, scenario: { ...PLAIN, instructions: `${PLAIN.instructions} Gateway key: ${INSTR_SECRET}.` } },
    { name: "a tool output in the evidence", secret: TOOL_SECRET, scenario: { ...PLAIN, toolOutput: `status=ready key=${TOOL_SECRET}` } },
    { name: "a user turn", secret: USER_SECRET, scenario: { ...PLAIN, userInput: `${PLAIN.userInput} Use key ${USER_SECRET} (${encodeURIComponent(USER_SECRET)}).` } }
  ] as const;

  for (const [index, placement] of placements.entries()) {
    it(`SKM-${index + 1}: a registered credential in ${placement.name} is absent from the skeptic's provider request bytes`, async () => {
      registerKnownSecretValuesSource(() => [placement.secret]);
      const skeptic = recordedSkeptic();
      const run = await runWithSkeptic(skeptic.verifier, placement.scenario);
      expect(skeptic.bodies).toHaveLength(1);
      const body = skeptic.bodies[0]!;
      expect(body).toContain("ADVERSARIAL VERIFIER");
      expectAbsentFromBody(body, placement.secret);
      expect(body).toContain("[redacted]");
      expect(receiptOf(run.output)?.["status"]).toBe("verified");
    });
  }

  it("SKM-4: credentials in the instructions, a tool output and a user turn together are absent from the skeptic bytes", async () => {
    registerKnownSecretValuesSource(() => [INSTR_SECRET, TOOL_SECRET, USER_SECRET]);
    const skeptic = recordedSkeptic();
    await runWithSkeptic(skeptic.verifier, {
      instructions: `${PLAIN.instructions} Gateway key: ${INSTR_SECRET}.`,
      userInput: `${PLAIN.userInput} Use key ${USER_SECRET}.`,
      toolOutput: `status=ready key=${TOOL_SECRET}`,
      finalAnswer: PLAIN.finalAnswer
    });
    expect(skeptic.bodies).toHaveLength(1);
    for (const secret of [INSTR_SECRET, TOOL_SECRET, USER_SECRET]) expectAbsentFromBody(skeptic.bodies[0]!, secret);
  });

  it("SKM-5: an incomplete credential source sends no skeptic request and the check abstains", async () => {
    registerKnownSecretValuesSource(() => ({ values: [USER_SECRET], complete: false }));
    const skeptic = recordedSkeptic();
    const run = await runWithSkeptic(skeptic.verifier, { ...PLAIN, userInput: `${PLAIN.userInput} Use key ${USER_SECRET}.` });
    expect(skeptic.bodies).toHaveLength(0);
    expect(receiptOf(run.output)?.["status"]).not.toBe("verified");
  });
});

describe("model skeptic provider request: bytes without a known credential match BASE", () => {
  it("SKB-1: no registered credential: the skeptic request body is byte-identical to BASE", async () => {
    const skeptic = recordedSkeptic();
    await runWithSkeptic(skeptic.verifier, PLAIN);
    expect(skeptic.bodies).toHaveLength(1);
    expect(sha256(skeptic.bodies[0]!)).toBe(BASE_SKEPTIC_BODY_SHA256);
  });

  it("SKB-2: a registered credential absent from the run: the skeptic request body is byte-identical to BASE", async () => {
    registerKnownSecretValuesSource(() => [UNRELATED_SECRET]);
    const skeptic = recordedSkeptic();
    await runWithSkeptic(skeptic.verifier, PLAIN);
    expect(skeptic.bodies).toHaveLength(1);
    expect(sha256(skeptic.bodies[0]!)).toBe(BASE_SKEPTIC_BODY_SHA256);
  });
});

describe("main model call masking with a model skeptic configured", () => {
  it("SKM-main: the main call masks system and tool text, sends the user turn as typed, and its bytes match BASE", async () => {
    registerKnownSecretValuesSource(() => [INSTR_SECRET, TOOL_SECRET, USER_SECRET]);
    const skeptic = recordedSkeptic();
    const run = await runWithSkeptic(skeptic.verifier, {
      instructions: `${PLAIN.instructions} Gateway key: ${INSTR_SECRET}.`,
      userInput: `${PLAIN.userInput} Use key ${USER_SECRET}.`,
      toolOutput: `status=ready key=${TOOL_SECRET}`,
      finalAnswer: PLAIN.finalAnswer
    });
    expect(run.mainBodies).toHaveLength(2);
    const second = JSON.parse(run.mainBodies[1]!) as { messages: { role: string; content?: unknown }[] };
    const byRole = (role: string): string => JSON.stringify(second.messages.filter((message) => message.role === role));
    expect(byRole("system")).toContain("[redacted]");
    expect(byRole("system")).not.toContain(INSTR_SECRET);
    expect(byRole("tool")).toContain("[redacted]");
    for (const spelling of secretValueSpellingsOf(TOOL_SECRET)) expect(byRole("tool").includes(spelling)).toBe(false);
    expect(byRole("user")).toContain(USER_SECRET);
    expect(sha256(run.mainBodies.join("\n"))).toBe(BASE_MAIN_BODIES_SHA256);
  });
});
