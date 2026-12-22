import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider } from "../../../models.js";
import { ModelProviderHttpError, modelProviderHttpError } from "../../../model-provider-http-error.js";
import type { MemoryEvent, ModelProvider } from "../../../index.js";
import { createManagedAgentSpec } from "../spec.js";
import { ManagedAgentError } from "../errors.js";
import { OMEGA_AGENT_TASK_PROTOCOL, OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, type ManagedTaskExecutionContext, type ManagedTaskRecord } from "../types.js";
import { createAgentLoopExecutor } from "./executor.js";
import { MANAGED_OBSERVATION_DEFAULT_MAX_DATA_BYTES, type ManagedRuntimeObservation } from "./observations.js";
import { redactActivityPayload } from "./activity.js";

const scratch: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const identity = { cap_scope: "agent", cap_ref: "worker", cap_kind: "daily", policy_revision: 7 };
const refusal = { type: "rate_limit_error", code: "org_budget_exceeded", message: "Request not admitted", metadata: identity };
const expected = { httpStatus: 429, type: refusal.type, code: refusal.code, capScope: "agent", capRef: "worker", capKind: "daily", policyRevision: 7 };
const response = (error: unknown, status = 429) => new Response(JSON.stringify({ error }), { status });

async function drive(provider: ModelProvider) {
  const observations: ManagedRuntimeObservation[] = [];
  const outcome = await createAgentLoopExecutor({
    provider, buildTools: () => [], observations: { sink: { record: (event) => observations.push(event) } }
  }).executeTask(await context());
  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") throw new Error("Expected terminal failure");
  const terminal = observations.filter((event) => event.kind === "run.failed" && event.data.protocol === "omega-managed-terminal-failure/v1");
  expect(terminal).toHaveLength(1);
  return { result: outcome.result, terminal: terminal[0]!.data, terminalEvent: terminal[0]! };
}

function adapter(error: unknown, status = 429) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(error, status));
  const provider = new ChatCompletionsCompatibleProvider({
    id: "fixture-model", model: "fixture-model", baseUrl: "http://127.0.0.1:9/v1", apiKey: "synthetic-static-key", fetch
  });
  return { provider, fetch };
}

describe("managed gateway admission refusal", () => {
  it("preserves the typed identity in the synchronous result and the run.failed observation", async () => {
    const { provider, fetch } = adapter(refusal);
    const { result, terminal } = await drive(provider);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ failureCode: "executor_failed", admissionRefusal: expected });
    expect(terminal).toMatchObject({ failureKind: "executor_failed", admissionRefusal: expected });
    expect((result as unknown as Record<string, unknown>).admissionRefusal).toEqual(expected);
    expect(terminal.admissionRefusal).toEqual(expected);
    expect(redactActivityPayload({ code: "private source", nested: { code: "private source" } })).toEqual({ code: "[redacted]", nested: { code: "[redacted]" } });
  });

  it("preserves only the typed identity when a long Unicode refusal exceeds the default observation cap", async () => {
    const { provider, fetch } = adapter({
      ...refusal,
      message: `Request not admitted ${"あ".repeat(1_500)}`,
      metadata: { ...identity, cap_ref: "independent-worker" }
    });
    const { result, terminal, terminalEvent } = await drive(provider);
    const typed = { ...expected, capRef: "independent-worker" };
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.admissionRefusal).toEqual(typed);
    expect(terminalEvent.truncated).toBe(true);
    expect(terminal.omittedBytes).toBeGreaterThan(MANAGED_OBSERVATION_DEFAULT_MAX_DATA_BYTES);
    expect(terminal.admissionRefusal).toEqual(typed);
    expect(terminal.omittedKeys).toEqual(["failureReason", "chain"]);
    expect(Object.keys(terminal).sort()).toEqual([
      "admissionRefusal", "agentId", "committedSteps", "failureKind", "omittedBytes", "omittedKeys", "protocol"
    ]);
    expect(MANAGED_OBSERVATION_DEFAULT_MAX_DATA_BYTES).toBe(4_096);
    expect(Buffer.byteLength(JSON.stringify(terminal), "utf8")).toBeLessThanOrEqual(MANAGED_OBSERVATION_DEFAULT_MAX_DATA_BYTES);
  });

  it.each([
    [new Error("ordinary failure"), "executor_failed"],
    [new ManagedAgentError("budget_exceeded", "local limit"), "budget_exceeded"],
    [new Error(JSON.stringify({ error: refusal })), "executor_failed"]
  ])("keeps a non-typed error message-only", async (error, failureCode) => {
    const generate = vi.fn().mockRejectedValue(error);
    const { result, terminal } = await drive({ id: "fixture-model", supports: ["text"], generate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.failureCode).toBe(failureCode);
    expect(result.failureReason).toBe((error as Error).message);
    expect(result).not.toHaveProperty("admissionRefusal");
    expect(terminal).not.toHaveProperty("admissionRefusal");
  });

  it("leaves legacy money-bearing refusals message-only", async () => {
    const legacy = { type: "payment_required", code: "agent_budget_exhausted", message: "Run budget 1.00 exhausted at 1.25", metadata: { limit: 1, spent: 1.25 } };
    const { provider, fetch } = adapter(legacy, 402);
    const { result, terminal } = await drive(provider);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.failureCode).toBe("executor_failed");
    expect(result.failureReason).toBe(`Model provider fixture-model failed: 402 ${JSON.stringify({ error: legacy })}`);
    expect(result).not.toHaveProperty("admissionRefusal");
    expect(terminal).not.toHaveProperty("admissionRefusal");
  });

  it.each([
    { ...refusal, metadata: undefined },
    { ...refusal, metadata: { ...identity, cap_ref: "" } },
    { ...refusal, metadata: { ...identity, cap_ref: "a".repeat(129) } },
    { ...refusal, metadata: { ...identity, cap_scope: "org" } },
    { ...refusal, metadata: { ...identity, cap_kind: "monthly" } },
    { ...refusal, metadata: { ...identity, policy_revision: "7" } },
    { ...refusal, metadata: { ...identity, policy_revision: -1 } },
    { ...refusal, metadata: { ...identity, policy_revision: 1.5 } },
    { ...refusal, metadata: { ...identity, policy_revision: Number.MAX_SAFE_INTEGER + 1 } },
    { ...refusal, type: "unknown_type" },
    { ...refusal, code: "rate_limit_exceeded" }
  ])("falls back unchanged for malformed or unrelated typed data %#", async (error) => {
    const { provider, fetch } = adapter(error);
    const { result, terminal } = await drive(provider);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.failureCode).toBe("executor_failed");
    expect(result.failureReason).toBe(`Model provider fixture-model failed: 429 ${JSON.stringify({ error })}`);
    expect(result).not.toHaveProperty("admissionRefusal");
    expect(terminal).not.toHaveProperty("admissionRefusal");
  });
});

describe("provider refusal transport", () => {
  it.each(["generate", "stream"] as const)("carries the body through %s without looking up environment credentials", async (method) => {
    const { provider, fetch } = adapter(refusal);
    vi.stubEnv("OPENAI_API_KEY", "synthetic-environment-key");
    vi.stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:8/unused");
    const request = { messages: [{ role: "user", content: "hello" }] } as const;
    const operation = method === "generate" ? provider.generate(request) : (async () => {
      for await (const _event of provider.stream(request)) { /* consume until refusal */ }
    })();
    const error = await operation.catch((caught: unknown) => caught);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe("http://127.0.0.1:9/v1/chat/completions");
    expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ authorization: "Bearer synthetic-static-key" });
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect(error).toMatchObject({ status: 429, admissionRefusal: expected });
  });

  it.each([
    [503, "invalid_request_error", "budget_state_unavailable"],
    [503, "server_error", "budget_state_unavailable"],
    [402, "invalid_request_error", "call_cap_unenforceable"],
    [402, "payment_required", "call_cap_unenforceable"],
    [402, "payment_required", "agent_budget_exhausted"]
  ] as const)("preserves the %s %s %s family and revision zero", async (status, type, code) => {
    const error = await modelProviderHttpError("fixture-model", response({ type, code, metadata: { ...identity, cap_scope: "key", cap_kind: "run", policy_revision: 0 } }, status));
    expect(error).toMatchObject({ admissionRefusal: { ...expected, httpStatus: status, type, code, capScope: "key", capKind: "run", policyRevision: 0 } });
  });

  it("copies only identity, never monetary metadata or message fields", async () => {
    const { provider, fetch } = adapter({ ...refusal, metadata: { ...identity, limit: 12.34, spent: 56.78 }, balance: 90.12 });
    const { result, terminal } = await drive(provider);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((result as unknown as Record<string, unknown>).admissionRefusal).toEqual(expected);
    expect(terminal.admissionRefusal).toEqual(expected);
  });

  it("does not infer identity from a directly constructed error message", () => {
    expect(new ModelProviderHttpError(JSON.stringify({ error: refusal }), 429)).not.toHaveProperty("admissionRefusal");
  });
});

const messagesFamilies = [
  [503, "overloaded_error", "budget_state_unavailable"],
  [402, "api_error", "call_cap_unenforceable"],
  [402, "api_error", "agent_budget_exhausted"]
] as const;

function messagesAdapter(error: unknown, status: number) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    new Response(JSON.stringify({ type: "error", error }), { status }));
  const token = vi.fn(() => "synthetic-static-key");
  const provider = new AnthropicMessagesProvider({
    id: "fixture-messages", model: "fixture-model", baseUrl: "http://127.0.0.1:9",
    authMode: "apiKey", token, fetch
  });
  return { provider, fetch, token };
}

describe("Messages admission refusal", () => {
  it.each(messagesFamilies)("preserves %s %s %s in the managed result and observation", async (status, type, code) => {
    const { provider, fetch, token } = messagesAdapter({ type, code, message: "Request not admitted", metadata: identity }, status);
    const { result, terminal } = await drive(provider);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(token).toHaveBeenCalledTimes(1);
    const typed = { ...expected, httpStatus: status, type, code };
    expect(result.failureCode).toBe("executor_failed");
    expect(result.admissionRefusal).toEqual(typed);
    expect(terminal.admissionRefusal).toEqual(typed);
  });

  for (const method of ["generate", "stream"] as const) {
    it.each(messagesFamilies)(`${method} preserves %s %s %s without copying monetary data`, async (status, type, code) => {
      const { provider, fetch, token } = messagesAdapter({ type, code, message: "Request not admitted", metadata: {
        ...identity, cap_scope: "key", cap_kind: "run", policy_revision: 0, limit: 12.34, spent: 56.78
      } }, status);
      vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-environment-key");
      const request = { messages: [{ role: "user", content: "hello" }] } as const;
      const operation = method === "generate" ? provider.generate(request) : (async () => {
        for await (const _event of provider.stream(request)) { /* consume until refusal */ }
      })();
      const error = await operation.catch((caught: unknown) => caught);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(token).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]![0]).toBe("http://127.0.0.1:9/v1/messages");
      expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ "x-api-key": "synthetic-static-key" });
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      expect((error as ModelProviderHttpError).admissionRefusal).toEqual({
        ...expected, httpStatus: status, type, code, capScope: "key", capKind: "run", policyRevision: 0
      });
    });
  }

  it.each([
    [402, { type: "api_error", message: "Run budget 1.00 exhausted at 1.25" }],
    [402, { type: "api_error", code: "agent_budget_exhausted", metadata: { limit: 1, spent: 1.25 } }],
    [503, { type: "overloaded_error", message: "Unavailable" }],
    [503, { type: "api_error", code: "budget_state_unavailable", metadata: identity }],
    [402, { type: "overloaded_error", code: "call_cap_unenforceable", metadata: identity }],
    [429, { type: "api_error", code: "org_budget_exceeded", metadata: identity }],
    [529, { type: "overloaded_error", code: "budget_state_unavailable", metadata: identity }],
    [402, { type: "api_error", code: "unrelated", metadata: identity }],
    [402, { type: "api_error", code: "call_cap_unenforceable", metadata: { ...identity, policy_revision: "7" } }]
  ] as const)("keeps legacy, non-typed and mismatched Messages errors unchanged %#", async (status, error) => {
    vi.stubEnv("OMEGA_MODEL_RETRY", "off");
    const { provider, fetch } = messagesAdapter(error, status);
    const { result, terminal } = await drive(provider);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.failureCode).toBe("executor_failed");
    expect(result.failureReason).toBe(`Model provider fixture-messages failed: ${status} ${JSON.stringify({ type: "error", error })}`);
    expect(result).not.toHaveProperty("admissionRefusal");
    expect(terminal).not.toHaveProperty("admissionRefusal");
  });
});

async function context(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-refusal-"));
  scratch.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-fixture", agentId: "worker", ownerAccountId: "account-fixture", title: "Fixture", status: "running",
    input: { kind: "agent-goal", goal: "Do the thing." },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree-fixture", rootTaskId: "task-fixture", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: "2026-07-23T00:00:00.000Z", updatedAt: "2026-07-23T00:00:00.000Z", stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Fixture", purpose: "Hermetic fixture.", accountId: "account-fixture",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-fixture", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" }
  });
  let sequence = 0;
  return {
    task, spec, deployment: { processId: "process-fixture", version: 1 },
    workspace: { id: "workspace-fixture", rootDir, providerId: "local-fixture", createdAt: "2026-07-23T00:00:00.000Z" },
    sandbox: { kind: "local", supportsHostWorkspaceFilesystem: true, collectArtifacts: async () => [] },
    appendMemory: () => ({ id: `memory-${++sequence}` }) as MemoryEvent,
    recallMemory: async () => ({ protocol: "omega-memory-pack/v0", packedAt: "2026-07-23T00:00:00.000Z", tokenBudget: 1024, tokensUsed: 0, items: [], dropped: [] }),
    recordModelAttempt: async () => "created", recordModelUsage: async () => "created", commitStep: async () => {}
  } as unknown as ManagedTaskExecutionContext;
}
