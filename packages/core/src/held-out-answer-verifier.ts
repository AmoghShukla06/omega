/**
 * held-out-answer-verifier.ts — PRODUCER-INDEPENDENT acceptance (the RSI spine).
 *
 * The one law of recursive self-improvement: you cannot raise truth by consulting a measure DOWNSTREAM of the
 * belief. Operationally — the thing that ACCEPTS an output must be INDEPENDENT of the thing that PRODUCED it.
 *
 * {@link ./proof-gate.ts}'s `commandProof` runs a check the PRODUCER authored: strong against vacuity, but the
 * producer still chooses the bar (it can write a check that passes its own wrong answer). This gate closes that
 * gap. It scores the producer's output against a HELD-OUT REFERENCE the producer can neither see nor write —
 * a grader reward written on the host AFTER the solve, a gold answer kept outside the solver's sandbox. The
 * reference is loaded HERE, inside the gate, and is NEVER handed to the producer, so independence is STRUCTURAL,
 * not a promise. (This is the GAIA/QA analog of the held-out Terminal-Bench reward in examples/rsi/framework-rsi.mjs.)
 *
 * It is GRADER-AGNOSTIC: both the comparison ({@link HeldOutScorer}) and the reference ({@link HeldOutSource})
 * are injected. The SAME gate serves Terminal-Bench (held-out numeric reward), GAIA (held-out gold answer +
 * the benchmark's own scorer), and anything else with a withheld certificate. The module encodes NO task and
 * NO benchmark — that satisfies the no-hardcoding law (a per-task probe would fail the next task class).
 *
 * Composition: a {@link heldOutGate} is a {@link Proof}, so it slots into `returnWithProof`, `allProofs`, and
 * `nonVacuousProof` exactly like any other proof — acceptance reads ONLY this gate, never a producer command.
 */

import type { Proof, ProofOutcome } from "./proof-gate.js";

/** A held-out certificate the SOLVER cannot read or write: either a numeric grade or a gold answer. */
export type HeldOutReference =
  | { readonly kind: "reward"; readonly reward: number }
  | { readonly kind: "answer"; readonly gold: string };

/**
 * Loads the held-out reference from a source the PRODUCER cannot reach (a host-side result file, a gold answer
 * outside the sandbox, a remote grader). Async-or-sync. A throw ⇒ the reference is unavailable ⇒ FAIL-CLOSED
 * (an output we cannot independently grade is never accepted as success).
 */
export type HeldOutSource = () => HeldOutReference | Promise<HeldOutReference>;

/** The result of grading an output against the held-out reference. `reward` is continuous (TB reward, or 1/0). */
export interface HeldOutScore {
  readonly pass: boolean;
  readonly reward: number;
  readonly evidence: string;
}

/**
 * Compare a producer OUTPUT to the held-out REFERENCE → a {@link HeldOutScore}. Pure and deterministic; holds
 * NO task knowledge (it normalizes/compares, it does not know the answer). Benchmark-canonical scorers (e.g.
 * GAIA's `question_scorer`) are vendored verbatim and injected here — never re-derived from memory.
 */
export type HeldOutScorer = (output: string, reference: HeldOutReference) => HeldOutScore;

export interface HeldOutGateOptions<T> {
  /** Extract the producer's final answer/output string from its result. */
  readonly outputOf: (result: T) => string;
  /** Where the held-out reference comes from — loaded INSIDE the gate, never exposed to the producer. */
  readonly source: HeldOutSource;
  /** How to compare output to reference (grader-agnostic; injected). */
  readonly scorer: HeldOutScorer;
  /** Max evidence chars retained. Default 1200. */
  readonly maxEvidenceChars?: number;
}

/**
 * Build a {@link Proof} from a held-out reference + a grader-agnostic scorer. Producer-independent by
 * construction: the reference is loaded here (not supplied by the producer), and acceptance is the scorer's
 * verdict against it. Fail-closed: if the reference cannot load or the scorer throws, the output is NOT proven.
 */
export function heldOutGate<T>(options: HeldOutGateOptions<T>): Proof<T> {
  const maxChars = options.maxEvidenceChars ?? 1200;
  return async (result: T): Promise<ProofOutcome> => {
    let reference: HeldOutReference;
    try {
      reference = await options.source();
    } catch (err) {
      return {
        proven: false,
        failure: "missing",
        evidence: `held-out reference could not be loaded — fail-closed (an output we cannot independently grade is not accepted): ${err instanceof Error ? err.message : String(err)}`,
        provenance: { authoredBy: "held-out" },
      };
    }
    const output = options.outputOf(result);
    let score: HeldOutScore;
    try {
      score = options.scorer(output, reference);
    } catch (err) {
      return {
        proven: false,
        failure: "error",
        evidence: `held-out scorer failed to run — fail-closed: ${err instanceof Error ? err.message : String(err)}`,
        provenance: { authoredBy: "held-out" },
      };
    }
    const evidence = score.evidence.slice(0, maxChars);
    // A scored mismatch is a legitimate "not proven" with no ProofFailureKind (the failure IS the wrong answer,
    // detailed in evidence); load/scorer faults above carry the structured kind.
    return {
      proven: score.pass,
      evidence,
      provenance: { authoredBy: "held-out" },
    };
  };
}

/** TB-style: a held-out numeric REWARD; pass iff reward ≥ threshold (default 1 = a full held-out grader pass). */
export function rewardThresholdScorer(threshold = 1): HeldOutScorer {
  return (_output, reference) => {
    if (reference.kind !== "reward") {
      return { pass: false, reward: 0, evidence: `reward scorer needs a "reward" reference, got "${reference.kind}"` };
    }
    const pass = reference.reward >= threshold;
    return { pass, reward: reference.reward, evidence: `held-out reward ${reference.reward} ${pass ? "≥" : "<"} threshold ${threshold}` };
  };
}

/**
 * GENERAL normalized exact-match for short answers (GAIA/QA-shaped). This is a SENSIBLE DEFAULT, not a
 * benchmark-canonical scorer — vendor those (e.g. GAIA `question_scorer`) verbatim and inject them instead.
 * Default normalization: trim, collapse internal whitespace, case-fold, strip surrounding punctuation.
 */
export function normalizedExactMatchScorer(options?: { readonly normalize?: (s: string) => string }): HeldOutScorer {
  const norm = options?.normalize ?? defaultNormalize;
  return (output, reference) => {
    if (reference.kind !== "answer") {
      return { pass: false, reward: 0, evidence: `exact-match scorer needs an "answer" reference, got "${reference.kind}"` };
    }
    const a = norm(output);
    const g = norm(reference.gold);
    const pass = a === g;
    return { pass, reward: pass ? 1 : 0, evidence: `normalized output ${JSON.stringify(a)} ${pass ? "==" : "!="} gold ${JSON.stringify(g)}` };
  };
}

/** The default normalization used by {@link normalizedExactMatchScorer}. Deterministic; injectable per-benchmark. */
export function defaultNormalize(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s"'`.,;:!?()[\]{}]+|(?<![\s"'`.,;:!?()[\]{}])[\s"'`.,;:!?()[\]{}]+$/g, "");
}

/**
 * Parse a Terminal-Bench host-side `result.json` into a held-out reward reference (the framework-rsi.mjs path:
 * `verifier_result.rewards.reward`). Pure — the FILE READ is the caller's (host-side, outside the sandbox), so
 * core stays fs-free and the reference stays producer-inaccessible.
 */
export function rewardFromResultJson(resultJsonText: string): HeldOutReference {
  const parsed: unknown = JSON.parse(resultJsonText);
  const reward = (parsed as { verifier_result?: { rewards?: { reward?: unknown } } })?.verifier_result?.rewards?.reward;
  return { kind: "reward", reward: typeof reward === "number" ? reward : 0 };
}

/**
 * Producer-independence is a PROPERTY TO PROVE, not assert. Throws if a held-out reference path sits inside the
 * solver's sandbox/workspace (where the producer could read or overwrite it). Call this in the harness before a
 * run; the milestone rests on it, so it ships with an executed test.
 */
export function assertReferenceIsolated(referencePath: string, solverSandboxRoot: string): void {
  const ref = normalizeFsPath(referencePath);
  const root = normalizeFsPath(solverSandboxRoot).replace(/\/?$/, "/");
  if (ref === root.slice(0, -1) || ref.startsWith(root)) {
    throw new Error(
      `held-out reference is NOT isolated: "${referencePath}" is inside the solver sandbox "${solverSandboxRoot}" — ` +
        `the producer could read or overwrite the answer key (producer-independence violated).`,
    );
  }
}

function normalizeFsPath(p: string): string {
  // Collapse "//", strip trailing slash, resolve a single level of "/./" — enough for a containment check without fs.
  return p.replace(/\/{2,}/g, "/").replace(/\/\.\//g, "/").replace(/\/+$/g, "");
}
