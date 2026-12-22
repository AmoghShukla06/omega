/**
 * What a one-shot chat says when deep verification (`--verify-tree deep`, `--contract-verifier on`) still fails after its
 * repair rounds. The counterexamples are the checking model's words, so they are cleaned before they are shown.
 */
import type { RunOutput } from "@omega/core";
import { ownField } from "../own-fields.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import { isRecord } from "./tui/red-green-shell.js";

const MAX_SHOWN = 3;
const MAX_CHARS = 400;

/** The failure as printed text, or `undefined` when the last check passed, gave no judgement or did not run. */
export function contractVerificationFailure(run: Pick<RunOutput, "metadata">): string | undefined {
  const report = ownField(run.metadata, "contractVerification");
  if (!isRecord(report) || ownField(report, "verdict") !== "failed") return undefined;
  const listed = ownField(report, "counterexamples");
  const found = (Array.isArray(listed) ? listed : []).filter(
    (item): item is string => typeof item === "string",
  );
  return [
    "  Deep verification failed: the work does not meet the request.",
    ...found.slice(0, MAX_SHOWN).map((item) => `    - ${safeTuiDetailText(item, MAX_CHARS)}`),
    ...(found.length > MAX_SHOWN ? [`    - and ${found.length - MAX_SHOWN} more`] : []),
    ...(ownField(report, "workedSinceCheck") === true
      ? ["  The model kept working after this check, and the result was not checked again."]
      : []),
  ].join("\n");
}
