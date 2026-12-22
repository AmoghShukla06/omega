import type { ContractVerificationOutcome } from "./contract-verifier.js";
import { redactSecretSpans } from "./runtime-tool-result-screen.js";
import type { JsonObject } from "./types.js";

/** What the last contract check that judged the work said, and how many tool results the run had by then. */
export interface ContractVerificationFinding {
  readonly verdict: "passed" | "failed" | "unjudged";
  readonly counterexamples: readonly string[];
  readonly toolResults: number;
}

const MAX_COUNTEREXAMPLE_CHARS = 600;

/** A check that gave no judgement leaves an earlier failure standing. */
export function contractFindingAfter(
  previous: ContractVerificationFinding | undefined,
  outcome: ContractVerificationOutcome,
  toolResults: number,
): ContractVerificationFinding {
  if (outcome.verdict === "pass") return { verdict: "passed", counterexamples: [], toolResults };
  if (outcome.verdict === "fail" && outcome.counterexamples.length > 0) {
    const counterexamples = outcome.counterexamples.map((text) =>
      redactSecretSpans(text).slice(0, MAX_COUNTEREXAMPLE_CHARS),
    );
    return { verdict: "failed", counterexamples, toolResults };
  }
  return previous?.verdict === "failed"
    ? previous
    : { verdict: "unjudged", counterexamples: [], toolResults };
}

/** Did the model call tools after the check that failed? Its verdict may then be out of date. */
export function workedSinceFailedCheck(
  finding: ContractVerificationFinding | undefined,
  toolResults: number,
): boolean {
  return finding?.verdict === "failed" && toolResults > finding.toolResults;
}

/** `RunOutput.metadata.contractVerification`: absent when no check ran. */
export function contractVerificationMetadata(
  finding: ContractVerificationFinding | undefined,
  toolResults: number,
): { readonly contractVerification?: JsonObject } {
  if (finding === undefined) return {};
  return {
    contractVerification: {
      verdict: finding.verdict,
      ...(finding.verdict === "failed"
        ? {
            counterexamples: [...finding.counterexamples],
            workedSinceCheck: workedSinceFailedCheck(finding, toolResults),
          }
        : {}),
    },
  };
}
