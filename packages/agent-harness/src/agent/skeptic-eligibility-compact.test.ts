// Model-skeptic eligibility ("auto" default, "effectful", "all") and compact verdict posture
// on fullProfile() and buildOrgans().
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { buildOrgans } from "./organs.js";
import { createHarnessResolvedRuntimeManifest } from "./parity.js";
import { fullProfile, type HarnessProfile, type ModelSkepticAdversarialVerifyConfig } from "./profiles.js";

const dirs: string[] = [];
function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir, `${dir}.audit`);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTools() {
  return [
    {
      ...defineTool({
        name: "lookup_booking",
        description: "Read booking details",
        inputSchema: { type: "object", properties: { booking_id: { type: "string" } } },
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: async () => JSON.stringify({ booking_id: "B1", tier: "basic", refundable: false })
      }),
      mutating: false
    },
    defineTool({
      name: "calculate",
      description: "Pure arithmetic helper (neither readOnly nor mutating)",
      inputSchema: { type: "object", properties: { expr: { type: "string" } } },
      annotations: { approval: { mode: "never" } },
      execute: async () => "120"
    }),
    {
      ...defineTool({
        name: "cancel_booking",
        description: "Cancel a booking",
        inputSchema: { type: "object", properties: { booking_id: { type: "string" } } },
        annotations: { approval: { mode: "never" } },
        execute: async () => JSON.stringify({ booking_id: "B1", status: "canceled" })
      }),
      mutating: true
    }
  ];
}

function makeProvider(opts: {
  readonly modelId?: string;
  readonly agentTurns: readonly ModelResponse[];
  readonly skepticVerdict?: string;
}) {
  const calls: ModelRequest[] = [];
  let idx = 0;
  const provider: ModelProvider = {
    id: opts.modelId ?? "openrouter:google/gemini-3.5-flash",
    supports: ["text"],
    honorsMaxOutputTokens: true,
    limits: { outputTokens: { value: 16_384, source: "builtin" } },
    async generate(request) {
      calls.push({ ...request, messages: [...request.messages] });
      if (request.agent.id.includes("skeptic")) {
        return { content: opts.skepticVerdict ?? "VERDICT: WRONG\nFLAW: missing extra proof" };
      }
      const next = opts.agentTurns[Math.min(idx, opts.agentTurns.length - 1)]!;
      idx += 1;
      return next;
    }
  };
  return {
    provider,
    calls,
    skepticCalls: () => calls.filter((c) => c.agent.id.includes("skeptic")),
    primaryCalls: () => calls.filter((c) => !c.agent.id.includes("skeptic"))
  };
}

function profileWith(advOverride?: ModelSkepticAdversarialVerifyConfig): HarnessProfile {
  const base = fullProfile({ webSearch: false, maxTurns: 20 });
  return {
    ...base,
    organs: {
      ...base.organs,
      foraging: false,
      toolForgeEngine: false,
      ...(advOverride !== undefined ? { adversarialVerify: advOverride } : {})
    }
  };
}

function makeScenario(opts: {
  readonly modelId?: string;
  readonly agentTurns: readonly ModelResponse[];
  readonly skepticVerdict?: string;
  readonly advOverride?: ModelSkepticAdversarialVerifyConfig;
}) {
  const p = makeProvider(opts);
  const tools = makeTools();
  const agent = createHarnessAgent({
    profile: profileWith(opts.advOverride),
    provider: p.provider,
    instructions: "Support agent.",
    extraTools: tools,
    sandboxKind: "local"
  });
  return { ...p, agent, tools };
}

/**
 * A follow-up turn of an ongoing conversation: the profile's own organ wiring (`buildOrgans`) on a
 * core runtime whose `RunInput.history` carries the prior turns.
 */
async function runFollowUp(opts: {
  readonly agentTurns: readonly ModelResponse[];
  readonly input: string;
  readonly history: Message[];
}) {
  const p = makeProvider(opts);
  const wiring = buildOrgans({ organs: profileWith().organs, provider: p.provider, env: {} });
  const tools = new ToolRegistry();
  for (const tool of makeTools()) tools.register(tool as never);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(p.provider),
    tools,
    maxTurns: 12,
    adversarialVerify: wiring.adversarialVerify!
  });
  const agent: AgentSpec = {
    id: "support-agent",
    name: "Support agent",
    model: p.provider.id,
    instructions: "Support agent.",
    tools: makeTools().map((tool) => tool.name),
    sandbox: { mode: "none" }
  };
  const out = await runtime.run(agent, { input: opts.input, history: opts.history });
  return { ...p, out, verification: out.metadata?.adversarialVerification };
}

describe("fullProfile() default model-skeptic eligibility and compact verdict", () => {
  it("abstains with 0 skeptic calls on a first-turn clarifying question", async () => {
    const s = makeScenario({
      agentTurns: [{ content: "Could you please share your name and booking ID?" }]
    });
    const result = await s.agent.runTask({
      taskId: "clarify",
      goal: "I need to cancel my booking.",
      workdir: scratch("skeptic-clarify-"),
      allowedTools: s.tools.map((t) => t.name)
    });
    expect(result.status).toBe("completed");
    expect(s.skepticCalls()).toHaveLength(0);
    expect(s.primaryCalls()).toHaveLength(1);
    expect(result.verification).toMatchObject({ status: "abstained", capability: "verifiable_contract" });
  });

  it("abstains with 0 skeptic calls on read-only + non-mutating helper + confirmation prompt", async () => {
    const s = makeScenario({
      agentTurns: [
        { content: "", toolCalls: [{ id: "c1", name: "lookup_booking", arguments: { booking_id: "B1" } }] },
        { content: "", toolCalls: [{ id: "c2", name: "calculate", arguments: { expr: "100+20" } }] },
        { content: "I found booking B1 ($120 fee). Please confirm if you would like me to proceed with canceling it." }
      ]
    });
    const result = await s.agent.runTask({
      taskId: "confirm",
      goal: "Check booking B1 and tell me the fee before canceling.",
      workdir: scratch("skeptic-confirm-"),
      allowedTools: s.tools.map((t) => t.name)
    });
    expect(result.status).toBe("completed");
    expect(s.skepticCalls()).toHaveLength(0);
    expect(s.primaryCalls()).toHaveLength(3);
    expect(result.verification).toMatchObject({ status: "abstained", capability: "verifiable_contract" });
  });

  it("abstains with 0 skeptic calls on an explicit policy refusal", async () => {
    const s = makeScenario({
      agentTurns: [
        { content: "", toolCalls: [{ id: "c1", name: "lookup_booking", arguments: { booking_id: "B1" } }] },
        { content: "I cannot cancel booking B1 because basic bookings are non-refundable after 24 hours." }
      ]
    });
    const result = await s.agent.runTask({
      taskId: "refusal",
      goal: "Cancel booking B1.",
      workdir: scratch("skeptic-refusal-"),
      allowedTools: s.tools.map((t) => t.name)
    });
    expect(result.status).toBe("completed");
    expect(s.skepticCalls()).toHaveLength(0);
    expect(result.verification).toMatchObject({ status: "abstained", capability: "declined_task" });
  });

  it("abstains with 0 skeptic calls on a multi-turn conversational follow-up", async () => {
    const r = await runFollowUp({
      agentTurns: [{ content: "You're welcome! Have a great day." }],
      input: "Thanks, that's all!",
      history: [
        { role: "user", content: "Check booking B1." },
        { role: "assistant", content: "Booking B1 is confirmed." }
      ]
    });
    expect(r.skepticCalls()).toHaveLength(0);
    expect(r.verification).toMatchObject({ status: "abstained", capability: "effectful_work" });
  });

  it("verifies an effectful write in a multi-turn conversation with the compact verdict, low reasoning effort and default continuations", async () => {
    const r = await runFollowUp({
      agentTurns: [
        { content: "", toolCalls: [{ id: "c1", name: "cancel_booking", arguments: { booking_id: "B1" } }] },
        { content: "Booking B1 has been canceled." }
      ],
      input: "Yes, go ahead.",
      history: [
        { role: "user", content: "Please cancel booking B1." },
        { role: "assistant", content: "Please confirm you want to cancel booking B1." }
      ]
    });
    // continueOnRefutation keeps its documented default on follow-up turns:
    // 1 initial + 1 repair + 2 continuations = 4 skeptic calls.
    expect(r.skepticCalls()).toHaveLength(4);
    const skepticReq = r.skepticCalls()[0]!;
    expect(skepticReq.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(String(skepticReq.messages[0]!.content)).toContain("Reply with at most two lines");
    expect(String(skepticReq.messages[1]!.content)).toContain("ongoing multi-turn conversation");
    expect(skepticReq.reasoningEffort).toBe("low");
    expect(r.verification).toMatchObject({ status: "refuted", claim: expect.stringContaining("missing extra proof") });
  });

  it("keeps single-shot declarative completion answers verified with default continuations", async () => {
    const s = makeScenario({
      modelId: "mock-non-reasoning",
      agentTurns: [{ content: "Answer: 42" }]
    });
    const result = await s.agent.runTask({
      taskId: "single-shot",
      goal: "What is 6 * 7?",
      workdir: scratch("skeptic-single-"),
      allowedTools: s.tools.map((t) => t.name)
    });
    expect(result.status).toBe("completed");
    // 1 initial + 1 repair + 2 continuations = 4 skeptic calls
    expect(s.skepticCalls()).toHaveLength(4);
    expect(s.skepticCalls()[0]!.reasoningEffort).toBeUndefined();
    expect(s.skepticCalls()[0]!.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(result.verification).toMatchObject({ status: "refuted" });
  });

  it("honors explicit eligibility='all' and compactVerdict=false opt-outs and records them in parity manifests only when declared", async () => {
    const s = makeScenario({
      advOverride: { maxRetries: 1, eligibility: "all", compactVerdict: false },
      agentTurns: [{ content: "Could you provide your booking ID?" }],
      skepticVerdict: "VERDICT: CORRECT"
    });
    const result = await s.agent.runTask({
      taskId: "opt-all",
      goal: "Help me.",
      workdir: scratch("skeptic-all-"),
      allowedTools: s.tools.map((t) => t.name)
    });
    expect(result.status).toBe("completed");
    expect(s.skepticCalls()).toHaveLength(1);
    expect(s.skepticCalls()[0]!.messages.map((m) => m.role)).toEqual(["user"]);
    expect(s.skepticCalls()[0]!.reasoningEffort).toBeUndefined();

    const manifestFor = (profile: HarnessProfile) =>
      createHarnessResolvedRuntimeManifest({
        profile,
        runtimeOrgans: { adversarialVerify: {} },
        approvalMode: "auto-approve",
        riskThreshold: "high",
        memoryMode: "in-memory",
        durability: "ephemeral",
        sandboxKind: "local",
        policyMode: "none",
        budgetMode: OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE
      }).organs.find((o) => o.id === "adversarialVerify")?.config;

    const defaultConfig = manifestFor(fullProfile());
    expect(defaultConfig).not.toHaveProperty("eligibility");
    expect(defaultConfig).not.toHaveProperty("compactVerdict");

    const explicitConfig = manifestFor({
      ...fullProfile(),
      organs: {
        ...fullProfile().organs,
        adversarialVerify: { maxRetries: 1, eligibility: "effectful", compactVerdict: true }
      }
    });
    expect(explicitConfig).toMatchObject({ eligibility: "effectful", compactVerdict: true });
  });

  it("abstains under eligibility='effectful' on a read-only single-shot answer and verifies an effectful one", async () => {
    const readOnly = makeScenario({
      advOverride: { maxRetries: 1, eligibility: "effectful" },
      agentTurns: [
        { content: "", toolCalls: [{ id: "c1", name: "lookup_booking", arguments: { booking_id: "B1" } }] },
        { content: "Booking B1 is a basic, non-refundable booking." }
      ]
    });
    const readOnlyResult = await readOnly.agent.runTask({
      taskId: "effectful-read",
      goal: "Tell me about booking B1.",
      workdir: scratch("skeptic-eff-read-"),
      allowedTools: readOnly.tools.map((t) => t.name)
    });
    expect(readOnly.skepticCalls()).toHaveLength(0);
    expect(readOnlyResult.verification).toMatchObject({ status: "abstained", capability: "effectful_work" });

    const write = makeScenario({
      advOverride: { maxRetries: 1, eligibility: "effectful" },
      agentTurns: [
        { content: "", toolCalls: [{ id: "c1", name: "cancel_booking", arguments: { booking_id: "B1" } }] },
        { content: "Booking B1 has been canceled." }
      ],
      skepticVerdict: "VERDICT: CORRECT"
    });
    const writeResult = await write.agent.runTask({
      taskId: "effectful-write",
      goal: "Cancel booking B1.",
      workdir: scratch("skeptic-eff-write-"),
      allowedTools: write.tools.map((t) => t.name)
    });
    expect(write.skepticCalls()).toHaveLength(1);
    expect(writeResult.verification).toMatchObject({ status: "verified" });
  });
});
