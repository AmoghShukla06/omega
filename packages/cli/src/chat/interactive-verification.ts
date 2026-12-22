/**
 * The INTERACTIVE posture of the chat's adversarial verifier — one concern: when a local chat turn is
 * checked, how many repairs it may cost, and how an unconfirmed answer reads.
 *
 * Measured on gpt-6-luna: the verifier ran on every turn,
 * re-drove a one-line fix up to 3 times (5 verifier calls, 34 s), and on exhaustion ended the turn
 * with "Message failed: Adversarial verification rejected the final solution after 3 repair retries"
 * — after the file edit had already been written. The release posture (`alpha-parity-v1`: no
 * verified pass, no answer) is right for a benchmark; it is wrong for a person watching the work.
 *
 * The interactive policy:
 *  1. Verify only a run that CLAIMS EFFECTS — one that dispatched a tool which changes state or runs
 *     a command. A read-only answer is never sent to the skeptic, nor is a conversational one —
 *     except an effectful run carrying red→green evidence (rule 4), which has a contract to check.
 *  2. At most {@link CHAT_VERIFY_RETRIES_DEFAULT} repair re-drive, configurable through
 *     {@link CHAT_VERIFY_RETRIES_ENV} (0 = check once, never re-drive).
 *  3. On exhaustion the answer is DELIVERED with one visible caveat line, not failed: a `refuted`
 *     receipt when the skeptic objected to it, an `abstained` one carrying `retries` when its last
 *     check made no judgement (the skeptic's model call failed). Nothing is reported as verified.
 *  4. Where the surface supplies a turn review (the TUI, never a benchmark assembly), the skeptic's
 *     prompt carries the turn's reproducer commands and the workspace diff since the turn began,
 *     with an explicit test-tampering checklist. A turn whose reproducer failed before its first
 *     edit and passes after its last (red→green, read from command lines — a speed heuristic, not
 *     proof) gets exactly ONE skeptic pass and no repair round: an objection becomes the rule-3
 *     caveat on the delivered answer, and a skeptic call that FAILS is an abstention, never a
 *     judgement. The TUI waives its fresh-context critic only when the receipt says the skeptic
 *     judged the run ({@link chatSkepticJudgedRun}). A turn without that evidence keeps rule 2's
 *     budget. `OMEGA_CHAT_COMPLETION_AUDIT=always` withdraws the evidence (completion-audit-posture.ts).
 * Bench, managed and `--json` postures do not use this module and are unchanged.
 */
import type { AdversarialVerifyToolCall, AdversarialVerifyTurnEvidence, RunInput, RunOutput } from "@omega/core";
import { ownField } from "../own-fields.js"; import { safeTuiDetailText } from "./tui/error-safety.js";

export const CHAT_VERIFY_RETRIES_ENV = "OMEGA_CHAT_VERIFY_RETRIES";
/** One repair: enough to fix a concrete flaw the skeptic names, never a multi-minute argument. */
export const CHAT_VERIFY_RETRIES_DEFAULT = 1;
/** The release posture's own ceiling; an operator may restore it, never exceed it. */
export const CHAT_VERIFY_RETRIES_MAX = 3;
/** Declared in the controller manifest so the eligibility rule is part of the fingerprint. */
export const CHAT_VERIFY_ELIGIBILITY_POLICY_ID = "effectful-tool-calls/v1";
/**
 * Declared instead when the surface supplies its turn review (rule 4): the same eligibility, plus the
 * turn's record and diff in the skeptic's prompt, and no repair round on a red→green turn.
 */
export const CHAT_VERIFY_TURN_REVIEW_POLICY_ID = "effectful-tool-calls+turn-review+red-green-single-pass/v2";

/**
 * Executed evidence the interactive surface's own turn already holds (tui/red-green-evidence.ts):
 * a test-like command that failed before the turn's first workspace edit passes after its last.
 * A speed heuristic read from command lines, never a verdict: it spares the turn the completion
 * gates, the fresh-context critic and the skeptic's repair round — never the skeptic itself.
 */
export interface ChatTurnCompletionEvidence {
  readonly kind: "red-green";
  readonly failingCommand: string;
  readonly passingCommand: string;
}

/** The turn's reproducer as the surface recorded it, whether or not its red→green still holds. */
export interface ChatTurnReproducer {
  readonly failingCommand: string;
  /** A covering run that passed after the last edit; absent when none did. */
  readonly passingCommand?: string;
  /** Why red→green was withdrawn for the turn (a touched test, config or script), if it was. */
  readonly withdrawn?: string;
}

/** What the interactive surface tells the skeptic about its own foreground turn. */
export interface ChatTurnReview {
  /** Red→green that HOLDS under the proportional audit: one skeptic pass, an objection is a caveat. */
  readonly evidence?: ChatTurnCompletionEvidence;
  readonly reproducer?: ChatTurnReproducer;
  /** The workspace diff, bounded and redacted (tui/workspace-diff.ts). */
  readonly workspaceDiff?: string;
}

/**
 * The run being verified, as the runtime received it. The RunInput OBJECT is the run's identity: a
 * delegated society member or elastic lane on the same runtime can share the foreground turn's abort
 * signal, but never its RunInput.
 */
export interface ChatTurnCompletionEvidenceRun {
  readonly input: RunInput;
  /** The signal the runtime resolved for the run (`input.signal ?? options.signal`). */
  readonly signal: AbortSignal | undefined;
}

/**
 * Asked once per verification of an effectful run, with the verified run's identity, so a surface
 * answers only for the runs ITS foreground turn dispatched — never a member or lane run that merely
 * shares its signal.
 */
export type ChatTurnReviewSource = (
  run: ChatTurnCompletionEvidenceRun | undefined,
) => ChatTurnReview | undefined | Promise<ChatTurnReview | undefined>;

/**
 * The TUI's review source, scoped to its own foreground turn: the turn's record and diff are answered
 * ONLY for a run whose RunInput the turn itself dispatched. A delegated member, an elastic lane or a
 * nested run on the same runtime can share the turn's abort signal — and can be verified while the
 * turn's evidence still holds (a member run inside a tool call after the green) — but it is verified
 * as before, with its repair budget. The review is not even computed for such a run.
 */
export function foregroundTurnReview(
  run: ChatTurnCompletionEvidenceRun | undefined,
  foregroundRunInputs: { has(input: RunInput): boolean },
  review: () => ChatTurnReview | undefined | Promise<ChatTurnReview | undefined>,
): ChatTurnReview | undefined | Promise<ChatTurnReview | undefined> {
  return run !== undefined && foregroundRunInputs.has(run.input) ? review() : undefined;
}

const TURN_COMMAND_MAX_CHARS = 240;

/**
 * Core's typed turn evidence for the skeptic prompt. The commands are model-written, so they are
 * redacted and collapsed like every other terminal detail; the diff arrives already redacted.
 */
export function chatTurnReviewEvidence(review: ChatTurnReview): AdversarialVerifyTurnEvidence {
  const reproducer: ChatTurnReproducer | undefined = review.evidence !== undefined
    ? { failingCommand: review.evidence.failingCommand, passingCommand: review.evidence.passingCommand }
    : review.reproducer;
  return {
    ...(reproducer !== undefined
      ? {
          redGreen: {
            failingCommand: safeTuiDetailText(reproducer.failingCommand, TURN_COMMAND_MAX_CHARS),
            ...(reproducer.passingCommand !== undefined
              ? { passingCommand: safeTuiDetailText(reproducer.passingCommand, TURN_COMMAND_MAX_CHARS) }
              : {}),
            ...(review.evidence === undefined && reproducer.withdrawn !== undefined ? { withdrawn: reproducer.withdrawn } : {}),
          },
        }
      : {}),
    ...(review.workspaceDiff !== undefined ? { workspaceDiff: review.workspaceDiff } : {}),
  };
}

/**
 * Tools declared `readOnly: false` ONLY because they keep a runtime-owned cache: `web_fetch` saves
 * each response as a content-addressed artifact ("the network operation is observational, but the
 * durable artifact is a visible workspace write", core `web-research.ts`). Reading a web page is not
 * a claimed effect, so a research answer built from these stays unverified like any read-only answer.
 */
export const OBSERVATIONAL_CACHE_WRITE_TOOLS: ReadonlySet<string> = new Set(["web_fetch", "web_fetch_many"]);

/**
 * `OMEGA_CHAT_VERIFY_RETRIES`: the interactive repair budget. Absent ⇒ {@link CHAT_VERIFY_RETRIES_DEFAULT}.
 * A present-but-unusable value is REFUSED rather than silently replaced — the same rule as
 * `--max-turns`: substituting a budget the operator did not ask for is how a knob comes to lie.
 */
export function resolveChatVerifyRetries(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[CHAT_VERIFY_RETRIES_ENV];
  if (raw === undefined || raw.trim().length === 0) return CHAT_VERIFY_RETRIES_DEFAULT;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > CHAT_VERIFY_RETRIES_MAX) {
    throw new Error(
      `${CHAT_VERIFY_RETRIES_ENV} needs a whole number of repair retries from 0 to ${CHAT_VERIFY_RETRIES_MAX} ` +
        `(got ${JSON.stringify(raw)}).`
    );
  }
  return parsed;
}

/**
 * True when the run dispatched at least one tool that changes state or runs a command — the only
 * runs whose final answer claims an effect a skeptic can check. `undefined` means the runtime gave no
 * activity record, which is unknown rather than empty, so it verifies (fail-safe toward checking).
 */
export function chatRunClaimsEffects(
  toolCalls: readonly AdversarialVerifyToolCall[] | undefined,
  approvalRejections?: readonly { readonly toolName: string; readonly toolCallId: string }[],
): boolean {
  if (toolCalls === undefined) return true;
  const effects = toolCalls.filter((call) => !call.readOnly && !OBSERVATIONAL_CACHE_WRITE_TOOLS.has(call.name));
  if (effects.length === 0) return false;
  // ok:false alone proves nothing: a shell can fail after changing files. Only the runtime's
  // host approval-rejection census proves that execution was refused before an effect.
  if (effects.some((call) => call.ok !== false) || approvalRejections === undefined) return true;
  const attemptedByName = new Map<string, number>();
  const rejectedByName = new Map<string, number>();
  for (const call of effects) attemptedByName.set(call.name, (attemptedByName.get(call.name) ?? 0) + 1);
  for (const rejected of approvalRejections) rejectedByName.set(rejected.toolName, (rejectedByName.get(rejected.toolName) ?? 0) + 1);
  // Core appends both records from the same ordered outcomes (runtime.ts). Compare complete
  // per-tool counts, not answer prose or call-id membership: providers can reuse call ids.
  // Any mismatch remains uncertain and is checked, including a failed sibling beside a denial.
  return [...attemptedByName].some(([name, count]) => rejectedByName.get(name) !== count);
}

/** Rule 3's caveat for an answer whose skeptic was asked and could not answer, every time. */
const VERIFIER_CALL_FAILED_CAVEAT = "⚠ Not verified: the independent check could not run (its model call failed)";

/**
 * The one short line a surface shows beside an answer the interactive verifier could not confirm,
 * or `undefined` for every other outcome. A `refuted` receipt shows its own claim. An `abstained`
 * one shows {@link VERIFIER_CALL_FAILED_CAVEAT} only when core marked the skeptic as asked and unable
 * to answer (`retries`), never for a skeptic that was not consulted (the echo stub, a read-only or
 * conversational turn). Read narrowly off the run's own receipt so nothing else in
 * `metadata` can produce a caveat, and redacted/collapsed like any other model-written text shown in
 * the terminal.
 */
export function formatVerificationCaveat(output: Pick<RunOutput, "metadata"> | undefined): string | undefined {
  const receipt = adversarialVerificationReceipt(output);
  if (receipt?.status === "abstained") {
    return skepticCouldNotAnswer(receipt) ? VERIFIER_CALL_FAILED_CAVEAT : undefined;
  }
  const claim = receipt?.claim;
  if (receipt?.status !== "refuted" || typeof claim !== "string" || claim.trim().length === 0) return undefined;
  return `⚠ ${safeTuiDetailText(claim)}`;
}

/**
 * The verdict lines a turn shows after its answer, reconciling the independent check's caveat with the fast
 * verify-tree receipt. A refuted or failed independent check is never hidden by a fast PASS: the caveat leads as
 * its own line and a contradicting fast PASS line is not shown beside it (the receipt stays in `/verify status`).
 * A fast WARN/FAIL agrees with the caveat and follows it as detail (finding code, rollbacks). A skipped fast
 * receipt is not a verdict. Empty when there is nothing to say.
 */
export function reconcileTurnVerdict(
  caveat: string | undefined,
  fastVerify: { readonly verdict: string; readonly summaryLine: string } | undefined,
): readonly { readonly kind: "caveat" | "verify"; readonly text: string }[] {
  const fast = fastVerify !== undefined && fastVerify.verdict !== "skipped" ? fastVerify : undefined;
  const lines: { readonly kind: "caveat" | "verify"; readonly text: string }[] = [];
  if (caveat !== undefined) lines.push({ kind: "caveat", text: caveat });
  if (fast !== undefined && !(caveat !== undefined && fast.verdict === "pass")) lines.push({ kind: "verify", text: fast.summaryLine });
  return lines;
}

/**
 * Did the skeptic actually JUDGE this run — accept it (`verified`) or object to it (`refuted`)? Read
 * off the run's own receipt, never inferred. Every other outcome — no receipt (no verifier armed:
 * `--lean`, `--json`), `abstained` (a question-phrased turn without red→green, a refusal, an
 * unavailable or failed skeptic, a withheld judgement), `declined` — means nobody reviewed the
 * run's diff, so red→green alone may not waive the fresh-context critic (tui/turn-progress-guard.ts).
 */
export function chatSkepticJudgedRun(output: Pick<RunOutput, "metadata"> | undefined): boolean {
  const status = adversarialVerificationReceipt(output)?.status;
  return status === "verified" || status === "refuted";
}

/** An `abstained` receipt whose skeptic was asked and gave no judgement (core's `retries` marker). */
function skepticCouldNotAnswer(receipt: Readonly<Record<string, unknown>>): boolean {
  return ownField(receipt, "status") === "abstained" && ownField(receipt, "capability") === "verifier_judgement" && typeof ownField(receipt, "retries") === "number";
}

/**
 * The metadata of an answer a later pass of the same turn took over (the completion audit): the later run's, except that
 * a check which refuted the earlier run, or could not answer for it, is kept while no skeptic was asked about the later
 * one. A pass that only looked, or only spoke, does not settle an open check.
 */
export function continuedVerificationMetadata(
  first: Pick<RunOutput, "metadata">,
  continuation: Pick<RunOutput, "metadata">,
): Pick<RunOutput, "metadata"> {
  const open = adversarialVerificationReceipt(first);
  const later = adversarialVerificationReceipt(continuation);
  if (open === undefined || !(ownField(open, "status") === "refuted" || skepticCouldNotAnswer(open))) return {};
  if (later !== undefined && !(ownField(later, "status") === "abstained" && !skepticCouldNotAnswer(later))) return {};
  return { metadata: { ...continuation.metadata, adversarialVerification: first.metadata!.adversarialVerification! } };
}

function adversarialVerificationReceipt(
  output: Pick<RunOutput, "metadata"> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const receipt = output?.metadata?.adversarialVerification;
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return undefined;
  return receipt as Readonly<Record<string, unknown>>;
}
