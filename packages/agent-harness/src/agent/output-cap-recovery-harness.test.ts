import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createSandbox, type ModelProvider, type ModelResponse } from "@omega/core";
import { expect, it } from "vitest";
import { createHarnessAgent } from "./create-harness-agent.js";
import { alphaParityProfile, leanProfile, type HarnessProfile } from "./profiles.js";

const thinkingOnly: ModelResponse = {
  content: "",
  raw: { stopReason: "max_tokens", content: [{ type: "thinking", thinking: "considering" }] }
};
const blocked: ModelResponse = { content: "", decline: { kind: "content_blocked", providerReason: "SAFETY" } };

async function run(profile: HarnessProfile, script: ModelResponse[], maxTurns?: number) {
  const requests: string[] = [];
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"],
    async generate(request) {
      const response = script[requests.length];
      requests.push(request.toolChoice === "none" ? "finalization" : "ordinary");
      if (!response) throw new Error("Finite response script exhausted");
      return response;
    }
  };
  const root = resolve(".omega/output-cap-recovery");
  mkdirSync(root, { recursive: true });
  const workdir = mkdtempSync(join(root, "harness-"));
  try {
    const agent = createHarnessAgent({
      profile, provider,
      // Satisfy alpha's isolated-verifier preflight. No reply in these scripts is an answer to verify.
      executedVerifierSandboxFor: () => Object.assign(createSandbox({ mode: "none" }), {
        async beginExecutedVerificationAttempt(): Promise<never> { throw new Error("Unexpected verification"); }
      }),
      sandboxKind: "local"
    });
    const result = await agent.runTask({ taskId: "cap", goal: "Finish the task.", workdir, ...(maxTurns !== undefined ? { maxTurns } : {}) });
    return { result, requests };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

it("recovers up to two thinking-only caps before finalization for unbounded alpha parity", async () => {
  const { result, requests } = await run(alphaParityProfile(), Array(4).fill(thinkingOnly));
  expect(requests).toEqual(["ordinary", "ordinary", "ordinary", "finalization"]);
  expect(result).toMatchObject({ status: "failed", turns: 4, output: "" });
});

it("fails a visible capped reply without retrying or publishing the draft under the no-cap sentinel", async () => {
  const { result, requests } = await run(leanProfile({ maxTurns: Number.MAX_SAFE_INTEGER }), [
    { content: "Partial task answer", raw: { finish_reason: "length" } }
  ]);
  expect(requests).toEqual(["ordinary"]);
  // Core fails the run before a RunOutput exists, so no transcript carries the draft as an answer.
  expect(JSON.stringify(result.transcriptRef ?? null)).not.toContain("Partial task answer");
  expect(result).toMatchObject({ status: "failed", turns: 1, toolCalls: 0, output: "", error: "output truncated before a terminal answer" });
});

it("recovers repeated thinking-only caps when the task bounds alpha parity", async () => {
  const { result, requests } = await run(alphaParityProfile(), Array(4).fill(thinkingOnly), 3);
  expect(requests).toEqual(["ordinary", "ordinary", "ordinary", "finalization"]);
  expect(result).toMatchObject({ status: "budget_exhausted", turns: 4, output: "" });
});

it("reports budget exhaustion when early finalization keeps hitting the output cap through the last ordinary turn", async () => {
  const { result, requests } = await run(leanProfile(), [{ content: "" }, thinkingOnly, thinkingOnly], 3);
  expect(requests).toEqual(["ordinary", "finalization", "finalization"]);
  expect(result).toMatchObject({ status: "budget_exhausted", turns: 3, output: "" });
});

it("counts both responses but fails a content-blocked early finalization at maxTurns", async () => {
  const { result, requests } = await run(leanProfile(), [{ content: "" }, blocked], 2);
  expect(requests).toEqual(["ordinary", "finalization"]);
  expect(result).toMatchObject({ status: "failed", turns: 2, output: "" });
});

it("does not report turn exhaustion when turn-limit finalization receives a provider block", async () => {
  const { result, requests } = await run(leanProfile(), [thinkingOnly, blocked], 1);
  expect(requests).toEqual(["ordinary", "finalization"]);
  expect(result).toMatchObject({ status: "failed", turns: 2, output: "" });
});
