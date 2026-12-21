// E2E proof of the composed agent — REAL OmegaRuntime loop, real tools, real sandbox; only the model
// is scripted (a deterministic ModelProvider). No mocks of anything the harness itself builds.

import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID,
  createSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type Sandbox,
  type SandboxRunCommand
} from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import {
  ALPHA_PARITY_COMPLETION_INSTRUCTIONS,
  alphaParityProfile,
  fullProfile,
  leanProfile,
  resolveProfile
} from "./profiles.js";
import { ProviderResolutionError, resolveModelProvider } from "./provider.js";

/** A provider that plays a fixed sequence of responses (loops on the last one). */
function scriptedProvider(responses: readonly ModelResponse[]): ModelProvider {
  let call = 0;
  return {
    id: "scripted",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      const response = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return response;
    }
  };
}

describe("profiles", () => {
  it("resolves ablation ids and rejects unknown organs", () => {
    const ablated = resolveProfile("full~no-contextManager~no-foraging");
    expect(ablated.id).toBe("full~no-contextManager~no-foraging");
    expect(ablated.organs.contextManager).toBe(false);
    expect(ablated.organs.foraging).toBe(false);
    expect(ablated.organs.curiosity).not.toBe(false);
    expect(() => resolveProfile("full~no-nonsense")).toThrow(/Unknown ablatable organ/);
    expect(() => resolveProfile("mega")).toThrow(/Unknown profile/);
  });

  it("full profile has embodiedCuriosity on; lean and the ablation arm turn it off", () => {
    expect(fullProfile().organs.embodiedCuriosity).toBe(true);
    expect(leanProfile().organs.embodiedCuriosity).toBe(false);
    expect(resolveProfile("full~no-embodiedCuriosity").organs.embodiedCuriosity).toBe(false);
  });
});

describe("profile completion instructions", () => {
  it("feeds a completion contract into runtime prompts exactly once", async () => {
    const baseInstructions = "Complete the requested change.";
    const precomposedInstructions = `${baseInstructions}\n\n${ALPHA_PARITY_COMPLETION_INSTRUCTIONS}`;
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "completion-contract-capture",
      supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        requests.push(request);
        return { content: "Completed." };
      }
    };
    const profile = leanProfile({ completionInstructions: ALPHA_PARITY_COMPLETION_INSTRUCTIONS });

    const first = await createHarnessAgent({ profile, provider, instructions: baseInstructions, sandboxKind: "local" }).runTask({
      taskId: "completion-contract-added",
      goal: "Complete the task."
    });
    const second = await createHarnessAgent({ profile, provider, instructions: precomposedInstructions, sandboxKind: "local" }).runTask({
      taskId: "completion-contract-present",
      goal: "Complete the task."
    });

    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(requests.map((request) => request.agent.instructions)).toEqual([
      precomposedInstructions,
      precomposedInstructions
    ]);
    expect(requests.every(
      (request) => request.agent.instructions.split(ALPHA_PARITY_COMPLETION_INSTRUCTIONS).length === 2
    )).toBe(true);
  });
});

describe("pre-run sandbox ownership", () => {
  it("disposes both unclaimed sandboxes when verifier preflight fails", async () => {
    let primaryDisposals = 0;
    let verifierDisposals = 0;
    let modelCalls = 0;
    const primary: Sandbox = {
      mode: "docker",
      async run() { throw new Error("must not run"); },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() { primaryDisposals += 1; }
    };
    const malformedVerifier: Sandbox = {
      mode: "docker",
      async run() { throw new Error("must not run"); },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() { verifierDisposals += 1; }
    };

    const result = await createHarnessAgent({
      profile: alphaParityProfile(),
      provider: {
        id: "preflight-cleanup-provider",
        supports: ["text"],
        async generate() {
          modelCalls += 1;
          return { content: "must not run" };
        }
      },
      sandboxFor: () => primary,
      executedVerifierSandboxFor: () => malformedVerifier as never
    }).runTask({
      taskId: "preflight-cleanup",
      goal: "Run `cat` with input `unchanged`; it must output `unchanged`."
    });

    expect(result.preflight?.reason).toBe("isolated-verifier-capability-missing");
    expect(primaryDisposals).toBe(1);
    expect(verifierDisposals).toBe(1);
    expect(modelCalls).toBe(0);
  });
});

describe("provider resolution", () => {
  it("resolves echo offline and fails closed on vertex without creds", () => {
    expect(resolveModelProvider("echo").id).toBe("echo");
    expect(() => resolveModelProvider("vertex:gemini-3.5-flash", { env: {} })).toThrow(ProviderResolutionError);
    expect(() => resolveModelProvider("not-a-spec", { env: {} })).toThrow(ProviderResolutionError);
  });
});

describe("createHarnessAgent (echo, lean)", () => {
  it("runs a task end-to-end and reports a completed terminal answer", async () => {
    const handle = createHarnessAgent({ profile: leanProfile(), model: "echo", sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "smoke-echo", goal: "Say hello." });
    expect(result.status).toBe("completed");
    expect(result.output).toContain("Echo:");
    expect(result.turns).toBe(1);
    expect(result.toolCalls).toBe(0);
    expect(result.endedAtMs).toBeGreaterThanOrEqual(result.startedAtMs);
  });

  it("routes society mode:'verified' through the fail-closed tree (not the flat engine)", async () => {
    // No verifyCommand + the echo model produces no '- ' decomposition lines ⇒ the verified tree
    // MUST abandon (fail-closed). The flat engine would instead merge member outputs and report
    // completed — so a failed status here proves the mode routing reached the verified engine.
    const handle = createHarnessAgent({
      profile: { ...leanProfile(), society: { mode: "verified", verifiedMaxDepth: 1 } },
      model: "echo",
      sandboxKind: "local"
    });
    const result = await handle.runTask({ taskId: "verified-routing", goal: "An open-ended goal." });
    expect(result.status).toBe("failed");
    expect(result.output).toBe("");
    expect(result.error).toMatch(/root unverified/);
  });
});

describe("createHarnessAgent (scripted, full loop with a real tool)", () => {
  it("13 injects a remote A2A tool and returns its text to the scripted model", async () => {
    const remoteModulePath = "./remote-a2a-tool.js";
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const requests: ModelRequest[] = [];
    const scripted = scriptedProvider([
      { content: "Delegating.", toolCalls: [{ id: "remote-call", name: "remote_researcher", arguments: { operation: "send", text: "Find evidence." } }] },
      { content: "Finished with remote evidence." }
    ]);
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const result = init?.method === "GET"
        ? { name: "Remote", supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" }] }
        : { jsonrpc: "2.0", id: body.id, result: { message: { messageId: "reply", role: "ROLE_AGENT", contextId: "remote-context", parts: [{ text: "remote evidence" }] } } };
      return new Response(JSON.stringify(result));
    };
    const result = await createHarnessAgent({
      profile: leanProfile(),
      provider: { ...scripted, generate(request) { requests.push(request); return scripted.generate(request); } },
      extraTools: [createRemoteA2aTool({ name: "remote_researcher", origin: "https://remote.example" }, { fetch: fetchImpl })],
      sandboxKind: "local"
    }).runTask({ taskId: "remote-tool-injection", goal: "Use the remote researcher." });
    expect(result.status).toBe("completed");
    expect(result.toolCalls).toBe(1);
    expect(result.toolsUsed).toContain("remote_researcher");
    expect(result.toolFailures).toBe(0);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]?.messages)).toContain("remote evidence");
    expect(result.output).toBe("Finished with remote evidence.");
  });

  it("executes a real file_write through the sandbox, auto-approves it, and lists the artifact", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "harness-test-"));
    const provider = scriptedProvider([
      {
        content: "Writing the file.",
        toolCalls: [{ id: "c1", name: "file_write", arguments: { path: "answer.txt", content: "42" } }]
      },
      { content: "Done: wrote answer.txt containing 42." }
    ]);
    // lean profile isolates the loop; file_write is risk-gated, so this ALSO proves the
    // auto-approve governance posture (without it the write would be denied silently).
    // The verify gate is on by default and would send this write back once; this test is about the write, so it is off.
    const handle = createHarnessAgent({ profile: { ...leanProfile(), verifyGate: "off" }, provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "write-file", goal: "Write 42 to answer.txt", workdir });
    expect(result.status).toBe("completed");
    expect(result.toolCalls).toBe(1);
    expect(result.toolsUsed).toContain("file_write");
    expect(readFileSync(join(workdir, "answer.txt"), "utf8")).toBe("42");
    expect(result.artifacts.map((a) => a.path)).toContain("answer.txt");
    expect(result.turns).toBe(2);
  });

  it("denies risky tools under the deny-high governance arm", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "harness-test-"));
    const provider = scriptedProvider([
      {
        content: "Writing.",
        toolCalls: [{ id: "c1", name: "file_write", arguments: { path: "answer.txt", content: "42" } }]
      },
      { content: "I could not write the file." }
    ]);
    const profile = leanProfile({
      id: "lean-deny",
      governance: { approval: "deny-high", preActionDeny: false, syscallAudit: false }
    });
    const handle = createHarnessAgent({ profile, provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "write-denied", goal: "Write 42 to answer.txt", workdir });
    // The loop completes (the model answered), but the write never happened.
    expect(result.status).toBe("completed");
    expect(() => readFileSync(join(workdir, "answer.txt"), "utf8")).toThrow();
  });

  it("maps turn-budget exhaustion to budget_exhausted", async () => {
    const provider = scriptedProvider([
      {
        content: "",
        toolCalls: [{ id: "c1", name: "file_list", arguments: { dir: "." } }]
      }
    ]);
    const profile = leanProfile({ id: "lean-tiny", maxTurns: 2 });
    const handle = createHarnessAgent({ profile, provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "spin", goal: "Loop forever." });
    expect(result.status).toBe("budget_exhausted");
  });

  it("maps an external abort to canceled", async () => {
    const controller = new AbortController();
    const provider: ModelProvider = {
      id: "aborting",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        controller.abort(new Error("bench timeout"));
        return { content: "", toolCalls: [{ id: "c1", name: "file_list", arguments: { dir: "." } }] };
      }
    };
    const handle = createHarnessAgent({ profile: leanProfile(), provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "abort", goal: "Run.", signal: controller.signal });
    expect(result.status).toBe("canceled");
  });

  it("narrows the toolkit via allowedTools and rejects unknown names", async () => {
    const provider = scriptedProvider([{ content: "done" }]);
    const handle = createHarnessAgent({ profile: leanProfile(), provider, sandboxKind: "local" });
    const ok = await handle.runTask({ taskId: "narrow", goal: "x", allowedTools: ["file_read", "file_list"] });
    expect(ok.status).toBe("completed");
    await expect(
      handle.runTask({ taskId: "narrow-bad", goal: "x", allowedTools: ["no_such_tool"] })
    ).resolves.toMatchObject({ status: "failed" });
  });
});

describe("createHarnessAgent (full profile organs constructible)", () => {
  it("composes ALL organs (full profile) and still completes a run", async () => {
    const provider: ModelProvider = {
      id: "full-profile-scripted",
      supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        return request.agent.id === "harness-skeptic"
          ? { content: "VERDICT: CORRECT" }
          : { content: "All organs composed; answer: ok." };
      }
    };
    const handle = createHarnessAgent({ profile: fullProfile(), provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "full-compose", goal: "Answer ok." });
    expect(result.status).toBe("completed");
    expect(result.output).toContain("ok");
  });

  it("delivers the answer with a refuted receipt when the model skeptic still objects after repair", async () => {
    // The skeptic refutes every answer. Before the fix the run threw and returned an empty output,
    // which erased correct answers (grok-4.20 GSM8K: 54 of 100 answers lost).
    const provider: ModelProvider = {
      id: "always-refuted",
      supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        return request.agent.id === "harness-skeptic"
          ? { content: "VERDICT: WRONG\nFLAW: the total should be 52, not 42." }
          : { content: "Answer: 42" };
      }
    };
    const handle = createHarnessAgent({ profile: fullProfile({ webSearch: false }), provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "refuted-delivered", goal: "What is 6 * 7?" });
    expect(result.status).toBe("completed");
    expect(result.output).toContain("42");
    expect(result.verification).toMatchObject({ status: "refuted" });
  });

  it("carries core's verification verdict beside a completed status: refuted, verified, unverified", async () => {
    const skeptic = (reply: string | Error): ModelProvider => ({
      id: "verdict-skeptic",
      supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        if (request.agent.id !== "harness-skeptic") return { content: "Answer: 42" };
        if (reply instanceof Error) throw reply;
        return { content: reply };
      }
    });
    const run = (reply: string | Error) => createHarnessAgent({ profile: fullProfile({ webSearch: false }), provider: skeptic(reply), sandboxKind: "local" })
      .runTask({ taskId: "verdict", goal: "What is 6 * 7?" });
    const refuted = await run("VERDICT: WRONG\nFLAW: the total should be 52, not 42.");
    expect(refuted.status).toBe("completed");
    expect(refuted.verificationVerdict).toBe("refuted");
    const verified = await run("VERDICT: CORRECT");
    expect(verified.status).toBe("completed");
    expect(verified.verificationVerdict).toBe("verified");
    const unverified = await run(new Error("429 Too Many Requests"));
    expect(unverified.status).toBe("completed");
    expect(unverified.verificationVerdict).toBe("unverified");
  });

  it("still fails closed on a model-skeptic refutation when the profile asks for fail_closed", async () => {
    const provider: ModelProvider = {
      id: "always-refuted-closed",
      supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        return request.agent.id === "harness-skeptic"
          ? { content: "VERDICT: WRONG\nFLAW: the total should be 52, not 42." }
          : { content: "Answer: 42" };
      }
    };
    const base = fullProfile({ webSearch: false });
    const profile = fullProfile({
      webSearch: false,
      organs: { ...base.organs, adversarialVerify: { maxRetries: 1, exhaustion: "fail_closed" } }
    });
    const result = await createHarnessAgent({ profile, provider, sandboxKind: "local" }).runTask({ taskId: "refuted-closed", goal: "What is 6 * 7?" });
    expect(result.status).toBe("failed");
    expect(result.output).toBe("");
    expect(result.error).toMatch(/Adversarial verification rejected/);
  });

  it("delivers an answer the skeptic never judged as abstained, not refuted, when every skeptic call fails", async () => {
    // A skeptic whose model call throws judged nothing. Before the fix the run still ended with a
    // `refuted` receipt ("errored (fail-closed)"), reporting an unchecked answer as checked and refuted.
    let skepticCalls = 0;
    const provider: ModelProvider = {
      id: "skeptic-unavailable",
      supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        if (request.agent.id !== "harness-skeptic") return { content: "Answer: 42" };
        skepticCalls += 1;
        throw new Error("429 Too Many Requests");
      }
    };
    const handle = createHarnessAgent({ profile: fullProfile({ webSearch: false }), provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "skeptic-unavailable", goal: "What is 6 * 7?" });
    expect(result.status).toBe("completed");
    expect(result.output).toContain("42");
    // The repair retry still ran (full profile: maxRetries 1), so the skeptic was asked twice.
    expect(skepticCalls).toBe(2);
    // `retries` marks a skeptic that was asked and could not answer, as opposed to one never consulted.
    expect(result.verification).toMatchObject({ status: "abstained", capability: "verifier_judgement", retries: 1 });
  });

  it("delivers an answer as abstained, not refuted, when the skeptic's replies carry no text", async () => {
    // An empty reply (a reasoning model that spent its output on thinking) and null content (which the
    // harness's generate serializes as "null") are no judgement, the same as a call that threw.
    for (const content of ["", "  \n", null]) {
      let skepticCalls = 0;
      const provider: ModelProvider = {
        id: "skeptic-silent",
        supports: ["text"],
        async generate(request): Promise<ModelResponse> {
          if (request.agent.id !== "harness-skeptic") return { content: "Answer: 42" };
          skepticCalls += 1;
          return { content: content as never };
        }
      };
      const handle = createHarnessAgent({ profile: fullProfile({ webSearch: false }), provider, sandboxKind: "local" });
      const result = await handle.runTask({ taskId: "skeptic-silent", goal: "What is 6 * 7?" });
      const label = JSON.stringify(content);
      expect(result.status, label).toBe("completed");
      expect(skepticCalls, label).toBe(2);
      expect(result.verification, label).toMatchObject({ status: "abstained", capability: "verifier_judgement", retries: 1 });
    }
  });

  it("fails closed when the hard budget cannot fund the independent skeptic", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "harness-hard-organ-"));
    const traceFile = join(workdir, "trace.jsonl");
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "hard-organ-provider",
      supports: ["text"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async (request) => {
        requests.push(request);
        return {
          content: "terminal answer",
          usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 }
        };
      }
    };
    const base = fullProfile();
    const profile = fullProfile({
      id: "full-hard-organ",
      webSearch: false,
      governance: {
        ...base.governance,
        spendBudget: { maxRunTokens: 11 }
      }
    });
    const handle = createHarnessAgent({ profile, provider, sandboxKind: "local" });
    const result = await handle.runTask({
      taskId: "hard-organ",
      goal: "answer once",
      workdir,
      metadata: { traceFile }
    });

    expect(result.status).toBe("budget_exhausted");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(6);
    expect(result.usage).toMatchObject({ inputTokens: 5, outputTokens: 1, totalTokens: 6, costUsd: 0 });
    const trace = readFileSync(traceFile, "utf8");
    expect(trace).toContain('"kind":"model.spend_budget.blocked"');
    expect(trace).toContain('"kind":"model.adversarial_verify.refuted"');
  });

  it("takes the receipt from the delivered answer's own judgement when the hard budget refuses only the last skeptic call", async () => {
    const flaw = "the answer names no result";
    const run = async (repairChangesTheAnswer: boolean) => {
      const workdir = mkdtempSync(join(tmpdir(), "harness-hard-skeptic-"));
      const traceFile = join(workdir, "trace.jsonl");
      const requests: ModelRequest[] = [];
      let answers = 0;
      const provider: ModelProvider = {
        id: "hard-skeptic-provider",
        supports: ["text"],
        billing: "free",
        honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 5 },
        generate: async (request) => {
          requests.push(request);
          const content = request.agent.id === "harness-skeptic"
            ? `VERDICT: WRONG\nFLAW: ${flaw}`
            : repairChangesTheAnswer ? `terminal answer ${++answers}` : "terminal answer";
          return { content, usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } };
        }
      };
      const base = fullProfile();
      const profile = fullProfile({
        id: "full-hard-skeptic",
        webSearch: false,
        governance: { ...base.governance, spendBudget: { maxRunTokens: 23 } }
      });
      const result = await createHarnessAgent({ profile, provider, sandboxKind: "local" }).runTask({
        taskId: "hard-skeptic",
        goal: "answer once",
        workdir,
        metadata: { traceFile }
      });
      return { result, requests, trace: readFileSync(traceFile, "utf8") };
    };

    // 6-token calls: the answer, the first skeptic check and the repair fit in 23 tokens; the final
    // skeptic check does not, so it made no judgement.
    const resubmitted = await run(false);
    expect(resubmitted.requests.map((request) => request.agent.id === "harness-skeptic")).toEqual([false, true, false]);
    expect(resubmitted.result.status).toBe("completed");
    expect(resubmitted.trace).toContain('"kind":"model.spend_budget.blocked"');
    expect(resubmitted.trace).toContain('"kind":"model.adversarial_verify.exhausted"');
    // The repair resubmitted the very text the first check refuted, so that refutation is its receipt.
    expect(resubmitted.result.verification).toMatchObject({ status: "refuted", retries: 1, refutation: flaw });

    // A repaired answer that no check judged is delivered as an abstention.
    const repaired = await run(true);
    expect(repaired.result.status).toBe("completed");
    expect(repaired.result.output).toBe("terminal answer 2");
    expect(repaired.result.verification).toMatchObject({ status: "abstained", capability: "verifier_judgement", retries: 1 });
  });
});

describe("createHarnessAgent (managed alpha executed verifier)", () => {
  it("fails alpha parity at typed preflight when isolated verification is unavailable", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "harness-alpha-standalone-"));
    let providerCalls = 0;
    const provider: ModelProvider = {
      id: "alpha-preflight-no-model",
      supports: ["text"],
      async generate() {
        providerCalls += 1;
        return { content: "must not run" };
      }
    };
    const result = await createHarnessAgent({ profile: alphaParityProfile(), provider, sandboxKind: "local" }).runTask({
      taskId: "alpha-standalone-blocks",
      goal: "Complete the task.",
      workdir
    });

    expect(result.status).toBe("failed");
    expect(result.preflight).toEqual({
      stage: "executed_verification",
      status: "inconclusive",
      code: "omega-agent-harness-executed-verification-preflight/v1",
      reason: "isolated-verifier-unavailable"
    });
    expect(result.turns).toBe(0);
    expect(providerCalls).toBe(0);
  });

  it("does not allow an alpha caller to override fail-closed isolation with abstain", () => {
    let providerCalls = 0;
    // Alpha parity DECLARES `block`. A caller asking for `abstain` is now refused at construction
    // instead of being silently ignored, so the disagreement can never be mistaken for agreement.
    expect(() => createHarnessAgent({
      profile: alphaParityProfile(),
      executedVerificationIsolationPolicy: "abstain",
      provider: {
        id: "alpha-abstain-override",
        supports: ["text"],
        async generate() {
          providerCalls += 1;
          return { content: "must not run" };
        }
      },
      sandboxKind: "local"
    })).toThrow('is declared "block"; refusing a contradicting "abstain"');
    expect(providerCalls).toBe(0);
  });

  it("preserves explicit abstain semantics for a non-release executed-spec profile", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "harness-nonrelease-abstain-"));
    const traceFile = join(workdir, "trace.jsonl");
    // A non-release profile states `abstain` ON ITS OWN organ toggles. It is NOT abstaining because
    // its id happens to differ from `alpha-parity-v1` — that inference was the fail-open defect.
    const alpha = alphaParityProfile();
    const profile = {
      ...alpha,
      id: "research-executed-spec",
      organs: {
        ...alpha.organs,
        adversarialVerify: {
          mode: "executed_spec",
          maxRetries: 3,
          onError: "block",
          isolationUnavailable: "abstain"
        }
      }
    } as const;
    const result = await createHarnessAgent({
      profile,
      provider: scriptedProvider([{ content: "Research result." }]),
      sandboxKind: "local"
    }).runTask({
      taskId: "research-abstains",
      goal: "Complete the task.",
      workdir,
      metadata: { traceFile }
    });

    expect(result.status).toBe("completed");
    expect(result.output).toBe("Research result.");
    const trace = readFileSync(traceFile, "utf8");
    expect(trace).toContain('"kind":"model.adversarial_verify.accepted"');
    expect(trace).toContain('"verificationStatus":"abstained"');
    expect(trace).toContain('"isolationPolicy":"abstain"');
    expect(trace).not.toContain('"verificationStatus":"verified"');
  });

  it("refuses to run an executed-spec profile whose id was renamed onto a blocking declaration", () => {
    // REGRESSION: renaming alpha's composition (what `managed-v1` does) used to flip the verifier
    // gate from `block` to `abstain` through `profile.id === ALPHA_PARITY_PROFILE_ID`.
    const renamed = { ...alphaParityProfile(), id: "managed-v1" };
    const handle = createHarnessAgent({
      profile: renamed,
      provider: scriptedProvider([{ content: "must not be accepted unverified." }]),
      sandboxKind: "local"
    });
    expect(handle.composition.executedVerification.isolationUnavailable).toBe("block");
  });

  it("uses a disposable managed verifier attempt and leaves the original workspace isolated", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "harness-alpha-executed-"));
    const traceFile = join(workdir, "trace.jsonl");
    const mechanism = "Run `cat` with input `unchanged`; it must output `unchanged`.";
    const requests: ModelRequest[] = [];
    const verifierAttemptCommands: SandboxRunCommand[] = [];
    const verifierAttemptRoots: string[] = [];
    const verifierAttemptWorkspaceRoots: string[] = [];
    const stagedSolverStates: string[] = [];
    let verifierSandboxFactoryCalls = 0;
    let verifierAttemptCalls = 0;
    let verifierAttemptDisposals = 0;
    let directVerifierSandboxRuns = 0;
    const verifierSandbox = {
      mode: "docker" as const,
      async run() {
        directVerifierSandboxRuns += 1;
        throw new Error("executed verification must run in a disposable attempt");
      },
      async readFile() {
        throw new Error("not used by the verifier host sandbox");
      },
      async writeFile() {
        throw new Error("not used by the verifier host sandbox");
      },
      async listFiles() {
        throw new Error("not used by the verifier host sandbox");
      },
      async beginExecutedVerificationAttempt() {
        verifierAttemptCalls += 1;
        const attemptRoot = mkdtempSync(join(tmpdir(), "managed-alpha-verifier-attempt-"));
        const workspaceRoot = join(attemptRoot, "workspace");
        cpSync(workdir, workspaceRoot, { recursive: true });
        const attemptSandbox = createSandbox({ mode: "local", root: workspaceRoot });
        verifierAttemptRoots.push(attemptRoot);
        verifierAttemptWorkspaceRoots.push(workspaceRoot);
        stagedSolverStates.push(readFileSync(join(workspaceRoot, "solver-state.txt"), "utf8"));
        return {
          workspaceRoot,
          sandbox: {
            mode: "docker" as const,
            async run(command: SandboxRunCommand) {
              verifierAttemptCommands.push(command);
              return attemptSandbox.run(command);
            },
            async readFile(path: string) {
              return attemptSandbox.readFile(path);
            },
            async writeFile(path: string, contents: string) {
              return attemptSandbox.writeFile(path, contents);
            },
            async listFiles(path: string) {
              return attemptSandbox.listFiles(path);
            }
          },
          async dispose() {
            verifierAttemptDisposals += 1;
            rmSync(attemptRoot, { recursive: true, force: true });
          }
        };
      }
    };
    const provider: ModelProvider = {
      id: "managed-alpha-executed",
      supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        requests.push(request);
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        if (extraction) {
          return {
            content: JSON.stringify({
              deliverables: [],
              statedCheck: null,
              properties: [{
                kind: "io_example",
                driver: "cat",
                input: "unchanged",
                expectedOutput: "unchanged"
              }],
              requiredMechanisms: [mechanism],
              mechanismGroundings: [{ mechanism, check: { kind: "property", index: 0 } }],
              sizeLimits: []
            })
          };
        }
        return { content: "completed" };
      }
    };
    const handle = createHarnessAgent({
      profile: alphaParityProfile(),
      provider,
      executedVerifierSandboxFor: (task, verifierWorkdir) => {
        verifierSandboxFactoryCalls += 1;
        expect(task.taskId).toBe("managed-profile-config");
        expect(verifierWorkdir).toBe(workdir);
        return verifierSandbox;
      },
      sandboxKind: "local"
    });

    const result = await handle.runTask({
      taskId: "managed-profile-config",
      goal: mechanism,
      workdir,
      metadata: { traceFile },
      seedFiles: [{ path: "solver-state.txt", contents: "solver workspace remains private\n" }]
    });

    expect(result.status).toBe("completed");
    expect(result.alphaParityReceipt).toBeUndefined();
    const extractionRequests = requests.filter((request) => request.messages.some(
      (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
    ));
    expect(extractionRequests).toHaveLength(1);
    const taskRequests = requests.filter((request) => !extractionRequests.includes(request));
    expect(taskRequests).not.toHaveLength(0);
    expect(taskRequests.every((request) => request.agent.id === "harness-alpha-parity-v1")).toBe(true);
    expect(extractionRequests[0]?.agent.id).toBe(OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID);
    expect(verifierSandboxFactoryCalls).toBe(1);
    expect(verifierAttemptCalls).toBe(1);
    expect(verifierAttemptRoots).not.toContain(workdir);
    expect(verifierAttemptWorkspaceRoots).not.toContain(workdir);
    expect(stagedSolverStates).toEqual(["solver workspace remains private\n"]);
    expect(directVerifierSandboxRuns).toBe(0);
    expect(verifierAttemptCommands).not.toHaveLength(0);
    expect(readFileSync(join(workdir, "solver-state.txt"), "utf8")).toBe("solver workspace remains private\n");
    expect(verifierAttemptDisposals).toBe(1);
    expect(verifierAttemptRoots.every((root) => !existsSync(root))).toBe(true);
    const trace = readFileSync(traceFile, "utf8");
    expect(trace).toContain('"verifierMode":"executed_spec"');
    expect(trace).toContain('"requirement":"Run `cat` with input `unchanged`; it must output `unchanged`."');
    expect(trace).toContain('"status":"verified"');
  });

  it("withholds host verifier cleanup details from harness results and traces", async () => {
    const cleanupSecret = "HARNESS_HOST_CLEANUP_SECRET_8c21de";
    const workdir = mkdtempSync(join(tmpdir(), "harness-alpha-host-cleanup-"));
    const traceFile = join(workdir, "trace.jsonl");
    const verifierAttemptSandbox = {
      mode: "docker" as const,
      async run() {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    };
    const verifierSandbox = {
      mode: "docker" as const,
      async run() {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async beginExecutedVerificationAttempt() {
        return {
          sandbox: verifierAttemptSandbox,
          workspaceRoot: "/app",
          async dispose() {}
        };
      },
      async dispose() {
        throw new Error(`host provider cleanup detail: ${cleanupSecret}`);
      }
    };
    const provider: ModelProvider = {
      id: "harness-host-cleanup-provider",
      supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        return extraction
          ? { content: JSON.stringify({ deliverables: [], statedCheck: null, properties: [], requiredMechanisms: [], mechanismGroundings: [], sizeLimits: [] }) }
          : { content: "Completed." };
      }
    };

    const result = await createHarnessAgent({
      profile: alphaParityProfile(),
      provider,
      executedVerifierSandboxFor: () => verifierSandbox,
      sandboxKind: "local"
    }).runTask({
      taskId: "harness-host-cleanup",
      goal: "Complete the task.",
      workdir,
      metadata: { traceFile }
    });

    expect(result.status).toBe("failed");
    expect(result.error).toBe("executed verifier sandbox cleanup failed; verifier resources may remain");
    expect(result.error).not.toContain(cleanupSecret);
    expect(readFileSync(traceFile, "utf8")).not.toContain(cleanupSecret);
  });
});

// HLB S0: every failed, canceled or budget-stopped result carries a stable, value-free failureCode.
describe("createHarnessAgent failureCode", () => {
  it("is absent on a completed run", async () => {
    const handle = createHarnessAgent({ profile: leanProfile(), provider: scriptedProvider([{ content: "done" }]), sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "fc-ok", goal: "x" });
    expect(result.status).toBe("completed");
    expect(result.failureCode).toBeUndefined();
  });

  it("codes turn-budget exhaustion as turn_budget", async () => {
    const provider = scriptedProvider([{ content: "", toolCalls: [{ id: "c1", name: "file_list", arguments: { dir: "." } }] }]);
    const handle = createHarnessAgent({ profile: leanProfile({ id: "lean-fc", maxTurns: 2 }), provider, sandboxKind: "local" });
    expect((await handle.runTask({ taskId: "fc-turn", goal: "Loop." })).failureCode).toBe("turn_budget");
  });

  it("codes an external abort as aborted", async () => {
    const controller = new AbortController();
    const provider: ModelProvider = { id: "aborting", supports: ["text"], async generate(): Promise<ModelResponse> {
      controller.abort(new Error("bench timeout"));
      return { content: "", toolCalls: [{ id: "c1", name: "file_list", arguments: { dir: "." } }] };
    } };
    const handle = createHarnessAgent({ profile: leanProfile(), provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "fc-abort", goal: "Run.", signal: controller.signal });
    expect(result.failureCode).toBe("aborted");
  });

  it("codes a hard spend budget as spend_budget", async () => {
    const provider: ModelProvider = { id: "hard", supports: ["text"], billing: "free", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async () => ({ content: "terminal answer", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }) };
    const base = fullProfile();
    const profile = fullProfile({ id: "full-fc", webSearch: false, governance: { ...base.governance, spendBudget: { maxRunTokens: 11 } } });
    const result = await createHarnessAgent({ profile, provider, sandboxKind: "local" }).runTask({ taskId: "fc-spend", goal: "answer once" });
    expect(result.status).toBe("budget_exhausted");
    expect(result.failureCode).toBe("spend_budget");
  });

  it("codes a thrown provider error by constructor name, never by its message", async () => {
    class FixtureBoom extends Error {}
    const provider: ModelProvider = { id: "boom", supports: ["text"], async generate(): Promise<ModelResponse> {
      throw new FixtureBoom("secret-looking message sk-test-not-real-0000");
    } };
    const result = await createHarnessAgent({ profile: leanProfile(), provider, sandboxKind: "local" }).runTask({ taskId: "fc-throw", goal: "x" });
    expect(result.status).toBe("failed");
    expect(result.failureCode).toBe("runtime_error:FixtureBoom");
  });

  it("codes a loop that ends without an answer as no_terminal_answer", async () => {
    const handle = createHarnessAgent({ profile: leanProfile(), provider: scriptedProvider([{ content: "" }]), sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "fc-empty", goal: "x" });
    expect(result.status).toBe("failed");
    expect(result.failureCode).toBe("no_terminal_answer");
  });
});
