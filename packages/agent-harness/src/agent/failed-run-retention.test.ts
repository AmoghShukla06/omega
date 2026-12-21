// Real composed runtime and tools; only the model is scripted. A dispatched failure must not
// replay the request or erase completed work, and a partial transcript is never a final answer.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ModelProviderHttpError,
  type ModelProvider, type ModelRequest, type ModelResponse, type RunOutput, type ToolDefinition
} from "@omega/core";
import type { AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function task() {
  const workdir = mkdtempSync(join(tmpdir(), "harness-failed-retention-"));
  dirs.push(workdir, `${workdir}.audit`);
  return { taskId: "failed-retention", goal: "Record the steps and answer.", workdir };
}
const CALL_USAGE = { inputTokens: 7, outputTokens: 3, totalTokens: 10 };
function usage(turns: number) {
  return { inputTokens: 7 * turns, outputTokens: 3 * turns, totalTokens: 10 * turns };
}
function toolCall(step: number) {
  return { id: `step-${step}`, name: "record_step", arguments: { step } };
}
function recordTool(count: { value: number }): ToolDefinition {
  return {
    name: "record_step", description: "Record one step.",
    inputSchema: { type: "object", properties: { step: { type: "number" } }, required: ["step"] },
    execute: () => { count.value += 1; return "recorded"; }
  };
}
function failingProvider(responses: readonly ModelResponse[]) {
  const requests: ModelRequest[] = [];
  const skepticRequests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "failed-retention", supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      const snapshot = { ...request, messages: [...request.messages] };
      if (request.agent.id === "harness-skeptic") {
        skepticRequests.push(snapshot);
        return { content: `VERDICT: WRONG\nFLAW: missing check ${skepticRequests.length}.` };
      }
      requests.push(snapshot);
      const response = responses[requests.length - 1];
      if (response !== undefined) return response;
      throw new ModelProviderHttpError(
        "502 upstream-error ETIMEDOUT", 502, undefined, undefined, undefined, undefined,
        { dispatched: true }
      );
    }
  };
  return { provider, requests, skepticRequests };
}
function partialTranscript(result: AgentTaskResult, turns: number): RunOutput {
  expect(result.status).toBe("failed");
  expect(result.error).toContain("502 upstream-error ETIMEDOUT");
  expect(result.turns).toBe(turns);
  expect(result.output).toBe("");
  expect(result.verification).toBeUndefined();
  expect(result.alphaParityReceipt).toBeUndefined();
  expect(result.usage).toEqual(usage(turns));
  const transcript = result.transcriptRef as RunOutput;
  expect(transcript).toBeDefined();
  expect(transcript.metadata).toEqual({ partial: true });
  expect(transcript.content).toBe("");
  expect(transcript.usage).toEqual(usage(turns));
  expect(transcript.sessionId).toBe("failed-retention");
  expect(transcript.id).toEqual(expect.any(String));
  expect(transcript.traceId).toEqual(expect.any(String));
  return transcript;
}

describe("failed run retention without replay", () => {
  it.each([1, 13])("retains %i completed turns and tool results after a dispatched failure without retry", async (turns) => {
    const responses = Array.from({ length: turns }, (_, index) => ({
      content: `Work ${index + 1}.`, toolCalls: [toolCall(index + 1)], usage: CALL_USAGE
    }));
    const { provider, requests } = failingProvider(responses);
    const executions = { value: 0 };
    const result = await createHarnessAgent({
      provider, profile: leanProfile({ webSearch: false }), extraTools: [recordTool(executions)],
      sandboxKind: "local"
    }).runTask(task());

    expect(requests).toHaveLength(turns + 1); // N completed requests and one failed dispatch, no replay.
    expect(executions.value).toBe(turns);
    const transcript = partialTranscript(result, turns);
    expect(result.toolCalls).toBe(turns);
    expect(result.toolsUsed).toEqual(["record_step"]);
    expect(result.toolFailures).toBe(0);
    expect(transcript.toolResults).toHaveLength(turns);
    expect(transcript.messages).toEqual(requests.at(-1)!.messages);
    expect(transcript.messages.filter((message) => message.role === "assistant")).toHaveLength(turns);
    expect(transcript.messages.filter((message) => message.role === "tool")).toHaveLength(turns);
    for (let step = 1; step <= turns; step += 1) {
      expect(transcript.toolResults[step - 1]).toMatchObject({
        id: `step-${step}`, name: "record_step", ok: true, content: "recorded"
      });
    }
  });

  it.each(["completion_contract", "adversarial_verify"] as const)("retains a first tool-free %s continuation without retry", async (continuation) => {
    const base = leanProfile({ webSearch: false });
    const profile = continuation === "adversarial_verify"
      ? { ...base, organs: { ...base.organs, adversarialVerify: { maxRetries: 1 } } }
      : base;
    const { provider, requests, skepticRequests } = failingProvider([
      { content: "Unfinished answer.", usage: CALL_USAGE }
    ]);
    const result = await createHarnessAgent({ provider, profile, sandboxKind: "local" }).runTask({
      ...task(),
      ...(continuation === "completion_contract" ? { requiredOutputs: ["answer.txt"] } : {})
    });

    expect(requests).toHaveLength(2);
    expect(skepticRequests).toHaveLength(continuation === "adversarial_verify" ? 1 : 0);
    const transcript = partialTranscript(result, 1);
    expect(result.toolCalls).toBe(0);
    expect(result.toolsUsed).toEqual([]);
    expect(result.completionContract).toBeUndefined();
    expect(transcript.toolResults).toEqual([]);
    expect(transcript.messages).toEqual(requests[1]!.messages);
    expect(transcript.messages.slice(-2)).toEqual([
      { role: "assistant", content: "Unfinished answer." },
      { role: "user", metadata: { runtimeContinuation: continuation }, content: expect.stringContaining(continuation === "completion_contract" ? "answer.txt" : "missing check 1") }
    ]);
  });

  it("retains tool work and every subsequent verifier repair continuation without retry", async () => {
    const base = leanProfile({ webSearch: false });
    const profile = { ...base, organs: { ...base.organs, adversarialVerify: { maxRetries: 2 } } };
    const { provider, requests, skepticRequests } = failingProvider([
      { content: "Prior work.", toolCalls: [toolCall(1)], usage: CALL_USAGE },
      { content: "Draft 1.", usage: CALL_USAGE },
      { content: "Draft 2.", usage: CALL_USAGE }
    ]);
    const executions = { value: 0 };
    const result = await createHarnessAgent({ provider, profile, extraTools: [recordTool(executions)], sandboxKind: "local" }).runTask(task());

    expect(requests).toHaveLength(4);
    expect(skepticRequests).toHaveLength(2);
    expect(executions.value).toBe(1);
    const transcript = partialTranscript(result, 3);
    expect(result.toolCalls).toBe(1);
    expect(result.toolsUsed).toEqual(["record_step"]);
    expect(result.toolFailures).toBe(0);
    expect(transcript.toolResults).toMatchObject([{ id: "step-1", name: "record_step", ok: true, content: "recorded" }]);
    expect(transcript.messages).toEqual(requests[3]!.messages);
    expect(transcript.messages.filter((message) => message.role === "assistant" || message.role === "tool" || message.metadata?.runtimeContinuation !== undefined)).toEqual([
      {
        role: "assistant", content: "Prior work.", toolCalls: [toolCall(1)],
        metadata: { omegaMemoryInputAcceptedAtMs: expect.any(Number), omegaMemoryResponseProducedAtMs: expect.any(Number) }
      },
      expect.objectContaining({ role: "tool", toolCallId: "step-1" }),
      { role: "assistant", content: "Draft 1." },
      { role: "user", metadata: { runtimeContinuation: "adversarial_verify" }, content: expect.stringContaining("missing check 1") },
      { role: "assistant", content: "Draft 2." },
      { role: "user", metadata: { runtimeContinuation: "adversarial_verify" }, content: expect.stringContaining("missing check 2") }
    ]);
  });

  it("reports zero turns and no transcript when the first dispatched request fails without retry", async () => {
    const { provider, requests } = failingProvider([]);
    const result = await createHarnessAgent({ provider, profile: leanProfile({ webSearch: false }), sandboxKind: "local" }).runTask(task());

    expect(requests).toHaveLength(1);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("502 upstream-error ETIMEDOUT");
    expect(result.turns).toBe(0);
    expect(result.toolCalls).toBe(0);
    expect(result.toolsUsed).toEqual([]);
    expect(result.toolFailures).toBe(0);
    expect(result.output).toBe("");
    expect(result.usage).toBeUndefined();
    expect(result.transcriptRef).toBeUndefined();
    expect(result.verification).toBeUndefined();
  });
});
