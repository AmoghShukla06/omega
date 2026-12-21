// A task's `requiredOutputs` reach core's completion contract (C8, phase-0 CHALLENGE §3 "C8."): a lean
// LAB audit phase ended `completed` on a leaked reasoning turn ("thought\nWait! ...") without the
// `coverage-review.md` it was asked for. REAL OmegaRuntime loop, real file tools, real sandbox; only the
// model is scripted.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullAccessAgentToolkit, createSandbox, type ModelProvider, type ModelRequest, type ModelResponse, type ToolDefinition } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

/** Plays a fixed sequence of responses (loops on the last one) and keeps each request's transcript. */
function scriptedProvider(responses: readonly ModelResponse[]): ModelProvider & { readonly requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    requests,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push({ ...request, messages: [...request.messages] });
      return responses[Math.min(requests.length - 1, responses.length - 1)]!;
    }
  };
}

const LEAKED_THOUGHT = "thought\nWait! I see that the spreadsheet mentioned in Item 3.3 is NOT a separate file in the workspace.";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-required-outputs-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function auditTask(taskId: string, extra: Partial<AgentTaskInput> = {}): AgentTaskInput {
  return {
    taskId,
    goal: "Audit the memo against the request list and write coverage-review.md.",
    workdir: join(root, taskId),
    allowedTools: ["file_read", "file_write"],
    maxTurns: 6,
    ...extra
  };
}

describe("AgentTaskInput.requiredOutputs", () => {
  it("keeps a lean run from ending on a text-only turn before the declared file exists", async () => {
    const provider = scriptedProvider([
      { content: LEAKED_THOUGHT },
      {
        content: "",
        toolCalls: [{ id: "w1", name: "file_write", arguments: { path: "coverage-review.md", content: "| 3.3 | Yes |\n" } }]
      },
      { content: "Coverage review written." }
    ]);
    const agent = createHarnessAgent({ provider, profile: leanProfile({ webSearch: false }), sandboxKind: "local" });
    const result = await agent.runTask(auditTask("audit", { requiredOutputs: ["coverage-review.md"] }));

    expect(result.status).toBe("completed");
    expect(result.output).toBe("Coverage review written.");
    expect(readFileSync(join(root, "audit", "coverage-review.md"), "utf8")).toContain("3.3");
    expect(result.completionContract).toMatchObject({ status: "met", continuations: 1, missingOutputs: [] });
    const continuation = provider.requests[1]!.messages.at(-1);
    expect(continuation).toMatchObject({ role: "user", metadata: { runtimeContinuation: "completion_contract" } });
    expect(String(continuation?.content)).toContain("coverage-review.md");

    // The same script without `requiredOutputs` still ends on the leaked turn, as before.
    const unchanged = await createHarnessAgent({
      provider: scriptedProvider([{ content: LEAKED_THOUGHT }]),
      profile: leanProfile({ webSearch: false }),
      sandboxKind: "local"
    }).runTask(auditTask("audit-unchanged"));
    expect(unchanged.status).toBe("completed");
    expect(unchanged.output).toBe(LEAKED_THOUGHT);
    expect(unchanged.turns).toBe(1);
    expect(unchanged.completionContract).toBeUndefined();
    expect(existsSync(join(root, "audit-unchanged", "coverage-review.md"))).toBe(false);
  });

  it("reports an unmet contract on a completed run when the model never writes the file", async () => {
    const result = await createHarnessAgent({
      provider: scriptedProvider([{ content: LEAKED_THOUGHT }]),
      profile: leanProfile({ webSearch: false }),
      sandboxKind: "local"
    }).runTask(auditTask("audit-unmet", { requiredOutputs: ["coverage-review.md"] }));

    expect(result.status).toBe("completed");
    expect(result.turns).toBe(2);
    expect(result.completionContract).toMatchObject({
      status: "unmet",
      continuations: 1,
      missingOutputs: ["coverage-review.md"]
    });
  });

  it("fails the task, without a model call, when a declared output is outside the workspace", async () => {
    const provider = scriptedProvider([{ content: "Done." }]);
    const result = await createHarnessAgent({ provider, profile: leanProfile({ webSearch: false }), sandboxKind: "local" })
      .runTask(auditTask("audit-outside", { requiredOutputs: ["../escape.md"] }));

    expect(result.status).toBe("failed");
    expect(result.error).toContain("completionContract.requiredOutputs[0]");
    expect(provider.requests).toHaveLength(0);
  });
});

/**
 * The LAB runner's `runPhase` (omega-lab-runner/omega_lab_agent_orch3.mts:270-292) with the opt-in from
 * phase1/C8-runner.patch: the same agent construction (lean profile with the runner's overrides, Omega's
 * own file tool behind LAB's native `write` name, a local sandbox per workdir from `sandboxFor`) and the
 * same `runTask` call, plus `requiredOutputs` by phase. Both C8 failures, replayed with a scripted model.
 */
describe("the LAB runner's runPhase with requiredOutputs by phase", () => {
  const omegaWrite = createFullAccessAgentToolkit({ fullAccess: true, enableForge: false, enableCompose: false, enableToolSearch: false })
    .tools.find((tool) => tool.name === "file_write") as ToolDefinition;
  const nativeWrite: ToolDefinition = { ...omegaWrite, name: "write" };

  async function runPhase(phase: string, goal: string, workdir: string, provider: ModelProvider): Promise<{ phase: string; result: AgentTaskResult }> {
    const base = leanProfile();
    const profile = { ...base, webSearch: false, maxTurns: 200, organs: { ...base.organs, foraging: false, toolForgeEngine: false } };
    const agent = createHarnessAgent({
      profile,
      provider,
      extraTools: [nativeWrite],
      sandboxFor: (_task, dir) => createSandbox({ mode: "local", root: dir, inheritEnv: true, timeoutMs: 120_000 })
    });
    const result = await agent.runTask({
      taskId: `lab-${phase}`,
      sessionId: `lab-${phase}`,
      goal,
      workdir,
      allowedTools: ["write"],
      maxTurns: profile.maxTurns,
      signal: new AbortController().signal,
      requiredOutputs: phase === "audit" ? ["coverage-review.md", "output/"] : ["output/"]
    });
    return { phase, result };
  }

  function writeCall(id: string, path: string, content: string): ModelResponse {
    return { content: "", toolCalls: [{ id, name: "write", arguments: { path, content } }] };
  }

  it("audit (employment dev3-audit/lean-audit): the leaked turn is sent back and coverage-review.md gets written", async () => {
    const workdir = join(root, "employment");
    mkdirSync(join(workdir, "output"), { recursive: true });
    writeFileSync(join(workdir, "output", "memo.docx"), "draft memo");
    const provider = scriptedProvider([
      { content: LEAKED_THOUGHT },
      writeCall("w1", "coverage-review.md", "| 3.3 | spreadsheet | covered: yes |\n"),
      { content: "Coverage review done; the memo already covers every item." }
    ]);
    const record = await runPhase("audit", "Review and complete the draft in output/.", workdir, provider);

    expect(record.result.status).toBe("completed");
    expect(String(provider.requests[1]!.messages.at(-1)?.content)).toContain(
      "[COMPLETION-CONTRACT] Do not finish yet. This run must leave these files, and they are missing or empty: coverage-review.md."
    );
    expect(readFileSync(join(workdir, "coverage-review.md"), "utf8")).toContain("3.3");
    // What the patched runner would record in the phase record and summary.
    expect(record.result.completionContract).toEqual({
      protocol: "omega-completion-contract/v1",
      status: "met",
      continuations: 1,
      missingOutputs: [],
      missingClaimedFiles: [],
      uncheckedPaths: []
    });
  });

  it("main (privacy dev1/omega-full): a claimed docx with output/ empty ends unmet, after one continuation", async () => {
    const workdir = join(root, "privacy");
    mkdirSync(join(workdir, "output"), { recursive: true });
    const claim = "**DELIVERABLE FILENAME:** `dpia-gap-analysis-memo.docx` (Successfully Generated and Formatted in Output Directory)";
    const provider = scriptedProvider([{ content: claim }]);
    const record = await runPhase("main", "Write the gap analysis memo into output/.", workdir, provider);

    expect(record.result.status).toBe("completed");
    expect(record.result.output).toBe(claim);
    expect(provider.requests).toHaveLength(2);
    const continuation = String(provider.requests[1]!.messages.at(-1)?.content);
    expect(continuation).toContain("missing or empty: output/*.");
    expect(continuation).toContain("names files that do not exist: dpia-gap-analysis-memo.docx.");
    expect(record.result.completionContract).toEqual({
      protocol: "omega-completion-contract/v1",
      status: "unmet",
      continuations: 1,
      missingOutputs: ["output/*"],
      missingClaimedFiles: ["dpia-gap-analysis-memo.docx"],
      uncheckedPaths: []
    });
  });
});
