import { CLASSIFIED_TURN_FAILURE_HEADLINES } from "./auth-error-hint.js";
import { HOST_REJECTED_ANSWER_HEADLINE, SCRIPT_DECLINED_ANSWER_HEADLINE, TOOL_LOOP_NO_ANSWER_HEADLINE } from "./tui/turn-failure-disposition.js";
import { PROVIDER_RECOVERY_FAILURE_HEADLINE } from "./tui/provider-recovery-copy.js";
import {
  SANDBOX_TURN_HEADLINE,
  UNKNOWN_MODEL_TURN_HEADLINE,
  VERIFICATION_EXHAUSTED_HEADLINE_RE,
  verificationExhaustedHeadline,
  type VerificationExhaustedHeadline,
} from "./tui/turn-error-copy.js";

/**
 * Closed set of turn-failure first lines with no raw provider/tool text. The only template is
 * verification exhaustion: an anchored digit-only count, with the producer's exact grammar.
 * Kept outside the notification policy so other surfaces can explicitly opt in to the same set.
 */
export const TURN_FAILURE_HEADLINES = Object.freeze({
  ...CLASSIFIED_TURN_FAILURE_HEADLINES,
  hostRefusal: HOST_REJECTED_ANSWER_HEADLINE,
  scriptDeclined: SCRIPT_DECLINED_ANSWER_HEADLINE,
  toolLoopNoAnswer: TOOL_LOOP_NO_ANSWER_HEADLINE,
  unknownModel: UNKNOWN_MODEL_TURN_HEADLINE,
  sandbox: SANDBOX_TURN_HEADLINE,
  providerRecovery: PROVIDER_RECOVERY_FAILURE_HEADLINE,
  verificationExhausted: VERIFICATION_EXHAUSTED_HEADLINE_RE,
} as const);

export type TurnFailureHeadline =
  | Exclude<(typeof TURN_FAILURE_HEADLINES)[keyof typeof TURN_FAILURE_HEADLINES], RegExp>
  | VerificationExhaustedHeadline;

/** Exact first-line membership only. A suffix, details line, or arbitrary raw cause is not trusted. */
export function knownTurnFailureHeadline(firstLine: string): TurnFailureHeadline | undefined {
  for (const headline of Object.values(TURN_FAILURE_HEADLINES)) {
    if (typeof headline === "string" && headline === firstLine) return headline;
  }
  const match = TURN_FAILURE_HEADLINES.verificationExhausted.exec(firstLine);
  if (match?.[1] !== undefined) {
    const headline = verificationExhaustedHeadline(match[1]);
    if (headline === firstLine) return headline;
  }
  return undefined;
}
