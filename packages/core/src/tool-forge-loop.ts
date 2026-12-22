/**
 * `omega-tool-forge-loop/v1` — Iterative, test-gated tool-forge orchestrator.
 *
 * Implements the S3 design from docs/programs/omega-deep-embodiment/00-design.md:
 * the MISSING iterative diagnose→revise→retest loop that wraps the existing proven
 * closed loop in tool-self-extension.ts.
 *
 * ## What this module adds (the audit's named gaps G1/G2/G3/G4)
 *
 * - G1: multi-round VERIFY loop with a fresh sandbox state per round (ToolMaker-style
 *   reset for replayability).
 * - G2: self-generated tests (`ForgedTest[]`) run out-of-band — the sandbox cannot
 *   self-report pass (DGM reward-hacking guard).
 * - G3: `priorFailures` accumulated across rounds AND across runs feed the next
 *   codegen call (ADAS archive-conditioning + Voyager history-of-what-failed).
 * - G4: SkillLibrary retrieval (top-K cosine) primes the codegen with proven peers.
 *
 * ## What this module COMPOSES (not reimplemented)
 *
 * - `extendToolsetForGap` / `ReversibleToolRegistry` / `SandboxToolValidator` /
 *   `ProvenToolFactory` / `ToolSelfExtensionReceipt` from `tool-self-extension.ts`
 *   — the proven AND-gate (sandbox-pass AND verifyOmegaSkillArtifact) + live
 *   registry + rollback. On the winning round we DELEGATE to this, not a parallel
 *   path.
 * - `ToolCapabilityGap` / `ToolForgeCodegenPort` from `tool-forge.ts`.
 * - `SkillLibrary` (retrieval + append) from `skill-library.ts`.
 * - `verifyOmegaSkillArtifact` from `skill-artifact.ts` (via extendToolsetForGap).
 *
 * ## Governance invariants (fail-closed)
 *
 * - `applied:true` ONLY when a round with at least one test passes all of them, delegates to
 *   `extendToolsetForGap`, and that proven AND-gate returns `applied:true` (forge-failure.ts).
 * - A CREATOR-lint gate REJECTS an instance-specific (non-parameterized) codegen
 *   body before sandbox time is spent.
 * - Default-OFF + deterministic: nothing in the existing runtime constructs this;
 *   identical ports + inputs → identical `ForgeLoopResult` (no Math.random /
 *   Date.now / I/O in core — every concern is an injected port).
 */

import {
  extendToolsetForGap,
  type SandboxToolValidator,
  type ProvenToolFactory,
  type SelfExtensionToolRegistry,
  type ToolSelfExtensionReceipt
} from "./tool-self-extension.js";
import type { SandboxValidationResult } from "./tool-self-extension.js";
import type { ToolCapabilityGap, ToolForgeCodegenPort } from "./tool-forge.js";
import { SkillLibrary, type SkillLibraryEntry } from "./skill-library.js";
import { ForgeCodegenUnparseableError, ForgeNoTestsError } from "./forge-failure.js";
import { verifyOmegaSkillArtifact } from "./skill-artifact.js";
import type { OmegaSkillArtifact, OmegaSkillVerificationOptions } from "./skill-artifact.js";
import type { JsonObject, JsonValue, Sandbox } from "./types.js";

export const OMEGA_TOOL_FORGE_LOOP_PROTOCOL = "omega-tool-forge-loop/v1" as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A single test case emitted by the `IterativeCodegenPort`. The sandbox validator
 * runs each test against the forged implementation and reports which ones failed.
 * Tests are out-of-band: the implementation cannot self-report pass (DGM
 * reward-hacking guard).
 */
export interface ForgedTest {
  readonly name: string;
  readonly input: JsonObject;
  readonly assertion: "equals" | "throws" | "matches";
  readonly expected: JsonValue;
}

/**
 * The record of one forge-validate round. Accumulated into `ForgeLoopResult.rounds`
 * so callers have full provenance of what happened on each attempt.
 */
export interface ForgeAttempt {
  /** 1-based round number. */
  readonly round: number;
  /** Opaque reference to the implementation produced by codegen this round. */
  readonly implementationRef: string;
  /** The generated code body this round. */
  readonly code: string;
  /** The self-generated tests this round. */
  readonly tests: readonly ForgedTest[];
  /** Outcome of running the sandbox validator this round. */
  readonly sandboxResult: SandboxValidationResult;
  /** Names of tests that failed this round (empty on pass). */
  readonly failedTests: readonly string[];
  /**
   * Present when tests failed AND a `DiagnosePort` was called this round.
   * Distinguishes a tool-code bug (`fix-tool`) from a call-site bug (`fix-call`).
   */
  readonly diagnosis?: {
    readonly kind: "fix-tool" | "fix-call";
    readonly stderr: string;
    readonly explanation: string;
  };
  readonly verdict: "pass" | "fail";
}

/**
 * The result of a full forge-loop run.
 *
 * - `applied:true` — a round's code ran its tests (at least one) and passed them all, the AND-gate
 *   (sandbox-pass AND verifyOmegaSkillArtifact) ran successfully via `extendToolsetForGap`,
 *   the tool is registered in the live registry, and the skill is in the library.
 * - `applied:false` — the loop abandoned for one of the `abandonedReason` codes.
 */
export interface ForgeLoopResult {
  readonly applied: boolean;
  /** Full round-by-round provenance. */
  readonly rounds: readonly ForgeAttempt[];
  /** Present iff `applied:true`: the receipt from the real `extendToolsetForGap` call. */
  readonly receipt?: ToolSelfExtensionReceipt;
  /** Present iff `applied:true`: the registered tool name. */
  readonly registeredName?: string;
  /** Present iff `applied:true`: the rollback function from the receipt. */
  readonly rollback?: () => boolean;
  /** Present iff `applied:true`: the `libraryKey` of the appended skill entry. */
  readonly libraryKey?: string;
  /**
   * Present iff `applied:false`: why the loop stopped. `'max-rounds'`: no round passed within `maxRounds`.
   * `'sandbox'`: the sandbox itself errored. `'signature'`, `'registration'`: the AND-gate blocked.
   * `'no-codegen'`: the codegen port returned no output, or CREATOR-lint refused its body.
   * `'codegen-unparseable'`, `'no-tests'`: there was nothing to test; `error` says why (forge-failure.ts).
   */
  readonly abandonedReason?: "max-rounds" | "sandbox" | "signature" | "registration" | "no-codegen" | "codegen-unparseable" | "no-tests";
  /** With `'codegen-unparseable'` or `'no-tests'`: the named error. Nothing was adopted. */
  readonly error?: ForgeCodegenUnparseableError | ForgeNoTestsError;
  /**
   * Present iff the AND-gate itself blocked. Distinguishes a gate block from a test failure.
   */
  readonly blockedGate?: "signature" | "registration";
}

// ---------------------------------------------------------------------------
// Injected ports
// ---------------------------------------------------------------------------

/**
 * The output shape that `IterativeCodegenPort.generate` must return.
 */
export interface IterativeCodegenOutput {
  /** The generated code body. */
  readonly code: string;
  /** Human-readable description of what the tool does (embedded for library retrieval). */
  readonly description: string;
  /** Self-generated tests (out-of-band; cannot self-report pass). */
  readonly tests: readonly ForgedTest[];
  /** The proposed JSON Schema for the tool's inputs. */
  readonly inputSchema: JsonObject;
  /**
   * TIER-3 (opt-in): how the forged body runs. Absent / `"pure"` ⇒ the in-process path (a `node:vm`
   * context with code generation from strings off, forged-context.ts) — dependency-free, side-effect-free JS. `"sandbox"` ⇒ the
   * body runs in the injected real {@link Sandbox} as a subprocess (`python3`/`node`) and MAY use
   * installed dependencies, the filesystem, and the network. Default-absent: no codegen emits this
   * today, so every existing forge keeps the pure path.
   */
  readonly runtime?: "pure" | "sandbox";
  /** REQUIRED when `runtime:"sandbox"` — the interpreter the body is written for. */
  readonly language?: "python" | "node";
  /** Packages to install in the sandbox before running (only meaningful for `runtime:"sandbox"`). */
  readonly deps?: readonly string[];
}

/**
 * The iterative codegen port. Receives the gap, prior retrieved skills (for ADAS/Voyager
 * conditioning), and accumulated prior failures (for DGM history-of-what-failed). Returns
 * the generated code + its self-tests + schema.
 *
 * This is the ONLY place model calls happen; core holds none.
 */
export interface IterativeCodegenPort {
  generate(
    gap: ToolCapabilityGap,
    retrievedSkills: readonly SkillLibraryEntry[],
    priorFailures: readonly string[]
  ): IterativeCodegenOutput | Promise<IterativeCodegenOutput>;
}

/**
 * The diagnose port (Chen-2023 rubber-duck step: explain-then-patch).
 * Called when tests fail and more rounds remain.
 *
 * - `kind:'fix-tool'` — the generated code body is wrong; `patchedCode` corrects it.
 * - `kind:'fix-call'` — the call site / test expectations need adjustment; `patchedTests`
 *   are the corrected tests.
 *
 * A stub that re-emits the same code is valid for determinism tests (will hit max-rounds).
 */
export interface DiagnoseOutput {
  readonly kind: "fix-tool" | "fix-call";
  readonly explanation: string;
  readonly patchedCode: string;
  readonly patchedTests?: readonly ForgedTest[];
}

export type DiagnosePort = (attempt: ForgeAttempt) => DiagnoseOutput | Promise<DiagnoseOutput>;

/**
 * Configuration for the forge loop. All fields have defaults so callers only override
 * what they need.
 */
export interface ForgeLoopConfig {
  /** Maximum rounds before abandoning. Default: 4 (Voyager cap). */
  readonly maxRounds?: number;
  /** Whether to require a signed skill-artifact. Default: true. */
  readonly requireSignedArtifact?: boolean;
  /** Number of top-K entries to retrieve from the SkillLibrary. Default: 5. */
  readonly retrievalTopK?: number;
  /** Injected clock (for determinism in tests). Default: () => Date.now(). */
  readonly injectedClock?: () => number;
  /** Injected ID generator (for determinism in tests). Default: sequential counter. */
  readonly injectedId?: () => string;
}

// ---------------------------------------------------------------------------
// CREATOR-lint: rejects instance-specific (non-parameterized) codegen bodies
// ---------------------------------------------------------------------------

/**
 * CREATOR-lint: a pure, deterministic validator that REJECTS a codegen output whose
 * code body is instance-specific — i.e. it hard-codes task-input literals from the gap
 * rather than being a parameterized, reusable function.
 *
 * Research grounding: CREATOR (Qian et al., EMNLP 2023) explicitly disentangles
 * CREATION (parameterized tool) from DECISION (how to call it). A tool that embeds
 * the literal task inputs is a throwaway script, not a reusable capability — and is
 * exactly the pattern that defeats the library's generalization.
 *
 * Detection: the code body must declare at least one formal parameter in a function
 * signature (named function or arrow) AND must NOT hard-code every literal value from
 * `gap.taskContext` (if provided) as string literals. This is a STRUCTURAL lint — no
 * model needed.
 *
 * Returns `{ ok: true }` when the code is parameterized (passes the gate).
 * Returns `{ ok: false, reason: '...' }` when the code is instance-specific (blocked).
 */
export function runCreatorLint(
  output: IterativeCodegenOutput,
  gap: ToolCapabilityGap
): { readonly ok: boolean; readonly reason?: string } {
  const code = output.code;

  // TIER-3: the structural lint below is JS-only (its regexes match `function f(p)` / `=>`), so a
  // `runtime:"sandbox"` body in another language (e.g. Python `def tool(input):`) would be wrongly
  // abandoned. For a sandbox-runtime forge the test gate is "tests pass IN the sandbox" — the
  // parameterization/instance-specificity concern is still covered by the codegen prompt + the
  // hard-coded-literal check below, which we DO apply (it is language-agnostic: a verbatim literal is a
  // verbatim literal). So skip ONLY the JS-signature requirement for sandbox runtimes.
  const isSandboxRuntime = output.runtime === "sandbox";
  if (isSandboxRuntime) {
    if (gap.taskContext !== undefined) {
      const contextValues = collectLeafStrings(gap.taskContext);
      const nonTrivial = contextValues.filter((v) => v.length >= 4);
      const hardCoded = nonTrivial.filter((v) => code.includes(JSON.stringify(v)) || code.includes(v));
      if (nonTrivial.length > 0 && hardCoded.length >= nonTrivial.length) {
        return {
          ok: false,
          reason: `CREATOR-lint: sandbox-runtime body hard-codes ${hardCoded.length} task-input literal(s) verbatim — it is instance-specific, not parameterized`
        };
      }
    }
    return { ok: true };
  }

  // Must contain at least one function declaration with formal parameters.
  // Accepts: `function foo(param)`, `(param) =>`, `param =>`, async variants.
  const hasFunctionWithParams =
    /function\s+\w+\s*\([^)]+\)/.test(code) ||
    /\([^)]+\)\s*=>/.test(code) ||
    /\w+\s*=>/.test(code);

  if (!hasFunctionWithParams) {
    return {
      ok: false,
      reason:
        "CREATOR-lint: codegen body contains no parameterized function — it is a throwaway script, not a reusable tool"
    };
  }

  // If taskContext is provided, check whether the code hard-codes all context values as string literals.
  if (gap.taskContext !== undefined) {
    const contextValues = collectLeafStrings(gap.taskContext);
    if (contextValues.length > 0) {
      // Count how many context literals appear verbatim in the code.
      const hardCoded = contextValues.filter(
        (v) => v.length >= 4 && code.includes(JSON.stringify(v))
      );
      // Reject if the majority of non-trivial context literals are hard-coded.
      const nonTrivial = contextValues.filter((v) => v.length >= 4);
      if (nonTrivial.length > 0 && hardCoded.length >= nonTrivial.length) {
        return {
          ok: false,
          reason: `CREATOR-lint: codegen body hard-codes ${hardCoded.length} task-input literal(s) verbatim (${hardCoded.map((v) => JSON.stringify(v)).join(", ")}) — it is instance-specific, not parameterized`
        };
      }
    }
  }

  return { ok: true };
}

/** Collect string leaf values from a JsonObject (for CREATOR-lint). */
function collectLeafStrings(obj: JsonObject): string[] {
  const out: string[] = [];
  function walk(v: JsonValue): void {
    if (typeof v === "string") {
      out.push(v);
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item);
    } else if (v !== null && typeof v === "object") {
      for (const val of Object.values(v as JsonObject)) walk(val);
    }
  }
  walk(obj as unknown as JsonValue);
  return out;
}

// ---------------------------------------------------------------------------
// SandboxValidationResult helper: extract failed test names
// ---------------------------------------------------------------------------

/**
 * Given a `SandboxValidationResult` and the declared tests, return the names of
 * tests that failed. The validator's `detail.failedTests` field (string[]) is used
 * when present; otherwise ALL tests are considered failed when `!ok`.
 */
function extractFailedTests(
  result: SandboxValidationResult,
  tests: readonly ForgedTest[]
): readonly string[] {
  if (result.ok) {
    return [];
  }
  const detail = result.detail;
  if (
    detail !== undefined &&
    "failedTests" in detail &&
    Array.isArray((detail as { failedTests?: unknown }).failedTests)
  ) {
    return (detail as { failedTests: string[] }).failedTests;
  }
  // Fallback: all tests failed.
  return tests.map((t) => t.name);
}

// ---------------------------------------------------------------------------
// Main orchestrator
// ---------------------------------------------------------------------------

/**
 * Options for `runForgeLoop`. All ports are INJECTED; core holds no model calls,
 * no real sandbox execution, no crypto — identical options + gap → identical result.
 */
export interface ForgeLoopOptions {
  /** The live (reversible) registry the proven tool is registered into. */
  readonly registry: SelfExtensionToolRegistry;
  /**
   * A fake/no-op Sandbox passed to `extendToolsetForGap` — the real sandbox execution
   * is handled by the injected `sandboxValidator`, not by core itself.
   */
  readonly sandbox: Sandbox;
  /** Validates the forged implementation. Injected; no real spawn in core. */
  readonly sandboxValidator: SandboxToolValidator;
  /** Builds the callable tool from the proven proposal. Injected. */
  readonly toolFactory: ProvenToolFactory;
  /** The signed skill-artifact for the AND-gate. */
  readonly artifact: OmegaSkillArtifact;
  /** Skill-artifact verification options (forwarded to `extendToolsetForGap`). */
  readonly verification?: OmegaSkillVerificationOptions;
  /** The SkillLibrary for retrieval + append. */
  readonly skillLibrary: SkillLibrary;
  /** The iterative codegen port (emits code + tests + schema). */
  readonly codegenPort: IterativeCodegenPort;
  /** The diagnose port (explain-then-patch). */
  readonly diagnosePort: DiagnosePort;
  /** Optional forge-loop config. */
  readonly config?: ForgeLoopConfig;
  /**
   * When improving an existing skill, set `lineageParentKey` to the existing entry's
   * key so the new skill is lineage-parented in the library (DGM lineage chain).
   */
  readonly lineageParentKey?: string;
  /** Optional codegen port forwarded to proposeToolForGap (inside extendToolsetForGap). */
  readonly forgeCodegenPort?: ToolForgeCodegenPort;
}

/**
 * Run the iterative, test-gated forge loop for a capability gap.
 *
 * Implements steps 1–7 from the design doc:
 *   1. RECOGNIZE — caller passes a `ToolCapabilityGap`.
 *   2. RETRIEVE — top-K from the SkillLibrary + priorFailures → codegen.
 *   3. FORGE — `IterativeCodegenPort` emits code+tests+schema; CREATOR-lint gate.
 *   4. VERIFY ITERATIVELY — for round in 1..maxRounds run the sandboxValidator
 *      with fresh state, record a `ForgeAttempt`; on failure → DiagnosePort patch.
 *   5. GATE — on first all-pass round, DELEGATE to `extendToolsetForGap` (proven
 *      AND-gate: sandbox-pass AND verifyOmegaSkillArtifact).
 *   6. ADOPT — `extendToolsetForGap` registers into the live ReversibleToolRegistry.
 *   7. LIBRARY — append the winning skill to the SkillLibrary (lineage-parented).
 *
 * Returns a `ForgeLoopResult`. `applied:true` iff a callable tool was registered.
 * Deterministic for identical ports + inputs (no Math.random / Date.now in core).
 */
export async function runForgeLoop(
  gap: ToolCapabilityGap,
  options: ForgeLoopOptions
): Promise<ForgeLoopResult> {
  const {
    registry,
    sandbox,
    sandboxValidator,
    toolFactory,
    artifact,
    verification,
    skillLibrary,
    codegenPort,
    diagnosePort,
    lineageParentKey,
    forgeCodegenPort
  } = options;

  const config = options.config ?? {};
  const maxRounds = config.maxRounds ?? 4;
  const requireSignedArtifact = config.requireSignedArtifact ?? true;
  const retrievalTopK = config.retrievalTopK ?? 5;
  const getClock = config.injectedClock ?? (() => Date.now());

  // Monotonic counter for injectedId (deterministic across a single runForgeLoop call).
  let idCounter = 0;
  const getId = config.injectedId ?? (() => `forge-loop-id-${++idCounter}`);

  // Step 2: RETRIEVE — top-K from SkillLibrary.
  const retrievedSkills = await skillLibrary.retrieveTopK(
    `${gap.capability} ${gap.reason}`,
    retrievalTopK
  );
  const retrievedEntries = retrievedSkills.map((r) => r.entry);

  // Accumulated prior failures across rounds (DGM history-of-what-failed).
  const priorFailures: string[] = [];

  // Round loop.
  const rounds: ForgeAttempt[] = [];

  // Current code/tests — may be patched by DiagnosePort between rounds.
  let currentOutput: IterativeCodegenOutput | null = null;

  for (let round = 1; round <= maxRounds; round++) {
    // Step 3: FORGE — codegen emits code+tests+schema.
    let output: IterativeCodegenOutput;
    if (currentOutput === null || round === 1) {
      // First round or re-forge: call codegen fresh with retrieval + priorFailures. A reply the writer
      // could not use fails the forge with its named error; any other throw propagates, as before.
      let rawOutput: IterativeCodegenOutput | null | undefined;
      try {
        rawOutput = await codegenPort.generate(gap, retrievedEntries, [...priorFailures]);
      } catch (error) {
        if (error instanceof ForgeCodegenUnparseableError) return { applied: false, rounds, abandonedReason: "codegen-unparseable", error };
        throw error;
      }
      if (rawOutput === null || rawOutput === undefined) return { applied: false, rounds: [], abandonedReason: "no-codegen" };
      output = rawOutput;
    } else {
      output = currentOutput;
    }
    // CREATOR-lint gate (pure, deterministic). A failure is a hard block: we can't iterate past a structural lint.
    const lintResult = runCreatorLint(output, gap);
    if (!lintResult.ok) return { applied: false, rounds, abandonedReason: "no-codegen" };
    // TEST GATE: with no test to run, or none that could fail, nothing would test the code (an empty suite passes
    // vacuously), so the forge fails (ForgeNoTestsError) before any code runs, whichever writer or diagnosis produced the round.
    const noTests = !Array.isArray(output.tests) || output.tests.length === 0;
    if (noTests || testsCannotFail(output.tests, output.inputSchema)) {
      const error = new ForgeNoTestsError(gap.capability, noTests ? (round === 1 ? "reply" : "diagnosis") : "cannot-fail", round);
      return { applied: false, rounds, abandonedReason: "no-tests", error };
    }

    // Step 4: VERIFY — run sandboxValidator with fresh state per round (ToolMaker-style reset).
    // The sandbox is passed injected; the validator owns the fresh-state semantics.
    // We wrap the validator to ensure it gets a fresh call each round (the sandbox object
    // is the same reference, but the validator is stateless — it is a pure function).
    const sandboxResult = await sandboxValidator(
      // Build a minimal ToolSynthesisProposal-compatible shape to pass to the validator.
      // We pass the full code and tests via the implementationRef + metadata channel.
      {
        protocol: "omega-tool-forge/v0" as const,
        status: "proposed" as const,
        gap,
        // CAPPED to 64 chars: an unbounded name from a long capability string is rejected by provider
        // tool-name limits (Anthropic: 400 if > 128), which fails the entire turn's request.
        proposedName: normaliseForgedToolName(gap.capability) ?? "forged_tool", // the forge's one name rule
        proposedDescription: `Synthesized tool for capability: ${gap.capability}. Reason: ${gap.reason}`,
        proposedInputSchema: {
          type: "object" as const,
          properties: output.inputSchema
        },
        implementationRef: `forge-loop:round-${round}:${gap.capability}`,
        verified: false as const,
        applied: false as const,
        requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"] as const,
        metadata: {
          code: output.code,
          tests: output.tests as unknown as JsonValue,
          round,
          // TIER-3: thread the runtime spec so a sandbox-aware validator can branch (absent ⇒ pure path).
          ...(output.runtime !== undefined ? { runtime: output.runtime } : {}),
          ...(output.language !== undefined ? { language: output.language } : {}),
          ...(output.deps !== undefined ? { deps: output.deps as unknown as JsonValue } : {})
        }
      },
      sandbox
    );

    const failedTests = extractFailedTests(sandboxResult, output.tests);
    const verdict = sandboxResult.ok && failedTests.length === 0 ? "pass" : "fail";

    const attempt: ForgeAttempt = {
      round,
      implementationRef: `forge-loop:round-${round}:${gap.capability}`,
      code: output.code,
      tests: output.tests,
      sandboxResult,
      failedTests,
      verdict
    };

    if (verdict === "pass") {
      // Step 5: GATE — delegate to extendToolsetForGap (the proven AND-gate).
      // We supply a validator that returns the already-computed pass (so the AND-gate
      // runs unchanged: sandbox-pass AND verifyOmegaSkillArtifact).
      const alreadyPassedResult: SandboxValidationResult = { ok: true };
      const passThroughValidator: SandboxToolValidator = () => alreadyPassedResult;

      const receipt = await extendToolsetForGap(gap, {
        registry,
        sandbox,
        validateInSandbox: passThroughValidator,
        artifact,
        verification: {
          requireSignature: requireSignedArtifact,
          ...verification
        },
        toolFactory,
        ...(forgeCodegenPort !== undefined ? { codegenPort: forgeCodegenPort } : {}),
        metadata: {
          forgeLoopProtocol: OMEGA_TOOL_FORGE_LOOP_PROTOCOL,
          round,
          code: output.code,
          // Thread the codegen's input schema so the adopted tool advertises its REAL arg shape to the
          // model (an empty schema makes the model guess the args and miss on the first call).
          inputSchema: output.inputSchema,
          // TIER-3: thread the runtime spec to the toolFactory so the ADOPTED tool's execute runs in the
          // sandbox (not in-process) — miss this and the adopted tool would lose its runtime.
          ...(output.runtime !== undefined ? { runtime: output.runtime } : {}),
          ...(output.language !== undefined ? { language: output.language } : {}),
          ...(output.deps !== undefined ? { deps: output.deps as unknown as JsonValue } : {})
        }
      });

      const finalAttempt: ForgeAttempt = { ...attempt };
      const allRounds = [...rounds, finalAttempt];

      if (!receipt.applied) {
        // AND-gate blocked (signature or registration).
        const gate = receipt.blockedGate === "signature" ? "signature" : "registration";
        return {
          applied: false,
          rounds: allRounds,
          receipt,
          abandonedReason: gate,
          blockedGate: gate
        };
      }

      // Step 7: LIBRARY — append the winning skill (lineage-parented).
      // `receipt.registeredName` is always present when `receipt.applied === true`
      // (the ToolSelfExtensionReceipt sets it in the apply branch). We use the non-null
      // assertion here; if absent we fall back to the gap capability name.
      const registeredName: string = receipt.registeredName ?? gap.capability;
      const libraryKey = `${registeredName}:${getId()}`;

      await skillLibrary.append({
        libraryKey,
        toolName: registeredName,
        description: output.description,
        implementationRef: `forge-loop:round-${round}:${gap.capability}`,
        inputSchema: output.inputSchema,
        ...(lineageParentKey !== undefined ? { lineageParentKey } : {}),
        createdAtRef: String(getClock())
      });

      return {
        applied: true,
        rounds: allRounds,
        receipt,
        registeredName,
        libraryKey,
        // `rollback` is optional on ForgeLoopResult; omit when undefined to satisfy
        // exactOptionalPropertyTypes (cannot assign `undefined` to an optional field).
        ...(receipt.rollback !== undefined ? { rollback: receipt.rollback } : {})
      };
    }

    // Verdict is 'fail'. Record the attempt (without diagnosis yet).
    // If this is the last round, abandon.
    if (round === maxRounds) {
      rounds.push(attempt);
      return {
        applied: false,
        rounds,
        abandonedReason: "max-rounds"
      };
    }

    // Step 4 (continued): DiagnosePort patch — explain-then-patch for the next round.
    const diagnosis = await diagnosePort(attempt);

    const attemptWithDiagnosis: ForgeAttempt = {
      ...attempt,
      diagnosis: {
        kind: diagnosis.kind,
        stderr: sandboxResult.reason ?? "",
        explanation: diagnosis.explanation
      }
    };
    rounds.push(attemptWithDiagnosis);

    // Accumulate failure context for the next codegen call.
    priorFailures.push(
      `round ${round}: ${diagnosis.kind}: ${diagnosis.explanation} (tests: ${failedTests.join(", ")})`
    );

    // Update current output with the patch for the next round. TIER-3: carry the runtime spec forward —
    // without it a sandbox forge that fails round 1 would be re-proposed as PURE on round 2 (its patched
    // python/node body would hit the JS path and fail). The diagnose port patches code/tests, not runtime.
    currentOutput = {
      code: diagnosis.patchedCode,
      description: output.description,
      tests: diagnosis.patchedTests ?? output.tests,
      inputSchema: output.inputSchema,
      ...(output.runtime !== undefined ? { runtime: output.runtime } : {}),
      ...(output.language !== undefined ? { language: output.language } : {}),
      ...(output.deps !== undefined ? { deps: output.deps } : {})
    };
  }

  // Should not be reachable (loop exits via return in all branches).
  return {
    applied: false,
    rounds,
    abandonedReason: "max-rounds"
  };
}

/**
 * True when a round's tests cannot fail (`ForgeNoTestsError` source `cannot-fail`): every test is a `matches`
 * with an empty `expected` (it passes whenever the tool returns), or every test is a `throws` and the input
 * schema's properties map is empty (it passes whenever the tool throws, and the admission probe is skipped).
 * A suite with any other test can fail, and runs as before.
 */
function testsCannotFail(tests: readonly ForgedTest[], inputSchema: JsonObject | undefined): boolean {
  if (tests.every((test) => test.assertion === "matches" && test.expected === "")) return true;
  return Object.keys(inputSchema ?? {}).length === 0 && tests.every((test) => test.assertion === "throws");
}
// the forge's one tool-name rule. At the end so that no line above it moves (the docs cite this file by line number).
import { normaliseForgedToolName } from "./forge-tool-name.js";
