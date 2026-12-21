import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  EchoModelProvider,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  ASSEMBLY_ONLY_KEYS,
  RUNTIME_DEFAULT_RECALL,
  LocalSandbox,
  NoopSandbox,
  createProvenanceStampingMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createContextPackVersion, renderContextPack, summarizeContextPack } from "@omega/memory/stores";
import { chatAgent, type ChatOperatingEnvironment } from "./agent-runtime.js";
import {
  ALPHA_PARITY_COMPLETION_INSTRUCTIONS,
  createAlphaParityRuntimeComposition,
} from "@omega/agent-harness/agent";
import {
  buildChatFlagshipOrgans,
  buildLocalSurfaceOrgans,
  CHAT_ALPHA_PARITY_PROFILE_ID,
  CHAT_EXECUTED_SPEC_ELIGIBLE_PROFILE_ID,
  CHAT_EXECUTED_SPEC_TASK_ELIGIBILITY_POLICY_ID,
  CHAT_FLAGSHIP_ORGANS,
  CHAT_MODEL_SKEPTIC_PROFILE_ID,
  CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
  OFFLINE_ECHO_PROVIDER_ID,
  createChatOmegaRuntime,
  createChatPreActionAuthorizer,
  chatTaskNeedsExecutedSpecVerification,
  resolveChatAdversarialVerifierArmed,
  resolveChatFlagshipOrgans,
  resolveChatForgeEnabled,
  resolveChatMaxTurns
} from "./omega-runtime.js";
import { chatWorkflowTurnRouteControlMessage } from "./workflow-turn-route.js";
import { CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS } from "./interactive-work-style.js";

const readTool = {
  name: "read_file",
  description: "Read a file.",
  inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnly: true },
  execute: () => ({ ok: true })
} satisfies ToolDefinition;

const writeTool = {
  name: "write_file",
  description: "Write a file.",
  inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnly: false },
  execute: () => ({ ok: true })
} satisfies ToolDefinition;

/**
 * A state-changing tool the skeptic-wiring probes dispatch before they answer. The interactive chat
 * skeptic is consulted only for a run that claims an effect (interactive-verification.ts), so a
 * wiring assertion that needs a real skeptic call has to change something first.
 */
const patchTool = {
  name: "apply_patch",
  description: "Apply a patch.",
  inputSchema: { type: "object", additionalProperties: true },
  annotations: { readOnly: false },
  execute: () => ({ ok: true })
} satisfies ToolDefinition;

/** The probe's first turn dispatches `apply_patch`; every later turn (and every other agent) answers. */
function patchFirst(request: ModelRequest): ModelResponse | undefined {
  if (!(request.agent.tools ?? []).includes(patchTool.name)) return undefined;
  if (request.messages.some((message) => message.role === "tool")) return undefined;
  return { content: "Patching.", toolCalls: [{ id: "patch-1", name: patchTool.name, arguments: {} }] };
}

const provider: ModelProvider = {
  id: "test-provider",
  supports: ["text"],
  async generate() {
    return { content: "ok" };
  }
};

const approveTool: ToolApprovalHandler = () => ({ approved: true });
const executedVerifierRoot = mkdtempSync(path.join(tmpdir(), "omega-chat-executed-spec-"));

class TestExecutedVerifierSandbox extends NoopSandbox {
  async beginExecutedVerificationAttempt() {
    return {
      sandbox: new NoopSandbox(),
      workspaceRoot: "/workspace",
      async dispose() {}
    };
  }
}

afterAll(() => {
  rmSync(executedVerifierRoot, { recursive: true, force: true });
});

interface RecordedProviderRequest {
  readonly agentId: string;
  readonly agentModel: string;
  readonly prompt: string;
}

class RecordingProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: RecordedProviderRequest[] = [];

  constructor(
    readonly id: string,
    private readonly reply: string | ((request: ModelRequest) => string) = "ok",
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.record(request);
    return this.respond(request);
  }

  // The stream keeps its fixed terminal `ok` (tests read the primary answer through it), except forge codegen, which reads
  // the provider's stream now and needs the scripted reply.
  async *stream(request: ModelRequest) {
    this.record(request);
    const forgeCodegen = request.agent.id === "chat-forge-codegen" || request.agent.id === "harness-forge-codegen";
    yield { kind: "model.stream.completed" as const, response: forgeCodegen ? this.respond(request) : patchFirst(request) ?? { content: "ok" } };
  }

  private respond(request: ModelRequest): ModelResponse {
    const scripted = patchFirst(request);
    if (scripted !== undefined) return scripted;
    return {
      content: typeof this.reply === "function" ? this.reply(request) : this.reply,
    };
  }

  private record(request: ModelRequest): void {
    this.requests.push({
      agentId: request.agent.id,
      agentModel: request.agent.model,
      prompt: request.messages.map((message) => typeof message.content === "string" ? message.content : "").join("\n"),
    });
  }
}

/**
 * A {@link RecordingProvider} whose `stream()` answers with the same scripted reply as `generate()`. Internal calls such
 * as tool-forge codegen go through `generateViaStream`, which streams whenever the provider has `stream()`
 * (docs/public-docs/components/models-and-providers.md, "Omega's own internal model calls stream").
 */
class StreamingRecordingProvider extends RecordingProvider {
  override async *stream(request: ModelRequest) {
    yield { kind: "model.stream.completed" as const, response: await this.generate(request) };
  }
}

const OMITTED = "option omitted: runtime default recall (answer path ON)";

// What the runtime default recall sends to a store query: RUNTIME_DEFAULT_RECALL minus its limit and the assembly-only keys
// the product strips or masks before search (answerFromRecalledEvidence is assembly-only but the store reads it).
function defaultRecallStoreQuery(): Record<string, unknown> {
  const dropped = new Set(["limit", ...Object.entries(ASSEMBLY_ONLY_KEYS)
    .filter(([, flags]) => flags.stripFirst === true || (flags.maskFromQuery !== undefined && flags.maskFromQuery !== false))
    .map(([key]) => key)]);
  return Object.fromEntries(Object.entries(RUNTIME_DEFAULT_RECALL).filter(([key]) => !dropped.has(key)));
}

describe("ordinary chat conversational memory integration", () => {
  it.each(["fixed50", "model100", "absent", "explicit-policy", OMITTED] as const)(
    "runs the real chatAgent with %s and accounts for the provider-facing memory payload",
    async (mode) => {
      vi.stubEnv("OMEGA_CHAT_MEMORY_PROFILE", "");
      try {
        const profileAbsent = mode === "absent" || mode === OMITTED;
        const environment: ChatOperatingEnvironment = mode === OMITTED ? {} : mode === "absent" ? {
          answerFromRecalledEvidence: true
        } : mode === "explicit-policy" ? {
          memoryProfile: "conversational-model100",
          memoryPolicy: {
            enabled: true, scopes: ["workspace"], topK: 3, contextBudget: 80,
            retrieval: { replyPromotion: false, answerTimeSelection: false, answerFromRecalledEvidence: true },
            writeUserMessages: false, writeAssistantMessages: false
          }
        } : {
          memoryProfile: mode === "fixed50" ? "conversational-fixed50" : "conversational-model100",
          answerFromRecalledEvidence: true
        };
        const requests: ModelRequest[] = [];
        const scripted: ModelProvider = { id: "chat-profile-scripted", supports: ["text"], async generate(request) {
          requests.push(request);
          return { content: "The cobalt notebook contains travel notes." };
        } };
        const selected = chatAgent(scripted.id, [], undefined, environment);
        const memory = new InMemoryMemoryStore({ embedder: null, lexical: false, graph: false });
        const remembered = await memory.put({
          scope: "workspace", workspaceId: "profile-workspace", content: "The cobalt notebook contains travel notes.",
          tags: [], importance: 0.8
        });
        const search = vi.spyOn(memory, "search");
        const chat = createChatOmegaRuntime({
          args: ["--lean"], cfgArgs: [], provider: scripted, model: scripted.id, tools: [], memory,
          approveTool, sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
          isTty: false, json: true, io: { env: {} }
        });
        const captured = vi.spyOn(chat.app.runtime.contextVersions, "capture");
        const output = await chat.app.runtime.run(selected.spec, {
          input: "What does my cobalt notebook contain?", sessionId: "profile-session", workspaceId: "profile-workspace"
        });
        expect(output.content).toBe("The cobalt notebook contains travel notes.");
        expect(search).toHaveBeenCalledTimes(1);
        const [query, searchOptions] = search.mock.calls[0]!;
        expect(query).toMatchObject({
          agentId: selected.spec.id, sessionId: "profile-session", workspaceId: "profile-workspace",
          scopes: selected.spec.memory!.scopes, limit: profileAbsent ? 8 : mode === "explicit-policy" ? 3 : 10
        });
        if (mode === "fixed50") {
          expect(query.retrieval).toMatchObject({
            replyPromotion: true, replyPromotionRadius: 1, selectionRerank: "deterministic-v1",
            selectionRerankPool: 50, answerTimeSelection: false
          });
          expect(query.retrieval).not.toHaveProperty("selectionPool");
          expect(searchOptions?.selector).toBeUndefined();
        } else if (mode === "model100") {
          expect(query.retrieval).toMatchObject({
            replyPromotion: true, replyPromotionRadius: 1, selectionRerank: "off", answerTimeSelection: true, selectionPool: 100
          });
          expect(query.retrieval).not.toHaveProperty("selectionRerankPool");
          expect(searchOptions?.selector?.select).toBeTypeOf("function");
        } else if (mode === "explicit-policy") {
          expect(query.retrieval).toMatchObject({ replyPromotion: false, answerTimeSelection: false });
          expect(query.retrieval).not.toHaveProperty("selectionPool");
          expect(searchOptions?.selector).toBeUndefined();
        } else {
          // Capable-agent model selection predates this profile. Absence keeps that existing path.
          // Without a conversational profile the agent sets no ranking of its own, so the runtime's default
          // recall profile is what reaches the store: it turns reply promotion on at its default radius.
          // Only the conversational profiles pin a radius, so its absence tells the two apart.
          expect(query.retrieval).toMatchObject({ answerTimeSelection: true, replyPromotion: true });
          expect(query.retrieval).not.toHaveProperty("replyPromotionRadius");
          // No own ranking policy (profile absent, or the answer option omitted): the resolved recall is the
          // runtime default profile, derived from the product's own constant and assembly-only key table.
          expect(query.retrieval).toMatchObject(defaultRecallStoreQuery());
          expect(query.retrieval).toMatchObject({ replyPromotion: true, answerFromRecalledEvidence: true });
          expect(query.retrieval).not.toHaveProperty("selectionPool");
          expect(searchOptions?.selector?.select).toBeTypeOf("function");
        }
        expect(captured).toHaveBeenCalledTimes(1);
        const pack = captured.mock.calls[0]![0].pack;
        expect(pack.entries.map(({ record }) => record.id)).toEqual([remembered.id]);
        expect(pack.entries.length).toBeLessThanOrEqual(query.limit!);
        expect(pack.tokenBudget).toBe(profileAbsent ? Number.POSITIVE_INFINITY : mode === "explicit-policy" ? 80 : 2048);
        const rendered = renderContextPack(pack);
        const totalEstimatedTokens = Math.ceil(rendered.length / 4);
        const overflowTokens = Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0;
        expect(pack.totalEstimatedTokens).toBe(totalEstimatedTokens);
        expect(pack.overflowTokens).toBe(overflowTokens);
        expect(summarizeContextPack(pack)).toMatchObject({ totalEstimatedTokens, overflowTokens });
        expect(pack.version).toEqual(createContextPackVersion(pack));
        expect(requests.some((request) => request.agent.id === selected.spec.id && request.messages.some(
          (message) => message.role === "system" && typeof message.content === "string" && message.content.includes(rendered)
        ))).toBe(true);
        if (mode === OMITTED) {
          // The agent spec still omits the option; the resolved recall is the runtime default, which turns the answer path ON.
          expect(selected.spec.memory).not.toHaveProperty("retrieval.answerFromRecalledEvidence");
          expect(query.retrieval).toMatchObject({ answerFromRecalledEvidence: true });
          expect(rendered).toContain("Memory answer contract");
          const chatRequests = requests.filter((request) => request.agent.id === selected.spec.id);
          expect(chatRequests.length).toBeGreaterThan(0);
          expect(chatRequests.some((request) => request.messages.some(
            (message) => typeof message.content === "string" && message.content.includes("Memory answer contract")
          ))).toBe(true);
        } else {
          expect(selected.spec.memory!.retrieval).toMatchObject({ answerFromRecalledEvidence: true });
          expect(query.retrieval).toMatchObject({ answerFromRecalledEvidence: true });
          expect(rendered).toContain("Memory answer contract");
        }
        expect(chat.app.runtime.conversationFactWriter).toBeUndefined();
        const stored = await memory.list();
        expect(stored.some((record) => record.metadata?.fact !== undefined)).toBe(false);
        if (mode === "explicit-policy") expect(stored.map((record) => record.id)).toEqual([remembered.id]);
        else expect(stored.some((record) => record.content === "What does my cobalt notebook contain?")).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );
});

describe("chat omega runtime wiring", () => {
  it("uses the shared alpha parity organ profile without TUI-owned overrides", () => {
    expect(CHAT_FLAGSHIP_ORGANS).toMatchObject({
      contextManager: { metacognition: true, engageMinTokens: 8_000 },
      curiosity: { baseSeed: 1 },
      toolSkill: true,
      toolForgeHints: true,
      toolForgeEngine: false,
      foraging: false,
      pressure: true,
      embodiment: true,
      embodiedCuriosity: true,
      rotDetector: true,
      adversarialVerify: { mode: "executed_spec", maxRetries: 3, onError: "block" }
    });

    const wiring = buildChatFlagshipOrgans({ provider, env: {} });
    expect(Reflect.ownKeys(wiring).sort()).toEqual([
      "adversarialVerify",
      "contextManager",
      "curiosity",
      "embodiment",
      "pressure",
      "rotDetector",
      "sideCalls",
      "toolForge",
      "toolSkill"
    ]);
    expect(wiring.toolForgeEngine).toBeUndefined();
    expect(wiring.foraging).toBeUndefined();
    expect(wiring.rotDetector).toBeDefined();
    expect(wiring.adversarialVerify).toEqual({
      mode: "executed_spec",
      maxRetries: 3,
      onError: "block",
      isolationUnavailable: "block",
    });
    expect(wiring.adversarialVerify).not.toHaveProperty("verifier");
  });

  it("uses the model skeptic verifier and a distinct identity without isolated execution", () => {
    const runtime = createChatOmegaRuntime({
      args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true, json: false, io: {}
    });

    expect(runtime.app.controller.receipt.identity).toMatchObject({
      organProfileId: CHAT_MODEL_SKEPTIC_PROFILE_ID,
      budgetMode: "unbounded",
      scheduling: {
        turns: { maxTurns: Number.MAX_SAFE_INTEGER },
        tools: { defaultConcurrency: 4 }
      }
    });
    expect(runtime.app.runtime.maxTurns).toBe(Number.MAX_SAFE_INTEGER);
    expect(runtime.app.runtime.executedVerifierSandboxFactory).toBeUndefined();
    // Interactive posture: one regular repair before core's refutation continuations.
    expect(runtime.app.runtime.adversarialVerify).toMatchObject({ maxRetries: 1, exhaustion: "deliver_refuted" });
    expect(runtime.app.controller.receipt.identity.resolvedRuntime.organs).toContainEqual({
      id: "adversarialVerify",
      config: {
        mode: "model_skeptic",
        maxRetries: 1,
        onError: "block",
        exhaustion: "deliver_refuted",
        eligibility: "effectful-tool-calls/v1",
        // The interactive skeptic posture (skeptic-posture.ts) is part of the fingerprinted config.
        reasoningEffort: "low",
        verdictFormat: "compact"
      }
    });
    expect(runtime.app.controller.receipt.identity.organProfileId).toBe(CHAT_MODEL_SKEPTIC_PROFILE_ID);
    expect(runtime.alphaParityCompositionReference).toBeUndefined();
  });

  it("retains exact alpha executed-spec parity with an isolated verifier factory", () => {
    const executedVerifierSandboxFactory = () => new TestExecutedVerifierSandbox();
    const runtime = createChatOmegaRuntime({
      args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), executedVerifierSandboxFactory,
      trace: new InMemoryTraceSink(), isTty: true, json: false, io: {}, unboundedTurns: true
    });

    expect(runtime.app.controller.receipt.identity.organProfileId).toBe(CHAT_ALPHA_PARITY_PROFILE_ID);
    expect(runtime.app.runtime.executedVerifierSandboxFactory).toBe(executedVerifierSandboxFactory);
    expect(runtime.app.runtime.executedVerifierTaskEligibility).toBeUndefined();
    expect(runtime.app.runtime.adversarialVerify).toEqual({
      mode: "executed_spec",
      maxRetries: 3,
      onError: "block",
      isolationUnavailable: "block",
    });
    expect(runtime.alphaParityCompositionReference).toEqual(createAlphaParityRuntimeComposition().reference);
  });

  it("answers a conversational turn without constructing executed-verifier isolation", async () => {
    const recProvider = new RecordingProvider("conversation-provider", "The current status is ready.");
    let verifierSandboxFactoryCalls = 0;
    const runtime = createChatOmegaRuntime({
      args: [], cfgArgs: [], provider: recProvider, model: recProvider.id, tools: [],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(),
      executedVerifierSandboxFactory: () => {
        verifierSandboxFactoryCalls += 1;
        return new TestExecutedVerifierSandbox();
      },
      trace: new InMemoryTraceSink(), isTty: true, json: false, io: {}
    });

    expect(runtime.app.controller.receipt.identity.organProfileId)
      .toBe(CHAT_EXECUTED_SPEC_ELIGIBLE_PROFILE_ID);
    expect(runtime.alphaParityCompositionReference).toBeUndefined();
    expect(runtime.app.controller.receipt.identity.resolvedRuntime.organs).toContainEqual({
      id: "adversarialVerify",
      config: {
        mode: "executed_spec",
        maxRetries: 3,
        onError: "block",
        isolationUnavailable: "block",
        taskEligibilityPolicy: CHAT_EXECUTED_SPEC_TASK_ELIGIBILITY_POLICY_ID,
      }
    });
    const continuationLikeInput = {
      input: "[automatic continuation context] revise the current candidate",
    };
    expect(runtime.app.runtime.executedVerifierTaskEligibility?.(
      continuationLikeInput.input,
      continuationLikeInput,
    )).toBe(true);
    const trustedContinuationInput = runtime.bindExecutedVerifierEligibilityGoal(
      continuationLikeInput,
      "Answer this research question carefully. What is the current status?",
    );
    expect(runtime.app.runtime.executedVerifierTaskEligibility?.(
      trustedContinuationInput.input,
      trustedContinuationInput,
    )).toBe(false);
    expect(runtime.app.runtime.executedVerifierTaskEligibility?.(
      trustedContinuationInput.input,
      { ...trustedContinuationInput },
    )).toBe(true);

    const output = await runtime.app.runtime.run(
      {
        id: "conversation-probe",
        name: "ConversationProbe",
        instructions: "Answer directly.",
        model: recProvider.id,
        sandbox: { mode: "none" }
      },
      trustedContinuationInput,
    );

    // RecordingProvider's streaming fixture intentionally emits a fixed terminal `ok`; the
    // assertion here is that the primary answer survives with no verifier-side work.
    expect(output.content).toBe("ok");
    expect(verifierSandboxFactoryCalls).toBe(0);
    expect(recProvider.requests).toHaveLength(1);
    expect(output.metadata?.adversarialVerification).toMatchObject({
      status: "abstained",
      mode: "executed_spec",
      capability: "executable_witness"
    });
  });

  it("keeps executed verification armed for concrete work contracts", () => {
    for (const task of [
      "fix the login bug",
      "Answer after you update the source file and run the tests.",
      "Find the defect, patch the component, and execute the verification command.",
      "Create a spreadsheet artifact in the workspace.",
      "deploy the service",
      "Research the issue and commit the fix.",
      "Calculate totals and save results to /tmp/report.txt.",
      "Analyze the workbook and update cells.",
      "Answer with the result after patching the module.",
      "Summarize the changes and apply them.",
      "How should this be fixed? Please make the change.",
      "Find the defect and patch it.",
      "Research the issue, then fix it.",
      "Analyze the workbook and change it.",
      "Find the defect; patch it.",
      "Identify the problem. Correct it.",
      "Analyze the workbook, update it.",
      "Identify the broken behavior; repair it.",
      "Review the proposed branch, then merge it.",
      "Make changes in the repo.",
      "Set the timeout to 30 seconds.",
      "Ensure the tests pass.",
      "Clean up generated artifacts.",
    ]) {
      expect(chatTaskNeedsExecutedSpecVerification(task), task).toBe(true);
    }
    for (const task of [
      "what is the current status?",
      "Compare the two published figures and return one number with two decimals.",
      "Calculate the total from the attached workbook and answer in a single line.",
      "Write a haiku about rain.",
      "Draft an email declining the invitation.",
      "Translate this sentence into French.",
      "Review this paragraph for clarity.",
      "Plan a three-day trip to Kyoto.",
      [
        "Answer this research question exactly.",
        "",
        "Which published tool can update a source file under the stated condition?",
        "",
        "Report your answer on the last line. Write digits in plain text.",
      ].join("\n"),
    ]) {
      expect(chatTaskNeedsExecutedSpecVerification(task), task).toBe(false);
    }
    expect(chatTaskNeedsExecutedSpecVerification([
      "Answer this question exactly, then update the source file.",
      "",
      "Report your answer on the last line. Write digits in plain text.",
    ].join("\n"))).toBe(true);
  });

  it("keeps varied answer-only question wrappers ineligible when quoted bodies name mutations", () => {
    const wrappedQuestions = [
      ["Answer this research question exactly.", "Which tool can update a source file?"],
      ["Answer the following historical question carefully.", "What timeout did the report set?"],
      ["Answer a published-results question.", "Which release notes say the tests pass?"],
      ["Answer this archive question with one phrase.", "What cleanup artifacts are named?"],
      ["Answer the authorship question.", "Who wrote the referenced haiku?"],
    ].map(([wrapper, question]) => [
      wrapper,
      "",
      question,
      "",
      "Report the final answer on the last line.",
    ].join("\n"));

    expect(wrappedQuestions.map(chatTaskNeedsExecutedSpecVerification))
      .toEqual([false, false, false, false, false]);
  });

  it("fails closed when forged release-gate environment shape is supplied", () => {
    const executedVerifierSandboxFactory = () => new TestExecutedVerifierSandbox();
    const runtime = createChatOmegaRuntime({
      args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), executedVerifierSandboxFactory,
      trace: new InMemoryTraceSink(), isTty: true, json: false,
      io: {
        env: {
          TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
          OMEGA_TUI_SIM_SANDBOX_RUNTIME_KIND: "terminal-bench-task-runtime",
          OMEGA_TUI_SIM_SANDBOX_TASK_RUNTIME_BINDING_SHA256: "a".repeat(64),
          OMEGA_TUI_SIM_SANDBOX_CONTAINER_BINDING_SHA256: "b".repeat(64),
        },
      },
    });

    expect(runtime.app.runtime.adversarialVerify).toEqual({
      mode: "executed_spec",
      maxRetries: 3,
      onError: "block",
      isolationUnavailable: "block",
    });
    expect(runtime.app.runtime.adversarialVerify).not.toHaveProperty("officialGraderAuthority");
  });

  it("keeps the exact tool inventory when the tool runtime proved benchmark hard isolation", () => {
    // Line mode never wires the executed-spec verifier sandbox, so hard isolation must be its own
    // signal: the isolation receipt attests the full allowlisted inventory, and the model must see it.
    const base = {
      args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool, writeTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(), isTty: false, json: false, io: { env: {} },
    };
    const isolated = createChatOmegaRuntime({ ...base, hardIsolationProven: true }).toolSurface;
    expect(isolated.mode).toBe("full");
    expect(isolated.deferred.size).toBe(0);
    expect(isolated.reason).toMatch(/hard isolation/u);

    const normal = createChatOmegaRuntime({ ...base, hardIsolationProven: false }).toolSurface;
    expect(normal.mode).toBe("core");
    expect([...normal.deferred].sort()).toEqual(["read_file", "write_file"]);
  });

  it("reports the actual constructed runtime organs and callable tools in its manifest", () => {
    const runtime = createChatOmegaRuntime({
      args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(),
      executedVerifierSandboxFactory: () => new TestExecutedVerifierSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true, json: false, io: {}
    });

    expect(runtime.capabilityManifest).toMatchObject({
      protocol: CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
      organs: {
        contextManager: true,
        metacognition: true,
        curiosity: true,
        toolSkill: true,
        embodiedToolLoop: true,
        pressure: true,
        embodiment: true,
        embodiedCuriosity: true,
        contextRot: true,
        foraging: false,
        toolForgeEngine: false,
      },
      tools: expect.arrayContaining(["read_file"]),
    });
  });

  it("exposes only deterministic static composition metadata for comparison", () => {
    const secret = "sk-chat-secret-must-not-leak";
    const options = {
      args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool],
      // The live TUI provenance-decorates durable memory. Its constructor is
      // part of the canonical runtime identity, unlike the raw in-memory test
      // store used by focused behavior tests elsewhere in this file.
      memory: createProvenanceStampingMemoryStore(new InMemoryMemoryStore(), {
        source: "conversation",
        writerAgentId: "omega-chat"
      }), approveTool,
      sandboxFactory: () => new NoopSandbox(),
      executedVerifierSandboxFactory: () => new TestExecutedVerifierSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true, json: false, unboundedTurns: true,
      io: { env: { CHAT_TEST_SECRET: secret } }
    } as const;
    const first = createChatOmegaRuntime(options).alphaParityCompositionReference;
    const second = createChatOmegaRuntime(options).alphaParityCompositionReference;

    expect(first).toEqual(second);
    expect(first).toEqual(createAlphaParityRuntimeComposition().reference);
    expect(first).toMatchObject({
      protocol: "omega-alpha-runtime-composition-reference/v1",
      profileId: CHAT_ALPHA_PARITY_PROFILE_ID,
      compositionFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(JSON.stringify(first)).not.toContain(secret);
  });

  it("applies the package-owned completion contract exactly once on rich chat runtimes", () => {
    const base = {
      cfgArgs: [], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
      json: false, io: { env: {} }
    } as const;
    const rich = createChatOmegaRuntime({ ...base, args: [], isTty: true });
    const lean = createChatOmegaRuntime({ ...base, args: ["--lean"], isTty: true });

    const once = rich.composeAgentInstructions("Base instructions.");
    expect(once).toContain(ALPHA_PARITY_COMPLETION_INSTRUCTIONS);
    expect(rich.composeAgentInstructions(once)).toBe(once);
    // `--lean` carries no completion contract, and with no armed chat skeptic it gets no work-style block.
    expect(lean.composeAgentInstructions("Base instructions.")).toBe("Base instructions.");
    expect(lean.composeAgentInstructions("Base instructions.")).not.toContain(ALPHA_PARITY_COMPLETION_INSTRUCTIONS);
  });

  // TUI-RR speed: an interactive turn batches independent tool calls and stops once the covering tests
  // pass (interactive-work-style.ts). The block follows the completion contract it qualifies, is added
  // once, and never reaches a benchmark assembly, whose prompt is exact.
  it("gives interactive assemblies the batching work-style block and benchmark assemblies none", () => {
    const base = {
      args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
      isTty: true, json: false, io: { env: {} }
    } as const;
    const interactive = createChatOmegaRuntime(base).composeAgentInstructions("Base instructions.");
    expect(interactive).toContain(CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS);
    expect(interactive.indexOf(CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS))
      .toBeGreaterThan(interactive.indexOf(ALPHA_PARITY_COMPLETION_INSTRUCTIONS));
    expect(createChatOmegaRuntime(base).composeAgentInstructions(interactive)).toBe(interactive);
    expect(CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS).toContain("Put independent calls in one response");
    expect(CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS).toContain("Read the files the request names directly");
    expect(CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS).toContain("Make every edit you already know in ONE response");
    expect(CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS).toContain("edits to different files plus any new file go side by side in the same response");
    expect(CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS).toContain("Do not add more ad-hoc checks, diffs or re-runs unless the request asks for them");
    for (const benchmark of [{ unboundedTurns: true }, { hardIsolationProven: true }] as const) {
      const composed = createChatOmegaRuntime({ ...base, ...benchmark }).composeAgentInstructions("Base instructions.");
      expect(composed, JSON.stringify(benchmark)).toContain(ALPHA_PARITY_COMPLETION_INSTRUCTIONS);
      expect(composed, JSON.stringify(benchmark)).not.toContain("# Interactive turns");
    }
  });

  // Presentation must not decide cognition. `--json`, a piped stdout and a non-TTY run once produced
  // a silently organ-less agent, so a benchmark measured a leaner product than a person uses. Only an
  // operator's explicit `--lean` may switch the organs off now.
  it("enables flagship organs on every assembly, and disables them only for an explicit --lean", () => {
    expect(resolveChatFlagshipOrgans({ args: [], isTty: true, json: false })).toBe(true);
    expect(resolveChatFlagshipOrgans({ args: [], isTty: false, json: false })).toBe(true);
    expect(resolveChatFlagshipOrgans({ args: [], isTty: true, json: true })).toBe(true);
    expect(resolveChatFlagshipOrgans({ args: [], isTty: false, json: true })).toBe(true);
    expect(resolveChatFlagshipOrgans({ args: ["--lean"], isTty: true, json: false })).toBe(false);
    expect(resolveChatFlagshipOrgans({ args: ["--lean"], isTty: false, json: true })).toBe(false);
  });

  // The regression this guards: `--json` on a non-TTY used to build ZERO organs, so a scripted or
  // benchmark caller measured a strictly leaner agent than a person uses — silently. Proven on the
  // CONSTRUCTED controller (the runtime members that exist in this process), not on the resolver.
  it("builds every cognitive organ for a --json non-TTY chat assembly", () => {
    const base = {
      cfgArgs: [], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
      io: { env: {} }
    } as const;
    const jsonRuntime = createChatOmegaRuntime({ ...base, args: [], isTty: false, json: true });
    const ttyRuntime = createChatOmegaRuntime({ ...base, args: [], isTty: true, json: false });

    expect(jsonRuntime.flagshipOrgans).toBe(true);
    expect(jsonRuntime.capabilityManifest.organs.contextManager).toBe(true);
    expect(jsonRuntime.capabilityManifest.organs.curiosity).toBe(true);
    expect(jsonRuntime.capabilityManifest.organs.toolSkill).toBe(true);
    expect(jsonRuntime.capabilityManifest.organs.pressure).toBe(true);
    expect(jsonRuntime.capabilityManifest.organs.embodiment).toBe(true);
    expect(jsonRuntime.capabilityManifest.organs.contextRot).toBe(true);
    // Slot-for-slot identical to the interactive assembly.
    expect(jsonRuntime.capabilityManifest.organs).toEqual(ttyRuntime.capabilityManifest.organs);

    // The one difference is the completion GATE, and it is DECLARED rather than silent: a refutation
    // re-drives the turn and can end it with AdversarialVerificationExhaustedError, which on a piped
    // call is a hard failure nobody is watching.
    expect(ttyRuntime.surfaceComposition.organs.adversarialVerify).toBeDefined();
    expect(ttyRuntime.surfaceComposition.verifierSubstitution?.mode).toBe("model-skeptic");
    expect(jsonRuntime.surfaceComposition.organs.adversarialVerify).toBeUndefined();
    expect(jsonRuntime.surfaceComposition.verifierSubstitution).toMatchObject({
      mode: "none",
      implementationId: "omega-chat-non-interactive-unarmed-adversarial-verifier/v1"
    });
    expect(jsonRuntime.surfaceComposition.verifierSubstitution?.reason).toContain("non-interactive");

    const leanRuntime = createChatOmegaRuntime({ ...base, args: ["--lean"], isTty: false, json: true });
    expect(leanRuntime.flagshipOrgans).toBe(false);
    expect(leanRuntime.capabilityManifest.organs.contextManager).toBe(false);
    expect(leanRuntime.surfaceComposition.organs.adversarialVerify).toBeUndefined();
    expect(leanRuntime.surfaceComposition.verifierSubstitution).toMatchObject({
      mode: "none",
      implementationId: "omega-chat-lean-no-adversarial-verifier/v1"
    });
  });

  it("arms the completion gate only on an interactive assembly, and never under --lean", () => {
    expect(resolveChatAdversarialVerifierArmed({ args: [], isTty: true, json: false })).toBe(true);
    expect(resolveChatAdversarialVerifierArmed({ args: [], isTty: false, json: false })).toBe(false);
    expect(resolveChatAdversarialVerifierArmed({ args: [], isTty: true, json: true })).toBe(false);
    expect(resolveChatAdversarialVerifierArmed({ args: ["--lean"], isTty: true, json: false })).toBe(false);
  });

  it("keeps executable forge disabled by default and supports explicit opt-in", () => {
    expect(resolveChatForgeEnabled([])).toBe(false);
    expect(resolveChatForgeEnabled(["--forge-tools"])).toBe(true);
    expect(resolveChatForgeEnabled(["--no-forge-tools"])).toBe(false);
    expect(resolveChatForgeEnabled(["--forge-tools", "--no-forge-tools"])).toBe(false);
  });

  it("builds a default-deny pre-action authorizer from read-only tool annotations", async () => {
    // Lead ruling 183: a read-only claim counts only from its source. A tool defined in code is one; the bare claim of
    // `readTool` (no provenance, no identity) is not, so it is left out (read-only-tool-sources.test.ts covers the rest).
    const codeRead = { ...readTool, annotations: { readOnly: true, provenance: { kind: "local", source: "omega-runtime.test" } } } satisfies ToolDefinition;
    expect(await Promise.resolve(createChatPreActionAuthorizer(["--preaction-deny"], [readTool])?.authorize({
      toolName: "read_file", toolCallId: "call-bare", arguments: {}, context: {} as never
    }))).toMatchObject({ allowed: false });
    const authorizer = createChatPreActionAuthorizer(["--preaction-deny"], [codeRead, writeTool]);
    expect(authorizer).toBeDefined();

    const readDecision = await Promise.resolve(authorizer?.authorize({
      toolName: "read_file",
      toolCallId: "call-read",
      arguments: {},
      context: {} as never
    }));
    expect(readDecision).toMatchObject({ allowed: true, reason: "trusted tool" });

    const writeDecision = await Promise.resolve(authorizer?.authorize({
      toolName: "write_file",
      toolCallId: "call-write",
      arguments: {},
      context: {} as never
    }));
    expect(writeDecision).toMatchObject({ allowed: false });
  });

  it("Phase N: wires the context manager into the live runtime and runs a large turn (flagship on)", async () => {
    const seen: string[] = [];
    const recProvider: ModelProvider = {
      id: "rec",
      supports: ["text"],
      async generate(req) {
        seen.push(JSON.stringify(req));
        if (req.messages.some((message) =>
          typeof message.content === "string" && message.content.includes("verification-contract extractor")
        )) {
          return {
            content: JSON.stringify({
              deliverables: [],
              statedCheck: null,
              properties: [],
              sizeLimits: [],
              requiredMechanisms: [],
              mechanismGroundings: [],
              examples: []
            })
          };
        }
        if (req.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
        return { content: "{\"confidence\":0.5,\"rationale\":\"ok\"}" };
      },
      async *stream(req) { seen.push(JSON.stringify(req)); yield { kind: "model.stream.completed", response: { content: "ok" } }; }
    };
    const runtime = createChatOmegaRuntime({
      args: [], cfgArgs: [], provider: recProvider, model: "rec",
      tools: [], memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new LocalSandbox(executedVerifierRoot),
      trace: new InMemoryTraceSink(), isTty: true, json: false, io: {}
    });
    expect(runtime.flagshipOrgans).toBe(true);
    expect(runtime.app.runtime.contextManager).toBeDefined();
    // A >8000-token, text-only turn past the engageMinTokens cost-gate. It has no tool turn, so the
    // manager's review (and any metacognition call) does not run here; the interactive-surface and
    // provider-switch tests below drive trouble turns through the wired manager.
    const bigInput = "context line for the review. ".repeat(4500);
    await runtime.app.runtime.run(
      { id: "probe", name: "Probe", instructions: "respond briefly", model: "rec", sandbox: { mode: "none" } },
      { input: bigInput }
    );
    expect(seen.length, `saw ${seen.length} provider calls`).toBeGreaterThan(0);
  }, 30000);

  it("does not add chat-specific foraging on top of the alpha profile", () => {
    const base = {
      cfgArgs: [], provider, model: "model-x", tools: [], memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(), json: false, io: {}
    } as const;
    const live = createChatOmegaRuntime({ ...base, args: [], isTty: true });
    expect(live.flagshipOrgans).toBe(true);
    expect(live.app.runtime.foraging).toBeUndefined();
    const lean = createChatOmegaRuntime({ ...base, args: ["--lean"], isTty: true });
    expect(lean.flagshipOrgans).toBe(false);
    expect(lean.app.runtime.foraging).toBeUndefined();
  });

  it("wraps the main runtime provider with deterministic organism entry", async () => {
    const recProvider = new RecordingProvider("provider-organism", (request) =>
      request.messages.some((message) => message.role === "tool" && message.name === "run_task_tree")
        ? "finished after task tree"
        : "finished without task tree"
    );
    const runTaskTreeTool = {
      name: "run_task_tree",
      description: "Run the task tree.",
      inputSchema: { type: "object", additionalProperties: true },
      execute: () => ({ ok: true, receipt: "task-tree-started" })
    } satisfies ToolDefinition;
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider: recProvider,
      model: recProvider.id,
      tools: [runTaskTreeTool],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: false,
      io: {}
    });
    const routeControl = chatWorkflowTurnRouteControlMessage({
      routeMode: "organism",
      source: "classifier",
    });
    expect(routeControl).toBeDefined();
    const agent = {
      spec: {
        id: "organism-probe",
        name: "OrganismProbe",
        instructions: "Use tools when instructed.",
        model: recProvider.id,
        sandbox: { mode: "none" as const },
        tools: ["run_task_tree"],
      },
      tools: [runTaskTreeTool],
    };
    runtime.app.registerAgent(agent);

    const output = await runtime.app.runtime.run(
      agent.spec,
      {
        input: "wire memory and tools in parallel across reusable components",
        history: routeControl !== undefined ? [routeControl] : [],
      }
    );

    expect(output.toolResults.map((result) => result.name)).toContain("run_task_tree");
    expect(recProvider.requests).toHaveLength(1);
    expect(recProvider.requests[0]?.prompt).not.toContain("OMEGA_WORKFLOW_ROUTE_CONTROL");
    expect(recProvider.requests[0]?.prompt).toContain("task-tree-started");
  });

  it("uses the current provider for metacognition after a provider switch", async () => {
    const firstProvider = new RecordingProvider("provider-a", "main provider");
    const secondProvider = new RecordingProvider("provider-b", "{\"confidence\":0.5,\"rationale\":\"current provider\"}");
    let currentProvider: ModelProvider = firstProvider;
    // TTY with --json keeps the monitor consulted (the interactive surface without --json skips the
    // unread call, see the next test), so the real constructor's provider binding is checked here.
    const runtime = createChatOmegaRuntime({
      args: [],
      cfgArgs: [],
      provider: firstProvider,
      getProvider: () => currentProvider,
      model: firstProvider.id,
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true,
      json: true,
      io: {}
    });
    currentProvider = secondProvider;
    const review = {
      turn: 1,
      anchor: {
        systemPrompt: "respond briefly",
        goal: "inspect the current provider",
        constraints: [],
      },
      messages: [{ role: "user" as const, content: "context line for the metacognitive monitor. ".repeat(3000) }],
      estTokens: 9_000,
      recallCoverage: 0,
      rotSignals: [],
      repeatCount: 0,
      turnsSinceCoreProgress: 1,
      sandboxId: "provider-ref-test",
    };

    // The chat flagship monitor spends no model call on a healthy turn (past engageMinTokens).
    const healthy = await runtime.app.runtime.contextManager!.reviewTurn(review);
    expect([...firstProvider.requests, ...secondProvider.requests]
      .filter((request) => request.agentId === "chat-metacognition-monitor")).toEqual([]);
    expect(healthy.fokSource).toBe("proxy");

    // Three turns without progress is a trouble signal: the monitor is consulted, on the
    // provider that is current NOW, with a bounded request.
    const troubled = await runtime.app.runtime.contextManager!.reviewTurn({ ...review, turnsSinceCoreProgress: 3 });
    expect(troubled.fokSource).toBe("model");
    const monitorRequests = secondProvider.requests.filter((request) => request.agentId === "chat-metacognition-monitor");
    expect(monitorRequests).toHaveLength(1);
    expect(monitorRequests[0]!.prompt.length).toBeLessThanOrEqual(6_000);
    expect(secondProvider.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: "chat-metacognition-monitor",
        agentModel: "provider-b",
      })
    ]));
  }, 30000);

  it("spends no metacognition call on the interactive surface, where no threshold reads the model's confidence", async () => {
    const provider = new RecordingProvider("provider-meta", "{\"confidence\":0.05,\"rationale\":\"lost\"}");
    const runtime = createChatOmegaRuntime({
      args: [],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true,
      json: false,
      io: {}
    });
    // The web GUI builds its organs from the same seam.
    const web = buildLocalSurfaceOrgans({ provider, model: provider.id, env: {} });
    const review = {
      turn: 1,
      anchor: { systemPrompt: "respond briefly", goal: "fix the failing build", constraints: [] },
      messages: [{ role: "user" as const, content: "context line for the review. ".repeat(3000) }],
      estTokens: 9_000,
      recallCoverage: 0,
      rotSignals: [],
      repeatCount: 0,
      turnsSinceCoreProgress: 1,
      sandboxId: "interactive-surface-test",
    };
    const troubleTurns = [
      { ...review, turnsSinceCoreProgress: 3 },
      { ...review, repeatCount: 2, repeatedToolKey: "run_shell:npm test" },
      { ...review, estTokens: 110_000 },
    ];
    for (const manager of [runtime.app.runtime.contextManager!, web.contextManager!]) {
      for (const turn of troubleTurns) {
        const reviewed = await manager.reviewTurn(turn);
        expect(reviewed.fokSource).toBe("proxy");
        expect(reviewed.metacognitionTrigger).toBeUndefined();
        expect(reviewed.decision.action).toBe("continue");
      }
    }
    expect(provider.requests.filter((request) => request.agentId === "chat-metacognition-monitor")).toEqual([]);
  }, 30000);

  it("uses the current provider for the local model skeptic verifier", async () => {
    const firstProvider = new RecordingProvider("provider-a", "completed");
    const secondProvider = new RecordingProvider("provider-b", (request) =>
      request.agent.id === "chat-model-skeptic-verifier" ? "VERDICT: CORRECT" : "unexpected"
    );
    let currentProvider: ModelProvider = firstProvider;
    const runtime = createChatOmegaRuntime({
      args: [],
      cfgArgs: [],
      provider: firstProvider,
      getProvider: () => currentProvider,
      model: firstProvider.id,
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true,
      json: false,
      io: {}
    });
    currentProvider = secondProvider;
    runtime.app.runtime.tools.register(patchTool);

    // Task-shaped probe that CHANGES something: the skeptic abstains on conversational turns
    // (c54a7151) and on runs that claim no effect, so the probe leads with a work verb and
    // dispatches `apply_patch` — otherwise there is no request to attribute to the current provider.
    await runtime.app.runtime.run(
      { id: "skeptic-probe", name: "SkepticProbe", instructions: "respond", model: firstProvider.id, sandbox: { mode: "none" }, tools: [patchTool.name] },
      { input: "fix the provider wiring so the local verifier follows the active provider" }
    );

    expect(secondProvider.requests).toContainEqual(expect.objectContaining({
      agentId: "chat-model-skeptic-verifier",
      agentModel: "provider-b"
    }));
  });

  it("aborts the local model skeptic with the active run signal and ignores a late completion", async () => {
    const controller = new AbortController();
    const abortError = new Error("cancel the skeptic request");
    let verifierStarted!: () => void;
    const started = new Promise<void>((resolve) => { verifierStarted = resolve; });
    let verifierSignal: AbortSignal | undefined;
    let abortObserved = false;
    let lateCompletionLanded = false;
    let completeVerifier!: () => void;
    const deferredProvider: ModelProvider = {
      id: "deferred-skeptic-provider",
      supports: ["text"],
      async generate(request) {
        if (request.agent.id !== "chat-model-skeptic-verifier") {
          return patchFirst(request) ?? { content: "completed" };
        }
        verifierSignal = request.signal;
        verifierStarted();
        return new Promise<ModelResponse>((resolve, reject) => {
          let settled = false;
          const abort = () => {
            settled = true;
            abortObserved = true;
            reject(abortError);
          };
          request.signal?.addEventListener("abort", abort, { once: true });
          completeVerifier = () => {
            if (!settled) {
              lateCompletionLanded = true;
              resolve({ content: "VERDICT: CORRECT" });
            }
          };
        });
      }
    };
    const runtime = createChatOmegaRuntime({
      args: [],
      cfgArgs: [],
      provider: deferredProvider,
      model: deferredProvider.id,
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true,
      json: false,
      io: {}
    });

    runtime.app.runtime.tools.register(patchTool);
    // Task-shaped probe that CHANGES something: the skeptic abstains on conversational turns
    // (c54a7151) and on runs that claim no effect, so the abort wiring below only exists to observe
    // when the turn names work and dispatches a state-changing tool.
    const run = runtime.app.runtime.run(
      { id: "abort-skeptic", name: "AbortSkeptic", instructions: "respond", model: deferredProvider.id, sandbox: { mode: "none" }, tools: [patchTool.name] },
      { input: "fix the abort plumbing so cancellation reaches the skeptic verifier", signal: controller.signal }
    );
    await started;
    expect(verifierSignal).toBe(controller.signal);

    controller.abort(abortError);
    await expect(run).rejects.toBe(abortError);
    expect(abortObserved).toBe(true);
    completeVerifier();
    await Promise.resolve();
    expect(lateCompletionLanded).toBe(false);
  });

  it("uses the current provider for forge codegen after a provider switch", async () => {
    const firstProvider = new RecordingProvider("provider-a", "stale provider");
    const secondProvider = new StreamingRecordingProvider("provider-b", JSON.stringify({
      code: "function add_numbers(input) { return input.a + input.b; }",
      description: "Adds two numbers.",
      tests: [{ name: "adds", input: { a: 2, b: 3 }, assertion: "equals", expected: 5 }],
      inputSchema: { a: { type: "number" }, b: { type: "number" } }
    }));
    let currentProvider: ModelProvider = firstProvider;
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: ["--forge-tools"],
      provider: firstProvider,
      getProvider: () => currentProvider,
      model: firstProvider.id,
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: false,
      io: {}
    });
    currentProvider = secondProvider;

    const forgeTool = runtime.app.runtime.tools.get("forge_tool");
    expect(forgeTool).toBeDefined();
    const forged = await forgeTool!.execute({ capability: "add_numbers", reason: "need math" }, {} as never);

    expect(forged).toMatchObject({
      ok: true,
      adopted: true,
    });
    expect(firstProvider.requests).toHaveLength(0);
    expect(secondProvider.requests).toEqual([expect.objectContaining({
      agentId: "chat-forge-codegen",
      agentModel: "provider-b",
    })]);
  });

  it("constructs the app with chat-owned framework posture flags", () => {
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: ["--preaction-deny"],
      provider,
      model: "model-x",
      tools: [readTool],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => {
        throw new Error("sandbox is not used during runtime construction");
      },
      trace: new InMemoryTraceSink(),
      isTty: true,
      json: false,
      io: {}
    });

    const registeredProvider = runtime.app.runtime.providers.get(provider.id);
    expect(registeredProvider?.id).toBe(provider.id);
    expect(registeredProvider).not.toBe(provider);
    expect(runtime.preactionDeny).toBe(true);
    expect(runtime.preActionAuthorizer).toBeDefined();
    expect(runtime.flagshipOrgans).toBe(false);
    expect(runtime.forgeEnabled).toBe(false);
  });

  it("constructs the app with executable forge only after configured opt-in", () => {
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: ["--preaction-deny", "--forge-tools"],
      provider,
      model: "model-x",
      tools: [readTool],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => {
        throw new Error("sandbox is not used during runtime construction");
      },
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: false,
      io: {}
    });

    expect(runtime.forgeEnabled).toBe(true);
  });

  it("pins the offline stub id to EchoModelProvider so the skeptic guard cannot drift", () => {
    expect(OFFLINE_ECHO_PROVIDER_ID).toBe(new EchoModelProvider().id);
  });

  it("completes an echo-backend turn instead of failing adversarial verification", async () => {
    // Regression: the echo stub replays the skeptic prompt verbatim, so the verifier read the
    // prompt's own verdict legend + `FLAW: <the specific, actionable flaw to fix>` placeholder as a
    // refutation and every turn died with AdversarialVerificationExhaustedError.
    const echo = new EchoModelProvider();
    const runtime = createChatOmegaRuntime({
      args: [], cfgArgs: [], provider: echo, model: echo.id, tools: [],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
      isTty: true, json: false, io: {}
    });

    const output = await runtime.app.runtime.run(
      { id: "echo-probe", name: "EchoProbe", instructions: "respond", model: echo.id, sandbox: { mode: "none" } },
      { input: "hello there" }
    );

    expect(output.content).toContain("Echo: hello there");
  }, 30000);

  it("re-arms the skeptic the moment a real provider replaces the echo stub", async () => {
    const echo = new EchoModelProvider();
    const real = new RecordingProvider("provider-real", (request) =>
      request.agent.id === "chat-model-skeptic-verifier" ? "VERDICT: CORRECT" : "answered");
    let currentProvider: ModelProvider = echo;
    const runtime = createChatOmegaRuntime({
      args: [], cfgArgs: [], provider: echo, getProvider: () => currentProvider, model: echo.id,
      tools: [], memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
      isTty: true, json: false, io: {}
    });
    currentProvider = real;

    // The main agent still answers from the echo stub, which cannot dispatch a tool, so the re-arm is
    // observed at the verifier seam with the dispatch record a state-changing run carries: the skeptic
    // abstains on conversational turns (c54a7151) and on runs that claim no effect.
    const armed = runtime.app.runtime.adversarialVerify;
    if (armed === undefined || !("verifier" in armed)) throw new Error("expected the injected chat skeptic");
    const verdict = await armed.verifier.verify({
      task: "fix the skeptic re-arm so it judges again once a model is connected",
      claimedSolution: "answered",
      toolCalls: [{ name: patchTool.name, readOnly: false, ok: true }]
    });

    expect(verdict).toMatchObject({ verdict: "likely_correct", accept: true });
    expect(real.requests).toContainEqual(expect.objectContaining({
      agentId: "chat-model-skeptic-verifier"
    }));
  }, 30000);

  it("honours --max-turns instead of silently ignoring it", () => {
    expect(resolveChatMaxTurns([], Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(resolveChatMaxTurns(["--max-turns", "3"], Number.MAX_SAFE_INTEGER)).toBe(3);
    expect(() => resolveChatMaxTurns(["--max-turns", "0"], 8)).toThrow(/whole number of rounds >= 1/);
    expect(() => resolveChatMaxTurns(["--max-turns", "2.5"], 8)).toThrow(/whole number of rounds >= 1/);
    expect(() => resolveChatMaxTurns(["--max-turns"], 8)).toThrow(/whole number of rounds >= 1/);

    const bounded = createChatOmegaRuntime({
      args: [], cfgArgs: ["--max-turns", "3"], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool,
      sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
      isTty: true, json: false, io: {}
    });
    expect(bounded.app.runtime.maxTurns).toBe(3);
    expect(bounded.app.controller.receipt.identity.scheduling.turns).toMatchObject({ maxTurns: 3 });
  });

  it("refuses --max-turns when the run is unbounded by construction", () => {
    expect(() => createChatOmegaRuntime({
      args: [], cfgArgs: ["--max-turns", "3"], provider, model: "model-x", tools: [readTool],
      memory: new InMemoryMemoryStore(), approveTool, unboundedTurns: true,
      sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
      isTty: true, json: false, io: {}
    })).toThrow(/prohibits --max-turns/);
  });

  it("binds rich-chat forge into the canonical active-organ manifest", () => {
    const runtime = createChatOmegaRuntime({
      args: [],
      cfgArgs: ["--forge-tools"],
      provider,
      model: "model-x",
      tools: [readTool],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true,
      json: false,
      io: { env: {} }
    });

    expect(runtime.app.controller.receipt.identity.resolvedRuntime.organs).toContainEqual({
      id: "toolForgeEngine",
      config: { enabled: true, source: "chat-flag" }
    });
  });

  it("masks a session prompt only while the privacy toggle is enabled", async () => {
    const maskedProvider = new RecordingProvider("pii-provider");
    let enabled = true;
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider: maskedProvider,
      model: maskedProvider.id,
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      piiMaskingEnabled: () => enabled,
      io: {}
    });
    const agent = {
      id: "privacy-probe",
      name: "Privacy probe",
      instructions: "Answer briefly.",
      model: maskedProvider.id,
      sandbox: { mode: "none" as const }
    };
    runtime.app.registerAgent({ spec: agent, tools: [] });

    await runtime.app.runtime.run(agent, { input: "Email alice@example.com" });
    expect(maskedProvider.requests[0]?.prompt).not.toContain("alice@example.com");
    expect(maskedProvider.requests[0]?.prompt).toContain(".com");

    enabled = false;
    await runtime.app.runtime.run(agent, { input: "Email alice@example.com", sessionId: "privacy-off" });
    expect(maskedProvider.requests[1]?.prompt).toContain("alice@example.com");
  });
});
