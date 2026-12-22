// The decision card, inline in the story where the turn stopped (STUDIO-10X §6.8). One frame for three kinds: a tool
// call that needs approval (its arguments as an editable form, each change marked "edited"; Approve sends the edited
// arguments), an approval step (what is being approved: the output of the step before the gate), and a wait for an
// answer (its typed form). "What led here" quotes the output of the step before, as recorded. Approve is the one
// filled button; Reject needs a reason, sent to the agent. Keys: `a` approves (not on a destructive tool's card: the
// card takes focus right after a send, so a typed word must never approve one; item 438), `r` goes to the reason and Enter there
// rejects, ⌘↵ sends a typed answer, Esc in a field returns to the card. Once decided the card folds to one line, "✓ Approved by you · write_file · 14:02 · path edited"; a decision
// made in another tab or through the API while this card was open says so. There is no separate decision panel, so a
// stale one cannot stay open after the turn moves on. A decision withdrawn when its turn stopped says "Nothing to decide"
// while the turn is stopped, and reads as history once the turn went on (it may have asked again, just below). Reject with
// no reason puts the cursor in the Reason field, on every kind of card (the tool card's form is lane U3's). While the
// entry's file does not load, omega dev refuses an approval's or a wait's decision (it goes on through the entry's code):
// that card keeps its question and what led here, and in place of its form and keys one quiet line says its buttons come
// back as soon as the file loads, in the cause card's words. A tool call's card is unchanged then: its decision goes to
// the attempt that waits for it, which omega dev still delivers.

import { sendKeyLabels } from "../app/platform-keys.js";
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactElement, type SyntheticEvent } from "react";
import { isStudioInterruptedStep, type StudioGraphDocument, type StudioInterrupt, type StudioInterruptResolution, type StudioRunView } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { typingIn } from "../input/send-focus.js";
import type { RunPhase } from "../run/status.js";
import { seconds } from "../story/run-line.js";
import { AnswerView } from "../story/AnswerView.js";
import { answerFromRawText, graphRejectionWords, isLangGraphWait } from "./answer-schema.js";
import { useLangGraphEntry } from "./langgraph-entry.js";
import { actorWords, childStepName, decisionBackWords, decisionTitle, handoffWords, isHandoffGate, stepReason, toolInterruptAsk, toolReason } from "./decision-words.js";
import { rejectedGate } from "../run/status.js";
import { ApprovalForm, ToolDecisionForm, WaitForm, waitCommandFor, offersReviewDecision } from "./DecisionForms.js";
import { COMMAND_SENT_WORDS } from "./command-input.js";
import { openStudioDrawer } from "./drawer-events.js";
import { ledHere, ledStepNumber } from "./led-here.js";
import { decidedHere } from "./decided-here.js";
import { useDecide } from "./useDecide.js";
import { clearDrafts, useDraftWords } from "./kept-drafts.js";
import { useWaiting } from "../changes/ProjectProvider.js";
import { refusedReason } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { DecisionRefusal, refusedLineId } from "./decision-refused.js";
import { approvalInputSchemaOf } from "./approval-edit.js";
import { splitUnenforcedGuardrails } from "./unenforced-guardrails.js";
import { UnenforcedGuardrailNotes } from "./UnenforcedGuardrailNotes.js";
import "./interrupts.css";

export interface DecisionCardProps {
  readonly interrupt: StudioInterrupt;
  /** Who asks: the step's name ("Write the reply"). */
  readonly asker: string;
  readonly view: StudioRunView | undefined;
  /** A node's name in words, for "What led here". */
  readonly title: (nodeId: string) => string;
  readonly onDecided: () => void;
  /** Selects a node on the map (the "step 2" link). */
  readonly onSelectNode: (nodeId: string) => void;
  /** The run record (the audit drawer) can open here now: its link is shown only then (calm rule 5). */
  readonly canOpenRecord: boolean;
  /** The turn's status now (a withdrawn decision reads as history once the turn went on). */
  readonly turnStatus?: RunPhase;
  /** The same step asked again later in this turn. */
  readonly askedAgain?: boolean;
  /** Whether the card may take focus as it appears: the story says no while the reader is scrolled away from its end. */
  readonly mayTakeFocus?: (() => boolean) | undefined;
  /**
   * The file that does not load (the one the cause card names), while the entry's file does not load: an approval's or a
   * wait's card then offers no Approve, Reject or Send answer, and says they come back as soon as it loads. A tool call's
   * card ignores it.
   */
  readonly blockedFile?: string | undefined;
  /** The entry's graph: a LangGraph bridge entry's wait offers the Command (goto and update) beside its answer. */
  readonly graph?: StudioGraphDocument | undefined;
}

const ASKS = { tool: "wants to run a tool", approval: "needs your approval", wait: "needs an answer", breakpoint: "paused here" } as const;
/** What the card asks, to a caller whose list refuses deciding: nothing is asked of him. */
const ASKS_REFUSED = { ...ASKS, approval: "needs approval" } as const;

/**
 * What the card's header says the asker wants, fit to the decisions it offers: a tool call by its tool's name, an
 * approval that takes Reject alone as a reject-only gate (it does not ask for an approval it cannot take).
 */
export function askWords(interrupt: StudioInterrupt, canApprove: boolean, canReject: boolean): string {
  if (interrupt.kind === "tool" && interrupt.tool?.toolName !== undefined) return `wants to run ${interrupt.tool.toolName}`;
  if (interrupt.kind === "approval" && !canApprove && canReject) return "is a reject-only gate";
  return ASKS[interrupt.kind];
}

/** The agent a handoff gate passes from: the graph's handoff edge's source, else the step that ran before the gate. */
function handoffSource(graph: StudioGraphDocument | undefined, interrupt: StudioInterrupt, led: { readonly nodeId: string } | undefined): string | undefined {
  const edgeId = interrupt.key.slice("handoff:".length);
  const edge = graph?.edges?.find((item) => item.id === edgeId || item.localId === edgeId);
  return edge?.source ?? led?.nodeId;
}
const WORD = { approve: "Approved", reject: "Rejected", answer: "Answered", continue: "Continued", respond: "Declined with an instruction" } as const;

const clock = (iso: string) => {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
};

/** How many characters of a sent answer the answered card keeps. */
const ANSWER_CHARS = 80;

/** Credential shapes an echoed answer masks (API keys, cloud access keys, bearer and GitHub/Slack tokens, JWTs). */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]*/g
];

/**
 * Whether a field name holds a credential, by the rule the core's secret redaction uses (packages/core/src/secret-redaction.ts
 * isSensitiveSecretFieldName, with the header names of sensitive-field-names.ts): its letters and digits contain secret,
 * password, passphrase, token, apikey or credentialvalue, or are credentials, authorization or cookie, or end in a key
 * material name (privatekey, signingkey, encryptionkey, accesskey and the like); a name written with letters, digits, dots,
 * dashes, underscores and spaces only that ends in ref or refs points at a secret and stays (a name such as secret(ref) does not).
 * studio-ui does not import @omega/core, so the rule is repeated here.
 */
function isSensitiveKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (/^[A-Za-z0-9._\s-]*refs?$/i.test(key)) return false;
  return /secret|password|passphrase|passwd|token|apikey|credentialvalue|authorization|cookie/.test(name) || name === "credentials"
    || /(?:private|signing|encryption|decryption|access|session|master|hmac)keys?(?:pem|der|hex|b64|base64|bytes|jwk|value|data|material)?$/.test(name);
}

/** A JSON answer with the scalar value of every sensitive key, at any depth, as [redacted]; containers are walked. */
function maskSensitiveKeys(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => maskSensitiveKeys(item));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, item]) => [name, maskSensitiveKeys(item, name)]));
  }
  return key !== undefined && isSensitiveKey(key) && value !== null && value !== undefined ? "[redacted]" : value;
}

/**
 * The word after a credential's name in typed text ("password: hunter2", "api_key=abc", "the token is t0k", "Authorization:
 * Basic dXN…", "secret s3cr3t"): the name and an auth scheme stay, the value is masked. A plural followed by a space only
 * ("500 tokens per call") is left as typed.
 */
const AFTER_SENSITIVE_WORD = /([A-Za-z0-9_-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|authorization|credentials?|cookie)[A-Za-z0-9_-]*)(\s*[:=]\s*|\s+(?:is\s+|was\s+)?)((?:Basic|Bearer|Token|Digest)\s+)?("[^"]*"|'[^']*'|[^\s,;"'}\]]+)/gi;

/**
 * Typed text on one line (its runs of white space as one space), masked as [redacted] by credential shape and by the word
 * it follows: the rule a sent answer's echo and a withdrawn question's unsent draft share, so neither shows a key in the clear.
 */
function maskedText(text: string): string {
  return CREDENTIAL_SHAPES.reduce((value, shape) => value.replace(shape, "[redacted]"), text.replace(/\s+/g, " ").trim())
    .replace(AFTER_SENSITIVE_WORD, (whole, name: string, gap: string, scheme: string | undefined, value: string) =>
      // A plural before a space is prose ("500 tokens per call"), not a name and its value.
      value.startsWith("[redacted]") || (/^\s+$/.test(gap) && /s$/i.test(name)) ? whole : `${name}${gap}${scheme ?? ""}[redacted]`);
}

/** An answer's masked text, uncut: a string as it is, any other value as JSON masked by key, both by maskedText; nothing for none. */
function answerText(answer: unknown): string | undefined {
  if (answer === null || answer === undefined) return undefined;
  const text = typeof answer === "string" ? answer : JSON.stringify(maskSensitiveKeys(answer));
  return text === undefined || text.trim() === "" ? undefined : maskedText(text);
}

/**
 * An unsent draft as answerText shows it once sent: typed JSON (an object or a list, as a raw answer box sends it, see
 * answerFromRawText) masked by key too, any other draft as the text typed.
 */
function draftText(draft: string): string {
  const parsed = answerFromRawText(draft);
  const value = parsed.ok && typeof parsed.value === "object" && parsed.value !== null ? parsed.value : draft;
  return answerText(value) ?? maskedText(draft);
}

/**
 * A sent answer, quoted: a string as it is, any other value as JSON, masked as [redacted] by the key a value sits under and
 * by maskedText, cut to ANSWER_CHARS characters (whole characters, not halves of one); nothing for no answer.
 */
function answerWords(answer: unknown): string | undefined {
  const flat = answerText(answer);
  if (flat === undefined) return undefined;
  const characters = Array.from(flat);
  return `“${characters.length > ANSWER_CHARS ? `${characters.slice(0, ANSWER_CHARS - 1).join("").trimEnd()}…` : flat}”`;
}

/** "✓ Approved by you · write_file · 14:02 · path edited", from the decision's own record; an answer adds what was sent ("· “yes”"). */
export function decidedWords(interrupt: StudioInterrupt, resolution: StudioInterruptResolution): string {
  const who = actorWords(resolution.actor);
  const edited = resolution.edits === undefined || typeof interrupt.input !== "object" || interrupt.input === null ? []
    : Object.keys(resolution.edits).filter((key) => JSON.stringify((resolution.edits as Record<string, unknown>)[key]) !== JSON.stringify((interrupt.input as Record<string, unknown>)[key]));
  return [
    `${WORD[resolution.decision]} by ${who}`, interrupt.tool?.toolName ?? childStepName(interrupt) ?? interrupt.label ?? undefined, clock(resolution.resolvedAt),
    edited.length === 0 ? undefined : `${edited.join(", ")} edited`,
    resolution.decision === "answer" ? answerWords(resolution.answer) : undefined
  ].filter((part): part is string => part !== undefined && part !== "").join(" · ");
}

/**
 * A decision withdrawn when its turn stopped (at `at`): history once the same step asked again after it, or once the turn
 * went on; else "Nothing to decide" while the turn is still stopped, with when it ended (`endedAt`, a cancel or a failure
 * after a Continue ends it later than this decision was withdrawn). A turn that failed because a person rejected another
 * approval (`rejected`, that step's name) says so: the rejection ended it, nothing failed.
 */
export function withdrawnWords(at: string, turnStatus: RunPhase | undefined, askedAgain: boolean, endedAt?: string | null, rejected?: string): string {
  if (askedAgain) return `Withdrawn when the turn stopped at ${clock(at)}, then asked again.`;
  const ended = clock(endedAt ?? at);
  if (turnStatus === "cancelled") return `Nothing to decide: this turn was stopped before it finished, at ${ended}.`;
  if ((turnStatus === "failed" || turnStatus === "refused") && rejected !== undefined) return `Nothing to decide: rejecting ${rejected} ended this turn at ${ended}.`;
  if (turnStatus === "failed") return `Nothing to decide: this turn failed at ${ended}.`;
  if (turnStatus === undefined || turnStatus === "interrupted") return `Nothing to decide: this turn stopped at ${clock(at)}.`;
  return `Withdrawn when the turn stopped at ${clock(at)}.`;
}

/** "Decided by you in another window: Rejected": who the record names (this machine's person is "you"), never a guess. */
export function elsewhereWords(resolution: StudioInterruptResolution): string {
  return `Decided by ${actorWords(resolution.actor)} in another window: ${WORD[resolution.decision]}`;
}

function useElapsed(since: string, running: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!running) return; const timer = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(timer); }, [running]);
  const ms = now - Date.parse(since);
  return Number.isFinite(ms) && ms >= 60_000 ? seconds(ms).replace(/ \d+ s$/, "") : "just now";
}

/** What a key does on a decision card. On a destructive tool's card `a` does nothing, and does not move focus to
 * Approve either (the next Space or Enter would activate it); Approve is a click there, or Tab to it and Enter. */
export function decisionShortcut(key: string, card: { readonly kind: StudioInterrupt["kind"]; readonly destructive: boolean; readonly canApprove?: boolean; readonly canReject?: boolean }): "approve" | "reason" | undefined {
  if (key === "a" && card.canApprove !== false) return card.destructive ? undefined : "approve";
  if (key === "r" && card.canReject !== false) return "reason";
  return undefined;
}

/** The card's key hint: it offers `a` approve only where `a` approves. */
export function DecisionKeys({ busy, kind, destructive, canApprove = true, canReject = true }: {
  readonly busy: boolean; readonly kind: StudioInterrupt["kind"]; readonly destructive: boolean;
  readonly canApprove?: boolean; readonly canReject?: boolean;
}): ReactElement {
  const approve = canApprove && !destructive;
  return (
    <p className="decision-keys quiet" aria-hidden="true">
      {busy ? "Sending…" : kind === "wait" ? <><kbd>{sendKeyLabels()[0]}</kbd><kbd>{sendKeyLabels()[1]}</kbd> send</> : <>{approve && <><kbd>a</kbd> approve</>}{approve && canReject && " · "}{canReject && <><kbd>r</kbd> reject</>}</>}
    </p>
  );
}

/**
 * The step of the attempt this answer started, when it failed: the first step at the asking node that began after the
 * answer was recorded (an earlier one is the asking attempt's; a failure of a later attempt is not this answer's). A step
 * whose start cannot be read is not ruled out by time.
 */
function answeredAttemptFailure(view: StudioRunView | undefined, nodeId: string, resolvedAt: string) {
  const answered = Date.parse(resolvedAt);
  const attempt = view?.steps.find((step) => {
    if (step.nodeId !== nodeId) return false;
    const started = typeof step.startedAt === "string" ? Date.parse(step.startedAt) : Number.NaN;
    return Number.isNaN(answered) || Number.isNaN(started) || started > answered;
  });
  return attempt !== undefined && attempt.status === "failed" && !isStudioInterruptedStep(attempt) ? attempt : undefined;
}

/**
 * What a tool step asked with workflowInterrupt(), as text: a string payload as it is, the `question` (else `ask`) field
 * of an object payload, anything else as indented JSON; cut to MAX_QUESTION_CHARACTERS. Only a wait whose key ends
 * `:interrupt:<n>` carries one; an ordinary wait's input is what led to it, which "What led here" already quotes.
 */
export function toolInterruptQuestion(interrupt: Pick<StudioInterrupt, "kind" | "key" | "input">): string | undefined {
  return toolInterruptAsk(interrupt)?.question;
}

export function DecisionCard({
  interrupt, asker, view, title, onDecided, onSelectNode, canOpenRecord, turnStatus, askedAgain = false, mayTakeFocus, blockedFile, graph
}: DecisionCardProps): ReactElement {
  const state = useDecide(interrupt, onDecided);
  // A caller whose list refuses running cannot resume the run: no decision is offered, and the card says why once.
  const reason = refusedReason(useConnection().connection.info, "run");
  const inLangGraphEntry = useLangGraphEntry();
  const card = useRef<HTMLElement>(null);
  const pending = interrupt.status === "pending" && interrupt.resolution === null && state.lost === undefined;
  const [sawPending] = useState(pending);
  const elapsed = useElapsed(interrupt.createdAt, pending);
  // A question that is decided has no draft left to keep; one withdrawn (its run ended under it) keeps what was typed,
  // on its card, until the person clears it.
  useEffect(() => { if (!pending && interrupt.status !== "withdrawn") clearDrafts([interrupt.id]); }, [pending, interrupt.id, interrupt.status]);
  const kept = useDraftWords(interrupt.id);
  // Other questions this run waits for: rejecting this approval ends the run and withdraws them.
  const waiting = useWaiting();
  const others = waiting.pending.filter((item) => item.runId === interrupt.runId && item.id !== interrupt.id && waiting.known[item.id]?.status !== "resolved");
  const othersWaiting = others.length;
  const othersNames = others.map((item) => decisionTitle(item, title(item.nodeId)));
  // The card takes focus when it appears (once), so `a` and `r` work at once; never while someone types elsewhere (the
  // box the turn was sent from, untouched since, is not someone typing: send-focus.ts), and never while the reader is
  // scrolled away from the story's end (keys must act on a card that is seen). It takes focus
  // without scrolling: the story brings it into view as it follows, and a scroll of the page's own is never read as the
  // reader scrolling up (that showed "↓ 1 new step" to a reader who had not moved).
  useEffect(() => {
    if (!pending || mayTakeFocus?.() === false) return;
    if (!typingIn(document.activeElement)) card.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interrupt.id]);

  const resolution = interrupt.resolution ?? state.lost;
  if (resolution !== undefined && resolution !== null) {
    const elsewhere = sawPending && !state.sent && !decidedHere(interrupt.id);
    // A LangGraph answer is checked by the graph: when the run then failed at the step that asked, say its error plainly.
    const failedStep = resolution.decision === "answer" && turnStatus === "failed" && isLangGraphWait(interrupt, inLangGraphEntry)
      ? answeredAttemptFailure(view, interrupt.nodeId, resolution.resolvedAt) : undefined;
    const rejected = graphRejectionWords(failedStep?.error);
    return (
      <p className="decided-line" data-testid="decided" data-receipt-id={resolution.receiptId} data-elsewhere={elsewhere} data-decision={resolution.decision}>
        <Icon name={resolution.decision === "reject" || resolution.decision === "respond" ? "cross" : "check"} size={14} className={resolution.decision === "reject" || resolution.decision === "respond" ? "tone-error" : "tone-success"} />
        <span>{elsewhere ? elsewhereWords(resolution) : decidedWords(interrupt, resolution)}</span>
        {elsewhere && resolution.reason !== null && <span className="quiet">“{resolution.reason}”</span>}
        {rejected !== undefined && <span className="tone-error" data-testid="graph-rejected">{rejected}</span>}
        {!elsewhere && resolution.decision !== "reject" && (turnStatus === "running" || turnStatus === "starting") && (
          <span className="quiet" role="status" data-testid="decided-continuing">The run is working on it…</span>
        )}
        {canOpenRecord && (
          <button type="button" className="text-button" data-testid="decided-receipt" onClick={() => openStudioDrawer("audit", resolution.receiptId, interrupt.runId)}
            title="This decision in the run's details">run details</button>
        )}
      </p>
    );
  }
  if (interrupt.status === "withdrawn") {
    // The approval whose rejection ended the turn, when a person rejected one.
    const gate = turnStatus === "failed" || turnStatus === "refused" ? rejectedGate(view) : undefined;
    const history = askedAgain || (turnStatus !== undefined && !["cancelled", "failed", "refused", "interrupted"].includes(turnStatus));
    return (
      <>
        <p className="decided-line quiet" data-testid="decision-withdrawn" data-went-on={history}>
          {withdrawnWords(interrupt.updatedAt, turnStatus, askedAgain, view?.status === turnStatus ? view?.endedAt : undefined,
            gate === undefined || gate.nodeId === interrupt.nodeId ? undefined : title(gate.nodeId))}
        </p>
        {kept !== undefined && (
          <p className="decided-line quiet" data-testid="decision-kept-draft">
            {/* Masked by the sent echo's rules (draftText), not cut to ANSWER_CHARS: what the person typed, to type again. */}
            <span>What you had typed, not sent: “{draftText(kept)}”</span>
            <button type="button" className="text-button" data-testid="decision-kept-clear" onClick={() => clearDrafts([interrupt.id])}>Clear</button>
          </p>
        )}
      </>
    );
  }
  const led = ledHere(view, interrupt.nodeId);
  const destructive = interrupt.kind === "tool" && interrupt.tool?.tag === "destructive";
  const canApprove = offersReviewDecision(interrupt, "approve");
  const canReject = offersReviewDecision(interrupt, "reject");
  const why = stepReason(interrupt) ?? toolReason(interrupt);
  const asks = askWords(interrupt, canApprove, canReject);
  // A handoff gate takes approve or reject only: it says why, with the agents' names.
  const handoffFrom = isHandoffGate(interrupt) ? handoffSource(graph, interrupt, led) : undefined;
  const handoff = isHandoffGate(interrupt) && canApprove && canReject
    ? handoffWords(handoffFrom === undefined ? undefined : title(handoffFrom), title(interrupt.nodeId)) : undefined;
  const ask = toolInterruptAsk(interrupt);
  // An approval or a wait that omega dev would refuse now (the entry's file does not load): what comes back, and when.
  const back = blockedFile === undefined || (interrupt.kind !== "approval" && interrupt.kind !== "wait") ? undefined
    : decisionBackWords(interrupt.kind === "wait" ? "wait" : "approval", blockedFile);
  // An approval card that edits its input shows that input in its form, so the step's same output is not quoted above it:
  // that second copy of each field went stale as soon as the person edited one.
  const ledInForm = back === undefined && approvalInputSchemaOf(interrupt) && JSON.stringify(led?.output) === JSON.stringify(interrupt.input);
  // Unenforced guardrail results are shown apart from what is being approved.
  const approving = splitUnenforcedGuardrails(led?.output);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Nothing to decide from the keys either; the page's own ⌘↵ is never taken.
    if (back !== undefined || refusal !== null) return;
    const target = event.target as HTMLElement;
    const typing = target.closest("input, textarea, select, [contenteditable=true]") !== null;
    // Esc leaves a field for the card itself, so `a` and `r` work again.
    if (event.key === "Escape" && typing) { event.preventDefault(); event.stopPropagation(); card.current?.focus(); return; }
    // ⌘↵ (Ctrl+Enter outside macOS) sends a typed answer from anywhere on its card, a field included, through the same
    // checks as Send answer; the page's own ⌘↵ (Continue, the composer) never sees it.
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && interrupt.kind === "wait") {
      event.preventDefault();
      event.stopPropagation();
      card.current?.querySelector<HTMLButtonElement>('[data-testid="decision-answer"]')?.click();
      return;
    }
    if (canReject && event.key === "Enter" && !event.shiftKey && target.matches('[data-testid="decision-reason"]')) {
      event.preventDefault();
      card.current?.querySelector<HTMLButtonElement>('[data-testid="decision-reject"]')?.click();
      return;
    }
    if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
    const action = decisionShortcut(event.key, { kind: interrupt.kind, destructive, canApprove, canReject });
    if (action === "approve") { event.preventDefault(); card.current?.querySelector<HTMLButtonElement>('[data-testid="decision-approve"]')?.click(); }
    if (action === "reason") { event.preventDefault(); card.current?.querySelector<HTMLTextAreaElement>('[data-testid="decision-reason"]')?.focus(); }
  };
  // Reject with no reason (the form says "Add a reason to reject.") puts the cursor where the reason goes, after the
  // form's own handler ran; a tool card's form and an approval's alike.
  const refusal = reason === null ? null : { reason, line: refusedLineId(interrupt.id) };
  // A refused button keeps focus (aria-disabled), so its click and its form's submit are stopped here.
  const stop = (event: SyntheticEvent) => { if (refusal !== null && (event.type === "submit" || (event.target as HTMLElement).closest("[data-refused]") !== null)) { event.preventDefault(); event.stopPropagation(); } };
  const onClick = (event: MouseEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest('[data-testid="decision-reject"]') === null) return;
    const reason = card.current?.querySelector<HTMLTextAreaElement>('[data-testid="decision-reason"]');
    if (reason !== null && reason !== undefined && reason.value.trim() === "") reason.focus();
  };
  return (
    <section ref={card} className="decision-card" data-testid="decision" data-interrupt-id={interrupt.id} data-kind={interrupt.kind} tabIndex={-1}
      aria-label={`${asker} ${refusal !== null && interrupt.kind === "approval" && canApprove ? ASKS_REFUSED.approval : asks}`} onKeyDown={onKeyDown} onClick={onClick} onClickCapture={stop} onSubmitCapture={stop}>
      <header className="decision-head">
        <Icon name="hand" size={16} />
        <strong>{asker} {refusal !== null && interrupt.kind === "approval" && canApprove ? ASKS_REFUSED.approval : asks}</strong>
        <span className="decision-wait quiet">{refusal === null ? "Waiting for you" : "Waiting for an answer"} · {elapsed}</span>
      </header>
      <DecisionRefusal.Provider value={refusal}>
      <div className="decision-body">
        {why !== undefined && <p className="decision-why" data-testid="decision-why">{why}</p>}
        {handoff !== undefined && back === undefined && <p className="decision-why quiet" data-testid="decision-handoff">{handoff}</p>}
        {ask !== undefined && (
          <div className="decision-question" data-testid="decision-question">
            <span className="field-label">The question</span>
            {ask.json ? <pre className="decision-value json-field" data-testid="decision-question-text">{ask.question}</pre>
              : <p data-testid="decision-question-text">{ask.question}</p>}
            {ask.fields.length > 0 && (
              <ul className="decision-question-fields quiet" data-testid="decision-question-fields">
                {ask.fields.map(([key, value], index) => <li key={index}>{key}: {value}</li>)}
                {ask.moreFields > 0 && <li>{ask.moreFields === 1 ? "1 more field" : `${ask.moreFields} more fields`}</li>}
              </ul>
            )}
          </div>
        )}
        {interrupt.kind !== "approval" && led !== undefined && (
          <p className="decision-led" data-testid="decision-led">
            <span className="quiet">What led here: </span>
            {led.step === 0 ? "your input: " : `${title(led.nodeId)} said: `}
            {led.marked ? <span data-testid="decision-led-quote">{led.quote}</span> : <q data-testid="decision-led-quote">{led.quote}</q>}{" "}
            {led.step > 0 && <button type="button" className="text-button" onClick={() => onSelectNode(led.nodeId)}>step {ledStepNumber(view, led)} ▸</button>}
          </p>
        )}
        {interrupt.kind === "approval" && led !== undefined && !ledInForm && (
          <div className="decision-approving" data-testid="decision-approving">
            <span className="field-label">{canApprove ? "What you are approving" : "What you are reviewing"} (from {title(led.nodeId)})</span>
            <AnswerView agent={title(led.nodeId)} output={approving.output} />
          </div>
        )}
        {interrupt.kind === "approval" && led !== undefined && !ledInForm && <UnenforcedGuardrailNotes rules={approving.unenforced} />}
        {interrupt.kind === "tool" && (
          <ToolDecisionForm interrupt={interrupt} busy={state.busy} problems={state.problems}
            decide={(decision, reason, edits, response) => state.decide(decision, reason, undefined, edits, undefined, response)} />
        )}
        {back === undefined && interrupt.kind === "approval" && <ApprovalForm interrupt={interrupt} busy={state.busy} problems={state.problems} decide={state.decide} othersWaiting={othersWaiting} othersNames={othersNames} />}
        {back === undefined && interrupt.kind === "wait" && !state.resumed && <WaitForm interrupt={interrupt} busy={state.busy} problems={state.problems}
          decide={state.decide} command={waitCommandFor(graph, state.decideWithCommand)} />}
        {interrupt.kind === "wait" && state.resumed && <p className="decision-led" data-testid="decision-sent">{COMMAND_SENT_WORDS}</p>}
        {/* The cause card's own quiet line (failure/failure.css), as the map's place says it. */}
        {back !== undefined && <p className="code-not-loading-note quiet" data-testid="decision-comes-back">{back}</p>}
        {back === undefined && (refusal === null ? <DecisionKeys busy={state.busy} kind={interrupt.kind} destructive={destructive} canApprove={canApprove} canReject={canReject} />
          : <p className="decision-keys" id={refusal.line} data-testid="decision-refused"><RefusedNote reason={refusal.reason} /></p>)}
        {state.problem !== undefined && <p className="problem" role="alert" data-testid="decision-error">{state.problem}</p>}
      </div>
      </DecisionRefusal.Provider>
    </section>
  );
}
