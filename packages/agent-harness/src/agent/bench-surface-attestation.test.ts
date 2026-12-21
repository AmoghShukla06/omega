// Every assertion here is against a REAL bench composition: a real `createHarnessAgent`, a real
// OmegaRuntime loop, the real toolkit and the real sandbox. Only the model is scripted. There is no
// hand-written attestation fixture anywhere in this file — the point of the record is that it is
// read off the assembly that ran, so a fixture would prove nothing.

import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  assertOmegaExecutionCompositionAttestation,
  isLiveOmegaExecutionCompositionAttestation,
  tool,
  type CanonicalOmegaExecutionCompositionAttestation,
  type ModelProvider,
  type ModelResponse,
  type SandboxExecutedVerificationAttempt
} from "@omega/core";
import { createHarnessAgent, type ExecutedVerifierSandbox } from "./create-harness-agent.js";
import { BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE } from "./bench-surface-attestation.js";
import { compareOmegaExecutionCompositionAttestations } from "./execution-parity.js";
import { assessBenchmarkSurfaceTransfer } from "./surface-parity-gate.js";
import { leanProfile, type HarnessProfile } from "./profiles.js";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import type { SurfaceParityAttestation, SurfaceParityValue } from "./surface-parity-attestation.js";
import { runBench } from "../bench/runner.js";
import { createSmokeAdapter } from "../bench/adapters/smoke/adapter.js";

/** One provider object reused across compositions so provider identity is genuinely constant. */
const answerProvider: ModelProvider = {
  id: "scripted-answer",
  supports: ["text"],
  async generate(): Promise<ModelResponse> {
    return { content: "PONG" };
  }
};

function knownFact<T>(value: SurfaceParityValue<T>): T {
  if (!value.known) throw new Error(`expected a known surface fact, got unknown(${value.reason})`);
  return value.value;
}

function attestationOf(result: AgentTaskResult): SurfaceParityAttestation {
  const attestation = result.surfaceParityAttestation;
  if (attestation === undefined) throw new Error("the attempt recorded no surface attestation");
  return attestation;
}

function canonicalCompositionOf(
  result: AgentTaskResult
): CanonicalOmegaExecutionCompositionAttestation {
  const attestation = result.executionCompositionAttestation;
  if (attestation === undefined) throw new Error("the attempt sealed no execution composition");
  if (attestation.canonicality !== "canonical") {
    throw new Error(`expected a canonical composition, got ${attestation.canonicality}`);
  }
  return attestation;
}

async function runOne(
  options: Parameters<typeof createHarnessAgent>[0],
  task: AgentTaskInput
): Promise<AgentTaskResult> {
  return createHarnessAgent({ sandboxKind: "local", ...options }).runTask(task);
}

/** An executed-spec profile whose declared posture is fail-OPEN, so an attempt runs without one. */
function abstainingExecutedSpecProfile(): HarnessProfile {
  const base = leanProfile();
  return {
    ...base,
    id: "lean-executed-spec-abstain",
    organs: {
      ...base.organs,
      adversarialVerify: { mode: "executed_spec", maxRetries: 1, isolationUnavailable: "abstain" }
    }
  };
}

describe("the benchmark surface records the composition it ran on", () => {
  it("reads the five composition facts off the attempt's OWN sealed composition, never recomputing them", async () => {
    const result = await runOne(
      { profile: leanProfile(), provider: answerProvider },
      { taskId: "records-composition", goal: "Reply with the word PONG." }
    );

    expect(result.status).toBe("completed");
    const composition = canonicalCompositionOf(result);
    // The sealed observation is a genuine live one, not a reconstruction.
    expect(() => assertOmegaExecutionCompositionAttestation(composition)).not.toThrow();
    expect(isLiveOmegaExecutionCompositionAttestation(composition)).toBe(true);
    expect(composition.surface).toEqual(BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE);
    expect(composition.executionId).toBe("records-composition");

    const facts = attestationOf(result).facts;
    expect(knownFact(facts.promptHash)).toBe(composition.composition.prompt.hash);
    expect(knownFact(facts.toolInventoryHash)).toBe(composition.composition.tools.inventoryHash);
    expect(knownFact(facts.approvalMode)).toBe(composition.composition.approval.mode);
    expect(knownFact(facts.sandboxClass)).toBe(composition.composition.sandbox.kind);
    expect(knownFact(facts.memoryMode)).toBe(composition.composition.memory.mode);
    expect(attestationOf(result).source).toEqual({
      kind: "execution-composition",
      executionId: "records-composition",
      canonicality: "canonical"
    });
  });

  it("tracks the REAL tool inventory: narrowing the toolkit moves the recorded hash", async () => {
    const options = { profile: leanProfile(), provider: answerProvider };
    const wide = await runOne(options, { taskId: "wide-inventory", goal: "Reply with the word PONG." });
    const narrow = await runOne(options, {
      taskId: "narrow-inventory",
      goal: "Reply with the word PONG.",
      allowedTools: ["file_read"]
    });

    expect(canonicalCompositionOf(narrow).composition.tools.count).toBe(1);
    expect(canonicalCompositionOf(wide).composition.tools.count).toBeGreaterThan(1);
    expect(knownFact(attestationOf(narrow).facts.toolInventoryHash)).toBe(
      canonicalCompositionOf(narrow).composition.tools.inventoryHash
    );
    expect(knownFact(attestationOf(wide).facts.toolInventoryHash)).not.toBe(
      knownFact(attestationOf(narrow).facts.toolInventoryHash)
    );
  });

  it("tracks the REAL prompt: different instructions produce a different recorded hash", async () => {
    const first = await runOne(
      { profile: leanProfile(), provider: answerProvider, instructions: "Be terse." },
      { taskId: "prompt-a", goal: "Reply with the word PONG." }
    );
    const second = await runOne(
      { profile: leanProfile(), provider: answerProvider, instructions: "Be exhaustive." },
      { taskId: "prompt-b", goal: "Reply with the word PONG." }
    );

    expect(knownFact(attestationOf(first).facts.promptHash)).not.toBe(
      knownFact(attestationOf(second).facts.promptHash)
    );
  });

  it("records the turn cap the attempt actually ran under, not the profile's literal", async () => {
    const profile = leanProfile();
    expect(profile.maxTurns).toBe(1_000);
    const overridden = await runOne(
      { profile, provider: answerProvider },
      { taskId: "turn-cap", goal: "Reply with the word PONG.", maxTurns: 3 }
    );
    const defaulted = await runOne(
      { profile, provider: answerProvider },
      { taskId: "turn-cap-default", goal: "Reply with the word PONG." }
    );

    expect(knownFact(attestationOf(overridden).facts.maxTurns)).toBe(3);
    expect(knownFact(attestationOf(defaulted).facts.maxTurns)).toBe(1_000);
  });

  it("records the verifier THIS attempt had, not the one its profile declares", async () => {
    const profile = abstainingExecutedSpecProfile();
    const withoutHost = await runOne(
      { profile, provider: answerProvider },
      { taskId: "verifier-unavailable", goal: "Reply with the word PONG." }
    );

    let disposals = 0;
    const verifierSandbox: ExecutedVerifierSandbox = {
      mode: "local",
      async run() { return { stdout: "", stderr: "", exitCode: 0 }; },
      async readFile() { return ""; },
      async writeFile() { /* no-op */ },
      async listFiles() { return []; },
      async dispose() { disposals += 1; },
      async beginExecutedVerificationAttempt(): Promise<SandboxExecutedVerificationAttempt> {
        throw new Error("no attempt is staged in this test");
      }
    } as ExecutedVerifierSandbox;
    const withHost = await runOne(
      { profile, provider: answerProvider, executedVerifierSandboxFor: () => verifierSandbox },
      { taskId: "verifier-host", goal: "Reply with the word PONG." }
    );

    expect(knownFact(attestationOf(withoutHost).facts.verifier)).toEqual({
      mode: "executed-spec",
      isolationUnavailable: "abstain",
      implementationId: "omega-executed-verifier/unavailable/v1"
    });
    // A host-supplied verifier carries no implementation identity: a real isolated verifier and an
    // always-accepting stub both resolve to `unidentified-host/v1`, and the strict comparator cannot
    // see the factory either. Reporting that as a KNOWN fact let two arms with genuinely different
    // verifiers be ruled transferable — the audit's largest transfer break, laundered by the gate
    // built to catch it. It must be `unknown`, which the gate treats as a refusal.
    const hostVerifier = attestationOf(withHost).facts.verifier;
    expect(hostVerifier.known).toBe(false);
    expect(hostVerifier.known === false ? hostVerifier.reason : "").toContain("always-accepting stub");
    expect(disposals).toBeGreaterThanOrEqual(0);
  });

  it("calls the browser policy a FACT only while the harness composed the whole inventory", async () => {
    const composed = await runOne(
      { profile: leanProfile(), provider: answerProvider },
      { taskId: "no-browser", goal: "Reply with the word PONG." }
    );
    const injected = await runOne(
      {
        profile: leanProfile(),
        provider: answerProvider,
        extraTools: [
          tool({
            name: "host_injected_probe",
            description: "A host-supplied capability tool.",
            inputSchema: { type: "object", properties: {} },
            async execute() { return { ok: true }; }
          })
        ]
      },
      { taskId: "host-tools", goal: "Reply with the word PONG." }
    );

    expect(knownFact(attestationOf(composed).facts.browserOriginPolicy)).toEqual({ kind: "no-browser" });
    const policy = attestationOf(injected).facts.browserOriginPolicy;
    expect(policy.known).toBe(false);
    if (!policy.known) expect(policy.reason).toContain("host_injected_probe");
  });

  it("still records the composition when the attempt fails inside the loop", async () => {
    const exploding: ModelProvider = {
      id: "scripted-explode",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        throw new Error("provider is down");
      }
    };
    const result = await runOne(
      { profile: leanProfile(), provider: exploding },
      { taskId: "failed-attempt", goal: "Reply with the word PONG." }
    );

    expect(result.status).toBe("failed");
    expect(knownFact(attestationOf(result).facts.promptHash)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records nothing when the attempt never reached an assembly, and still resolves", async () => {
    const result = await runOne(
      { profile: leanProfile(), provider: answerProvider },
      { taskId: "no-assembly", goal: "Reply with the word PONG.", allowedTools: ["not_a_tool"] }
    );

    expect(result.status).toBe("failed");
    expect(result.error).toContain("composition failed");
    // An absent record is the honest answer here; a record of an assembly that never existed is not.
    expect(result.surfaceParityAttestation).toBeUndefined();
    expect(result.executionCompositionAttestation).toBeUndefined();
  });
});

describe("the recorded composition answers the transfer question the audit asked", () => {
  it("rules two REAL bench arms that differ only in turn cap NOT transferable", async () => {
    const options = { profile: leanProfile(), provider: answerProvider };
    const measured = await runOne(options, { taskId: "arm-24", goal: "Reply with the word PONG." });
    const target = await runOne(options, {
      taskId: "arm-3",
      goal: "Reply with the word PONG.",
      maxTurns: 3
    });

    const executionParity = compareOmegaExecutionCompositionAttestations({
      left: canonicalCompositionOf(measured),
      right: canonicalCompositionOf(target),
      allowedSurfaceDifference: {
        left: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE,
        right: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE
      }
    });
    const verdict = assessBenchmarkSurfaceTransfer({
      benchmarkId: "smoke-answer",
      measuredOn: attestationOf(measured),
      target: attestationOf(target),
      executionParity
    });

    expect(verdict.verdict).toBe("not-transferable");
    expect(verdict.divergences.map((divergence) => divergence.fact)).toEqual(["maxTurns"]);
    expect(verdict.reasons.join(" ")).toContain("maxTurns differs");
  });

  it("rules two REAL attempts of the SAME arm transferable, strict comparator included", async () => {
    const options = { profile: leanProfile(), provider: answerProvider };
    const measured = await runOne(options, { taskId: "same-arm-a", goal: "Reply with the word PONG." });
    const target = await runOne(options, { taskId: "same-arm-b", goal: "Reply with the word PONG." });

    const executionParity = compareOmegaExecutionCompositionAttestations({
      left: canonicalCompositionOf(measured),
      right: canonicalCompositionOf(target),
      allowedSurfaceDifference: {
        left: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE,
        right: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE
      }
    });
    expect(executionParity.violations).toEqual([]);

    const verdict = assessBenchmarkSurfaceTransfer({
      benchmarkId: "smoke-answer",
      measuredOn: attestationOf(measured),
      target: attestationOf(target),
      executionParity
    });
    expect(verdict.verdict).toBe("transferable");
  });
});

describe("the run record carries the composition to disk", () => {
  it("persists the surface attestation into attempts.jsonl next to the score", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "bench-surface-record-"));
    const handle = createHarnessAgent({ profile: leanProfile(), provider: answerProvider, sandboxKind: "local" });
    const run = await runBench(
      createSmokeAdapter(),
      handle.runTask,
      {
        benchId: "smoke",
        taskIds: ["answer-pong"],
        profileId: handle.profile.id,
        model: handle.modelId,
        outDir
      }
    );

    expect(run.attempts).toHaveLength(1);
    const line = readFileSync(join(outDir, "attempts.jsonl"), "utf8").trim();
    const persisted = JSON.parse(line) as {
      readonly score: { readonly pass: boolean };
      readonly result: {
        readonly surfaceParityAttestation?: SurfaceParityAttestation;
        readonly executionCompositionAttestation?: { readonly compositionFingerprint?: string };
      };
    };

    expect(persisted.score.pass).toBe(true);
    const stored = persisted.result.surfaceParityAttestation;
    expect(stored?.protocol).toBe("omega-surface-parity-attestation/v1");
    expect(stored?.surface.id).toBe("bench-harness");
    // The stored composition is the one the stored number was produced by.
    expect(persisted.result.executionCompositionAttestation?.compositionFingerprint).toBe(
      canonicalCompositionOf(run.attempts[0]!.result).compositionFingerprint
    );
    expect(stored?.facts.promptHash).toEqual(
      attestationOf(run.attempts[0]!.result).facts.promptHash
    );
  });
});
