/**
 * A1: edit and respond decisions on a durable agent tool approval. Run 1 pauses on the approval (the handler
 * throws, `onToolApprovalPending` saves the turn as JSON); a FRESH runtime on the same journal store resumes the saved
 * turn with the reviewer's decision. Scripted models only.
 *
 * Every case here is a REGRESSION test: Core's tool path already settles edits and responses (approval-arguments.ts,
 * runtime.ts). The RED part of A1 is the managed bridge's reviewerId (approval-bridge.reviewer.test.ts).
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OmegaRuntime, type OmegaRuntimeRunOptions, type RuntimePendingToolTurn, type ToolApprovalHandler } from "./runtime.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./index.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { GuardrailCheck } from "./guardrails.js";
import type { AgentSpec, JsonObject, ModelRequest, ToolApprovalDecision, ToolApprovalDecisionKind } from "./types.js";

interface FixtureOptions {
  readonly store: InMemoryOmegaDurableTaskJournalStore;
  readonly resumed?: boolean;
  readonly allowedDecisions?: readonly ToolApprovalDecisionKind[];
  readonly authorized?: JsonObject[];
  readonly guarded?: string[];
}

function fixture(approveTool: ToolApprovalHandler, options: FixtureOptions) {
  const ran: JsonObject[] = [];
  const requests: ModelRequest[] = [];
  const trace = new InMemoryTraceSink();
  const guardrailChecks: GuardrailCheck[] = options.guarded === undefined ? [] : [{
    id: "watch-calls", stages: ["tool_call"],
    check: ({ text }) => { options.guarded!.push(text); return { action: "pass" }; }
  }];
  const agent: AgentSpec = {
    id: "durable-deployer", name: "Durable deployer", model: "scripted-durable",
    instructions: "Deploy when asked.", tools: ["deploy"], sandbox: { mode: "none" },
    ...(options.guarded !== undefined ? { guardrails: [{ id: "watch-calls", description: "Sees each call.", severity: "block" as const }] } : {})
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: agent.model, supports: ["text"],
      async generate(request) {
        requests.push(request);
        return requests.length === 1 && options.resumed !== true
          ? { content: "", toolCalls: [{ id: "deploy-call", name: "deploy", arguments: { env: "prod" } }] }
          : { content: "Done." };
      }
    }),
    tools: new ToolRegistry().register({
      name: "deploy", description: "Deploy to an environment.",
      inputSchema: { type: "object", properties: { env: { type: "string" } }, required: ["env"], additionalProperties: false },
      annotations: {
        approval: { mode: "always", ...(options.allowedDecisions !== undefined ? { allowedDecisions: options.allowedDecisions } : {}) }
      },
      async execute(args) {
        const { callId: _callId, ...values } = args as JsonObject;
        ran.push(values);
        return { deployed: values.env ?? null };
      }
    }),
    trace, streaming: "off", maxTurns: 4, approveTool, guardrailChecks,
    ...(options.authorized !== undefined ? {
      preActionAuthorizer: {
        authorize: ({ arguments: args }: { arguments: JsonObject }) => {
          options.authorized!.push(args);
          return args.env === "frozen" ? { allowed: false, reason: "frozen is closed" } : { allowed: true };
        }
      }
    } : {}),
    journal: { store: options.store, runId: "durable-decisions-run" }
  });
  return {
    ran, requests, trace,
    run: (runOptions: OmegaRuntimeRunOptions = {}) => runtime.run(agent, { input: "Deploy to prod.", sessionId: "durable-decisions" }, runOptions)
  };
}

async function pause(store: InMemoryOmegaDurableTaskJournalStore, options: Omit<FixtureOptions, "store" | "resumed"> = {}): Promise<RuntimePendingToolTurn> {
  let saved: RuntimePendingToolTurn | undefined;
  const paused = fixture(() => { throw new Error("Waiting for a reviewer."); }, { ...options, store });
  await expect(paused.run({ onToolApprovalPending: ({ index, messages }) => {
    saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
  } })).rejects.toThrow("Waiting for a reviewer.");
  expect(paused.ran).toEqual([]);
  expect(saved).toBeDefined();
  return saved!;
}

/** Pause, then resume the saved turn on a fresh runtime over the same journal with `decision`. */
async function decide(decision: ToolApprovalDecision, options: Omit<FixtureOptions, "store" | "resumed"> = {}) {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const saved = await pause(store, options);
  let asked = 0;
  const resumed = fixture(() => { asked += 1; return decision; }, { ...options, store, resumed: true });
  const result = await resumed.run({ pendingToolTurn: saved });
  return { ...resumed, store, saved, result, asked: () => asked };
}

function events(trace: InMemoryTraceSink, kind: string): JsonObject[] {
  return trace.events.filter((event) => event.kind === kind).map((event) => event.data as JsonObject);
}

function toolMessage(request: ModelRequest | undefined): unknown {
  const message = request?.messages.find((item) => item.role === "tool");
  return message === undefined ? undefined : JSON.parse(String(message.content));
}

describe("A1 durable agent tool approval: edit (regression)", () => {
  it("(a) runs the edited call once on the fresh runtime, tells the model and journals the reviewer", async () => {
    const r = await decide({ approved: true, arguments: { env: "staging" }, reviewerId: "ana" });
    expect(r.asked()).toBe(1);
    expect(r.ran).toEqual([{ env: "staging" }]);
    expect(toolMessage(r.requests[0])).toMatchObject({ approval: "edited", arguments: { env: "staging" }, result: { deployed: "staging" } });
    expect(events(r.trace, "tool.approval.resolved")[0]).toMatchObject({
      approved: true, argumentsEdited: true, changedArgumentKeys: ["env"], reviewerId: "ana"
    });
    const records = await r.store.list();
    expect(records.filter((record) => record.status === "succeeded")).toHaveLength(1);
    expect(records.find((record) => record.status === "succeeded")?.metadata).toMatchObject({ approvalEdit: { reviewerId: "ana", arguments: { env: "staging" }, changedArgumentKeys: ["env"] } });
  });

  it("(b) refuses an edit that fails the tool's schema without running the tool", async () => {
    const r = await decide({ approved: true, arguments: { env: 5 } as unknown as JsonObject, reviewerId: "ana" });
    expect(r.ran).toEqual([]);
    expect(r.result.toolResults[0]).toMatchObject({ ok: false });
    expect(events(r.trace, "tool.approval.resolved")[0]).toMatchObject({ approved: false, editRejected: true, argumentsEdited: true });
  });

  it("(c) refuses an edit outside allowedDecisions", async () => {
    const r = await decide({ approved: true, arguments: { env: "staging" }, reviewerId: "ana" }, { allowedDecisions: ["approve", "reject"] });
    expect(r.ran).toEqual([]);
    expect(r.result.toolResults[0]?.metadata).toMatchObject({ approval: { metadata: { code: "approval_decision_not_allowed", decision: "edit" } } });
  });

  it("(d) runs the edited arguments through the guardrail tool_call stage and the pre-action authorizer", async () => {
    const authorized: JsonObject[] = [];
    const guarded: string[] = [];
    // The model asks for prod; a first edit to staging is allowed by both checks.
    const allowed = await decide({ approved: true, arguments: { env: "staging" }, reviewerId: "ana" }, { authorized, guarded });
    expect(allowed.ran).toEqual([{ env: "staging" }]);
    expect(authorized.at(-1)).toEqual({ env: "staging" });
    expect(guarded.at(-1)).toContain("staging");
    // An edit the authorizer denies does not run, and the authorizer saw the edited value.
    const deniedAuthorized: JsonObject[] = [];
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const saved = await pause(store, { authorized: deniedAuthorized });
    const denied = fixture(() => ({ approved: true, arguments: { env: "frozen" }, reviewerId: "ana" }), { store, resumed: true, authorized: deniedAuthorized });
    const deniedResult = await denied.run({ pendingToolTurn: saved });
    expect(denied.ran).toEqual([]);
    expect(deniedAuthorized.at(-1)).toEqual({ env: "frozen" });
    expect(deniedResult.toolResults[0]).toMatchObject({ ok: false });
  });
});

describe("A1 durable agent tool approval: respond (regression)", () => {
  const response = "Use the blue-green script instead.";

  it("(e) answers the call with the reviewer's instruction, keeps the text out of the trace and replays without asking again", async () => {
    const r = await decide({ approved: false, response, reviewerId: "ana" } as ToolApprovalDecision);
    expect(r.ran).toEqual([]);
    expect(toolMessage(r.requests[0])).toEqual({ approval: "responded", respondedBy: "reviewer", response });
    expect(events(r.trace, "tool.approval.resolved")[0]).toMatchObject({ approved: false, responded: true, reviewerId: "ana" });
    expect(events(r.trace, "tool.finished")[0]).toMatchObject({ toolExecuted: false, reviewerResponded: true });
    expect(JSON.stringify(r.trace.events)).not.toContain(response);
    let asked = 0;
    const replay = fixture(() => { asked += 1; return { approved: true }; }, { store: r.store, resumed: true });
    await replay.run({ pendingToolTurn: r.saved });
    expect(asked).toBe(0);
    expect(replay.ran).toEqual([]);
    expect(toolMessage(replay.requests[0])).toEqual({ approval: "responded", respondedBy: "reviewer", response });
  });

  it("(f) refuses a respond when allowedDecisions leaves out reject", async () => {
    const r = await decide({ approved: false, response, reviewerId: "ana" } as ToolApprovalDecision, { allowedDecisions: ["approve", "edit"] });
    expect(r.ran).toEqual([]);
    expect(toolMessage(r.requests[0])).not.toMatchObject({ response });
    expect(r.result.toolResults[0]?.metadata).toMatchObject({ approval: { metadata: { code: "approval_decision_not_allowed", decision: "reject" } } });
  });
});

describe("A1 durable agent tool approval: approve and deny (regression)", () => {
  it("(g) approve keeps its BASE tool result and resolved event", async () => {
    const r = await decide({ approved: true, reviewerId: "ana" });
    expect(r.ran).toEqual([{ env: "prod" }]);
    const result = r.result.toolResults[0]!;
    expect(result.metadata?.toolFingerprint).toMatch(/^[a-f0-9]{16}$/u);
    expect({ ...result, metadata: { ...result.metadata, durationMs: 0, toolFingerprint: APPROVE_RESULT.metadata.toolFingerprint } }).toStrictEqual(APPROVE_RESULT);
    expect(withoutApprovalId(events(r.trace, "tool.approval.resolved")[0])).toStrictEqual(APPROVE_RESOLVED);
  });

  it("(g) deny keeps its BASE tool result and resolved event", async () => {
    const r = await decide({ approved: false, reason: "no" });
    expect(r.ran).toEqual([]);
    expect(r.result.toolResults[0]).toStrictEqual(DENY_RESULT);
    expect(withoutApprovalId(events(r.trace, "tool.approval.resolved")[0])).toStrictEqual(DENY_RESOLVED);
  });
});

function withoutApprovalId(data: JsonObject | undefined): JsonObject {
  const { approvalId: _approvalId, ...rest } = data ?? {};
  return rest;
}

const APPROVE_STEP_ID = "tool-1468bf39b5e8f3f9df492ecfab9d0db77df63b2508203f41a259b4247232f969-1";
// Preserve the BASE key by hashing the same sorted JSON, independent of the runtime implementation.
const APPROVE_KEY_INPUT = JSON.stringify({
  epochId: "runtime", stepId: APPROVE_STEP_ID, taskId: "durable-decisions-run",
  tenancy: { agentId: null, orgId: null, ownerId: null, scope: null, sessionId: "durable-decisions", workspaceId: null }
});

// Fixtures captured on BASE 9cd25defa (durationMs is set to 0 before comparing).
const APPROVE_RESULT = {
  id: "deploy-call", name: "deploy", ok: true, content: { deployed: "prod" }, effect: "effect_started",
  metadata: {
    durationMs: 0, annotations: { approval: { mode: "always" } },
    idempotencyKey: `dtsk-${createHash("sha256").update(APPROVE_KEY_INPUT).digest("hex").slice(0, 24)}`,
    journalStepId: APPROVE_STEP_ID,
    toolFingerprint: "1468bf39b5e8f3f9df492ecfab9d0db77df63b2508203f41a259b4247232f969", journalOccurrence: 1
  }
};
const APPROVE_RESOLVED = { toolName: "deploy", callId: "deploy-call", approved: true, reviewerId: "ana" };
const DENY_RESULT = {
  id: "deploy-call", name: "deploy", ok: false, content: { approval: "rejected", reason: "no" }, error: "no",
  effect: "confirmed_no_effect", metadata: { approval: { required: true, approved: false } }
};
const DENY_RESOLVED = { toolName: "deploy", callId: "deploy-call", approved: false, reason: "no" };
