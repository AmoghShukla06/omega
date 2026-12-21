// Offline release regression: exercise the full harness; only the model and artifact check are fixtures.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineTool, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { expect, it } from "vitest";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile } from "./profiles.js";

const artifact = "42";
const proof = "artifact check passed";
const answer = "The verified result is 42.";
function thinking(stopReason: "end_turn" | "max_tokens"): ModelResponse {
  return { content: "", raw: { stopReason, content: [{ type: "thinking", thinking: "Checking the result." }] } };
}

async function releaseRun(keepCapping: boolean) {
  const parent = resolve(".omega/output-cap-recovery");
  mkdirSync(parent, { recursive: true });
  const workdir = mkdtempSync(join(parent, "release-"));
  const path = join(workdir, "result.txt");
  const main: ModelRequest[] = [];
  let verified = 0;
  const verify = defineTool({
    name: "verify_artifact", description: "Check the result written to result.txt.", inputSchema: { type: "object" },
    execute() {
      if (readFileSync(path, "utf8") !== artifact) throw new Error("Incorrect artifact");
      verified++;
      return proof;
    }
  });
  const provider: ModelProvider = {
    id: "release-fixture", supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      if (request.agent.id === "harness-skeptic") {
        return { content: verified === 1 && readFileSync(path, "utf8") === artifact ? "VERDICT: CORRECT" : "VERDICT: WRONG" };
      }
      if (request.agent.id !== "harness-full") return { content: "ok" }; // Full-profile organ side calls.
      main.push(request);
      if (main.length === 1) return { content: "", toolCalls: [{ id: "write", name: "file_write", arguments: { path: "result.txt", content: artifact } }] };
      if (main.length === 2) return { content: "", toolCalls: [{ id: "verify", name: verify.name, arguments: {} }] };
      if (!request.messages.some(m => m.role === "tool" && m.toolCallId === "verify" && JSON.stringify(m.content).includes(proof))) {
        throw new Error("No successful artifact verification in context");
      }
      if (main.length === 3) return thinking("end_turn"); // Silence, not truncation, starts early finalization.
      if (main.length === 4) return thinking("max_tokens"); // Provider still emitted reasoning, regardless of dispatch hint.
      if (main.length > (keepCapping ? 6 : 5)) throw new Error("Unexpected extra dispatch");
      const last = request.messages.filter(m => m.role !== "system" && m.role !== "developer").at(-1);
      const reasked = last?.role === "user" && last.metadata?.runtimeContinuation === "output_truncation";
      // A stale re-ask elicits the same silence, not an unconditional scripted success.
      if (keepCapping) return thinking("max_tokens");
      return reasked && request.toolChoice === "none" && request.reasoningEffort === "" ? { content: answer } : thinking("end_turn");
    }
  };
  try {
    const profile = fullProfile();
    expect(profile.maxTurns).toBe(10_000);
    const agent = createHarnessAgent({ profile, provider, extraTools: [verify], sandboxKind: "local" });
    const result = await agent.runTask({ taskId: "release", workdir, goal: "Write 42 to result.txt, verify it, then report the result.",
      ...(keepCapping ? { maxTurns: 6 } : {}) });
    expect(readFileSync(path, "utf8")).toBe(artifact);
    expect(verified).toBe(1);
    expect(main.slice(0, 3).every(r => r.toolChoice !== "none")).toBe(true);
    expect(main[3]?.toolChoice).toBe("none");
    return { result, main };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

function expectAnswerOnlyRetry(request: ModelRequest) {
  expect(request).toMatchObject({ toolChoice: "none", reasoningEffort: "" });
  expect(request.messages.filter(m => m.role !== "system" && m.role !== "developer").at(-1)).toMatchObject({
    role: "user", content: expect.stringMatching(/final answer/i), metadata: { runtimeContinuation: "output_truncation" }
  });
}

it("completes verified full-profile work on the answer-only retry after an uncapped empty reply and an early cap", async () => {
  const { main, result } = await releaseRun(false);
  expect(main).toHaveLength(5);
  expect(result).toMatchObject({ status: "completed", output: answer, turns: 5, toolCalls: 2, verification: { status: "verified" } });
  expectAnswerOnlyRetry(main[4]!);
});

it("exhausts the hard turn bound when answer-only retries keep capping after verified full-profile work", async () => {
  const { main, result } = await releaseRun(true);
  expect(main).toHaveLength(6);
  expect(result).toMatchObject({ status: "budget_exhausted", output: "", turns: 6 });
  for (const retry of main.slice(4)) expectAnswerOnlyRetry(retry);
});
