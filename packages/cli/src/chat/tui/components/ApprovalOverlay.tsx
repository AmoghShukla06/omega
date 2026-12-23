import { drawnApprovalText, hasUnseenText, sanitizeApprovalText } from "../../approval-visible-text.js";
import type { K1SemanticIdentity, K1DisplayEnvelope } from "../../decision-surface-envelope.js";
import { countAddedRedactionSpans, formatApprovalMaskedNotice, APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText, redactApprovalTextWithCount, sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import { Box, Text, useInput, useStdout } from "ink";
import { useApprovalAutoDeny } from "./useApprovalAutoDeny.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TuiApprovalDecision, TuiApprovalDenyCause, TuiApprovalRequest, WithTheme } from "../types.js";
import { approvalFactorSuffix } from "../../approval-risk-gloss.js";
import { CONSENT_DISARM_NOTICE, CONSENT_SHORTCUT_ARM_MS, consentConfirmNotice, consentShortcutsArmed } from "../consent-gesture.js";
import {
  APPROVAL_SAFE_DECISION as SAFE_DECISION,
  approvalAction,
  approvalArrivalWindowPassed,
  approvalDefaultIndex,
  approvalOpeningIndex,
  approvalOptionKey,
  approvalOptionsForRequest
} from "./approval-keys.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { carriesPasteMarker, sanitizeStrayPromptText } from "../terminal-input.js";
import { coveredPagerKey } from "./approval-covered-pager.js";
import {
  approvalBodyLabel, approvalDetailLabel, approvalCardKind, approvalCellWidth,
  approvalHeadline, approvalKindGloss,
  approvalOptionLabel, approvalTip,
  layoutDetailRows,
  shownCommandBytes,
  wrapWords,
  wrapApprovalPaint as wrapApprovalText,
  type ApprovalDetailRow,
  type ApprovalDetailTone
} from "./approval-card-text.js";
import {
  APPROVAL_FULL_VIEW_HINT,
  APPROVAL_REVIEW_REQUIRED_HINT,
  APPROVAL_UNREVIEWABLE_HINT,
  APPROVAL_WINDOW_TOO_SMALL,
  approvalCardRowBudget,
  approvalFooterHint,
  approvalTightFooterHint,
  planApprovalCard,
  wrappedRows
} from "./approval-card-layout.js";
import { omegaCommandTruncation } from "@omega/core";

// The approval card's key model lives in approval-keys.ts; its public names stay importable from here.
export {
  APPROVAL_ARRIVAL_BARRIER_MS,
  APPROVAL_PERMISSION_RANK,
  APPROVAL_SHORTCUT_DIGITS,
  PERSISTED_DECISIONS,
  approvalAction,
  approvalArrivalWindowPassed,
  approvalDefaultIndex,
  approvalOpeningIndex,
  approvalOptionKey,
  approvalOptionsForRequest,
  approvalUnarmedEnterNotice,
  type ApprovalAction
} from "./approval-keys.js";
export {
  APPROVAL_DENY_TIER_FACTORS,
  approvalEnterDefault,
  approvalEnterDefaultReason,
  type ApprovalEnterDefault
} from "./approval-default-tier.js";

const LABELS: Record<TuiApprovalDecision, string> = {
  once: "once",
  session: "session",
  always: "always",
  deny: "deny"
};

/** Plain-language gloss per option (Y2 — the menu was reported confusing). Shown for the highlighted
 *  option. "session" and "always" MUST describe different grants — they used to read identically.
 *  Exported so the copy contract is testable without driving Ink stdin. */
export const APPROVAL_OPTION_GLOSS: Record<TuiApprovalDecision, string> = {
  once: "run it just this time",
  session: "run it, and allow this exact command until you close Omega",
  // W1-05: "always" is durable for real — a hash-chained rule at .omega/approval-rules.json. It only
  // skips the prompt (sandbox denylist / destructive-shape escalation / plan mode still apply).
  // GATE-CT-011 — the two-Enter cost is announced ON THE ROW, so it is read while choosing rather
  // than discovered after pressing Enter. Rule 8 itself is unchanged: this grant is the only one that
  // outlives the run, and it is the only one that asks twice.
  always: "run it, and always allow this exact command in this project from now on — takes two Enters, because this grant is saved (HMAC-signed · /permissions rules to revoke · sandbox still applies)",
  deny: "don't run it (Esc)"
};

/** Max command preview rows before we collapse the tail into a "+N more" line. */
const PREVIEW_LINES = 12;

/**
 * How long this card has been parked. Prefers `requestedAt` (stamped when the gate raised the
 * request) so a card that sat behind another still tells the truth; falls back to mount time when
 * the source omitted a stamp. Never negative.
 */
export function approvalWaitMs(requestedAt: string | undefined, nowMs: number, mountedAtMs: number): number {
  const parsed = requestedAt !== undefined && requestedAt.length > 0 ? Date.parse(requestedAt) : Number.NaN;
  const start = Number.isFinite(parsed) ? parsed : mountedAtMs;
  return Math.max(0, nowMs - start);
}

/**
 * Dim wait copy for the overlay. Hidden under 1s so a card that just appeared does not shout
 * "waiting 0s". The clock is metadata, never the headline — a ticking warn-color timer would
 * pressure a faster grant.
 */
export function formatApprovalWait(elapsedMs: number): string | undefined {
  const sec = Math.floor(Math.max(0, elapsedMs) / 1000);
  if (sec < 1) {
    return undefined;
  }
  if (sec < 60) {
    return `waiting ${sec}s`;
  }
  const minutes = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (minutes < 60) {
    return `waiting ${minutes}m ${String(remSec).padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 24) {
    return `waiting ${hours}h ${String(remMin).padStart(2, "0")}m`;
  }
  return `waiting ${Math.floor(hours / 24)}d`;
}

/**
 * The auto-deny bound for an UNATTENDED session — opt-in, never the interactive default.
 *
 * BLOCKER 4 made every card auto-deny after 120s, because a `pwd` approval had sat for 3m45s with the
 * turn frozen behind it. But the freeze was the real defect (the `shell` tool gated `pwd`; fixed in the
 * gate), and a clock on a PERSON's decision turned out to be the wrong cure: F5, measured with
 * gpt-6-luna — a user who stepped away came back to "⏱ auto-denied after timeout — nothing ran", the
 * agent had carried on without the work, and the only way back was to re-ask. Codex and Claude Code
 * wait for the person; so does Omega now. An interactive card waits indefinitely, pings the terminal
 * when it opens (`notifyRouter({kind:"approval"})` in the live controller: bell, desktop notification,
 * "● Omega — action required" title) and shows how long it has been waiting.
 *
 * A session nobody is watching — a benchmark driver, the PTY sweep — still needs a bound, or a driver
 * that relied on the old 120s default hangs on a card instead of failing closed. It gets one two ways:
 * explicitly, `OMEGA_TUI_APPROVAL_TIMEOUT_MS=<ms>`, or by carrying one of the unattended markers the
 * drivers already set ({@link APPROVAL_UNATTENDED_ENV_MARKERS}), which arms this constant. See
 * {@link approvalTimeoutFromEnv}. On timeout the SAFE outcome fires (deny) through the same
 * {@link ApprovalOverlayProps.onDecide} a keypress uses (rule 4 — Esc's outcome, never a grant).
 */
export const APPROVAL_TIMEOUT_MS = 120_000;

/** The env switch that sets the unattended auto-deny bound in ms. `0` turns it off, even for a marked run. */
export const APPROVAL_TIMEOUT_ENV = "OMEGA_TUI_APPROVAL_TIMEOUT_MS";

/**
 * Env vars (value `1`) that mark a run nobody is watching, and so arm {@link APPROVAL_TIMEOUT_MS}
 * without an explicit bound: `OMEGA_TUI_UNATTENDED` (the documented switch for any driver), and the two
 * the existing drivers already set — `OMEGA_TUI_SIM_HARD_ISOLATION` (the real-provider PTY harness:
 * `scripts/tui-e2e/drive.py`, `bench/harnesses/tui-real-simulation/pty-harness/model-isolation.mjs`) and
 * `OMEGA_BENCH_SOCIETY` (the benchmark society lane).
 */
export const APPROVAL_UNATTENDED_ENV_MARKERS: readonly string[] = [
  "OMEGA_TUI_UNATTENDED",
  "OMEGA_TUI_SIM_HARD_ISOLATION",
  "OMEGA_BENCH_SOCIETY"
];

/**
 * The auto-deny bound this session asked for, or `undefined` (wait indefinitely — the interactive
 * default).
 *  - An explicit positive whole number of ms wins; an explicit `0` turns the bound off.
 *  - Otherwise an unattended marker arms {@link APPROVAL_TIMEOUT_MS}.
 *  - Anything else (unset, a typo) is ignored rather than guessed at: in an interactive session a typo
 *    must never make a security prompt fire on its own.
 */
export function approvalTimeoutFromEnv(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env[APPROVAL_TIMEOUT_ENV]?.trim();
  if (raw !== undefined && /^\d+$/u.test(raw)) {
    const ms = Number(raw);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  const unattended = APPROVAL_UNATTENDED_ENV_MARKERS.some((name) => env[name]?.trim() === "1");
  return unattended ? APPROVAL_TIMEOUT_MS : undefined;
}

/**
 * The least time an armed card is ON SCREEN before the unattended auto-deny may fire. The deadline is
 * measured from `requestedAt`, which keeps a queue of cards from multiplying the wait — but a card that
 * sat behind another card, the setup wizard or a secret prompt could then be denied the instant it
 * appeared, before anyone could read it. Capped at the bound itself, so a short test bound is unchanged.
 */
export const APPROVAL_REVEAL_GRACE_MS = 15_000;

/**
 * Ms until the unattended auto-deny fires: the deadline from `requestedAt`, but never sooner than
 * {@link APPROVAL_REVEAL_GRACE_MS} after the card appeared. Pure; the timer and the countdown share it.
 */
export function approvalAutoDenyRemainingMs(elapsedMs: number, shownMs: number, timeoutMs: number): number {
  const byDeadline = approvalTimeoutRemainingMs(elapsedMs, timeoutMs);
  const byReveal = Math.min(timeoutMs, APPROVAL_REVEAL_GRACE_MS) - Math.max(0, shownMs);
  return Math.max(0, byDeadline, byReveal);
}

/** Ms remaining until the auto-deny fires, floored at 0. Pure so the countdown is unit-testable. */
export function approvalTimeoutRemainingMs(elapsedMs: number, timeoutMs: number): number {
  return Math.max(0, timeoutMs - Math.max(0, elapsedMs));
}

/** `true` once the elapsed wait has reached (or passed) the timeout. */
export function approvalTimedOut(elapsedMs: number, timeoutMs: number): boolean {
  return elapsedMs >= timeoutMs;
}

/**
 * The wait line's countdown suffix, e.g. `"auto-deny in 45s"`. Shares {@link formatApprovalWait}'s
 * sec/min shape so the two read as one clock, not two competing ones.
 */
export function formatApprovalCountdown(remainingMs: number): string {
  const sec = Math.max(0, Math.ceil(remainingMs / 1000));
  if (sec < 60) {
    return `auto-deny in ${sec}s`;
  }
  const minutes = Math.floor(sec / 60);
  const remSec = sec % 60;
  return `auto-deny in ${minutes}m ${String(remSec).padStart(2, "0")}s`;
}

/**
 * Queue copy for the ONE visible card. The overlay never renders a second command; this is how
 * the operator learns the rest are waiting their turn.
 */
export function approvalQueueLabel(pendingCount: number): string | undefined {
  if (!Number.isFinite(pendingCount) || pendingCount <= 1) {
    return undefined;
  }
  const rest = pendingCount - 1;
  return rest === 1
    ? `1 of ${pendingCount} · next waits`
    : `1 of ${pendingCount} · ${rest} wait`;
}

export interface ApprovalOverlayProps extends WithTheme {
  readonly request: TuiApprovalRequest;
  /**
   * The card decided. `cause` is set only for a deny the person did not choose: the auto-deny timer
   * (`timed_out`), or Ctrl-C with no `onInterrupt` host (`interrupted`). Absent ⇒ the person's choice.
   */
  readonly onDecide: (decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause) => void;
  /** Terminal width hint; used to wrap the command preview. */
  readonly columns?: number;
  /** Terminal height hint; used to keep the panel usable in compact terminals. */
  readonly rows?: number;
  readonly pendingCount?: number;
  /** Other approvals parked behind this card. File edits can be reviewed together with `v` before choosing this card. */
  readonly pendingRequests?: readonly TuiApprovalRequest[];
  readonly submitting?: boolean;
  readonly error?: string;
  readonly errorIdentity?: K1SemanticIdentity;
  readonly errorDisplay?: K1DisplayEnvelope;
  /**
   * T4 — text the user typed while this approval was parked. The overlay REPLACES the composer, so
   * without this the sentence they were writing is destroyed by the prompt that interrupted them.
   * Reported here so App can put it back in the draft. Absent ⇒ stray typing is simply inert (still
   * safe: it can no longer make the security decision).
   */
  readonly onStrayInput?: (text: string) => void;
  /** W2-12 — motion level; `off` freezes the wait clock. Default: full. */
  readonly motion?: MotionLevel;
  /**
   * F5 — ms until an UNATTENDED card auto-denies. Omitted (the interactive default) ⇒ no auto-deny and
   * no countdown: the card waits for the person. The host passes {@link approvalTimeoutFromEnv}'s value
   * when the session opted in. Browser sign-in takeover never arms it regardless.
   */
  readonly timeoutMs?: number;
  /**
   * Fires when the auto-deny TIMER decides (never on a keypress). With `/motion off` the countdown
   * freezes, so the deny used to land with no visible cause; the host uses this to print a transcript
   * receipt ("auto-denied after timeout") that does not ride the motion tick.
   */
  readonly onAutoDeny?: () => void;
  /**
   * Ctrl-C at the card: deny it and stop the turn. Fires while a decision is SUBMITTING too — that is
   * the escape when the controller never acknowledges (measured: a stalled remote `resolveApproval`
   * left the card reading "Submitting once..." with every key, Esc and Ctrl-C included, dead). Absent ⇒
   * Ctrl-C denies like Esc.
   */
  readonly onInterrupt?: () => void;
  /**
   * Esc while a decision is SUBMITTING: stop waiting for the acknowledgement and hand the card back
   * (the host shows the failure copy, so Esc again denies and any option can be retried).
   */
  readonly onAbandonSubmit?: () => void;
  /**
   * The card took the keyboard from ANOTHER overlay (a picker, the palette, the pager, …). Keys already
   * in flight were aimed at that overlay — ↓↓⏎ in a model picker would walk this card from `deny` to a
   * grant, and Esc meant for the pager would deny the command. So the card opens behind an ARRIVAL
   * barrier: the first non-text key (Enter, Esc, arrows, Tab) only hands the keys over and says so;
   * typing is still kept for the draft, and Ctrl-C (deny + stop) goes straight through — as does Esc
   * once the person has typed at the card (F20). Digits are text and no key is advertised on the pills
   * until the hand-over. The host sets it for the FIRST card of a takeover only. Default false: a card
   * over the composer is unchanged.
   */
  readonly preempted?: boolean;
  /**
   * The Ctrl-T transcript pager is open UNDER this card. Its keys are letters, so while it is there the
   * person's printable input is a pager key, never draft text or a decision — see
   * `approval-covered-pager.ts`. Latched for the card's life once seen (the pager's own `q` may close it
   * underneath, and the next `q` is still aimed at it). Default false.
   */
  readonly coversPager?: boolean;
  /** The pager's `q` reached this card: close the pager underneath (the card stays). */
  readonly onClosePager?: () => void;
}

/** An SGR mouse report after Ink has stripped its ESC: `[<button;col;row` then `M` (press) or `m`. */
const NAKED_SGR_MOUSE_REPORT = /\[<\d+;\d+;\d+[Mm]/gu;

/** Shown when the arrival barrier (see {@link ApprovalOverlayProps.preempted}) spends a key. */
export const APPROVAL_ARRIVAL_NOTICE =
  "an approval opened over what you were doing — that key was not used · this card has the keys now: ↑/↓ choose, enter confirm, esc deny";

/**
 * A double-bordered, attention-grabbing approval panel. The full command is reviewable (wrapped, not
 * clipped) before the operator authorizes it. Drive it with arrows/Tab + Enter, Esc to deny, or — once
 * the card is armed (F24, consent rule 9) — one digit: `1` once, `2` session, `3` always (then Enter).
 *
 * T4 — bare letters never decide, and Enter is refused (visibly) once the user has typed at it, so
 * nothing a user can type — including a trailing Enter — can approve a command.
 *
 * T4b — and the navigation gesture that lifts that barrier no longer moves the highlight, the menu runs
 * least-permissive first with every key clamped, and `always` takes a second Enter.
 *
 * Tiered default — it OPENS on the tier's pick (approval-default-tier.ts): `once` for an edit inside
 * the workspace (/undo reverts it), `deny` for everything else, and the footer says which (`⏎ once`).
 * An untouched `once` highlight takes an ARMED Enter (600 ms on screen, nothing typed or pasted), and
 * the moment stray text reaches the card the highlight goes back to `deny` — so a typed sentence plus
 * ONE keystroke of any kind still has `deny` highlighted.
 */
export function ApprovalOverlay({
  theme,
  request,
  onDecide,
  columns = 80,
  rows = 30,
  pendingCount = 1,
  pendingRequests = [],
  submitting = false,
  error,
  onStrayInput,
  motion = DEFAULT_MOTION_LEVEL,
  timeoutMs,
  onAutoDeny,
  onInterrupt,
  onAbandonSubmit,
  preempted = false,
  coversPager = false,
  onClosePager
}: ApprovalOverlayProps) {
  const browserLoginTakeover = request.takeover?.kind === "browser_login_takeover";
  const opts = approvalOptionsForRequest(request);
  const panelWidth = Math.max(1, Math.floor(columns || 1));
  const cardKind = approvalCardKind(browserLoginTakeover ? undefined : request.kind, request.allowedDecisions);
  const isEdit = cardKind === "file_edit";
  const pendingFileEdits = pendingRequests.filter((pending) => approvalCardKind(pending.kind, pending.allowedDecisions) === "file_edit");
  const otherPendingFileEdits = pendingFileEdits.filter((pending) => pending.id !== request.id);
  // Several tool calls can already be waiting on the same turn. Keep their writes held, but offer an
  // explicit aggregate review so the operator can see the change set before answering the first card.
  const transactionViewAvailable = isEdit && otherPendingFileEdits.length > 0;
  const factor = request.factor ?? request.risk;
  const hidden = request.hasHiddenControlCharacters === true || hasHiddenApprovalText([
    request.command, request.origin, request.detail, request.risk, request.factor, request.kind, request.takeover?.loginUrl, error
  ]) || hasHiddenApprovalText(request.takeover?.loginUrl, true)
    || [request.command, request.origin, request.executionTarget, request.detail, error].some((text) => text !== undefined && hasUnseenText(text));
  // Only layout/rendering consumes this projection; choices and callbacks keep request.
  const commandSanitized = sanitizeApprovalText(request.command);
  const detailSanitized = request.detail !== undefined ? sanitizeApprovalText(request.detail) : undefined;
  const shouldRedactUnscreened = request.maskedSpanCount === undefined && request.kind !== "orchestration-script";
  const originSanitized = request.origin !== undefined ? sanitizeApprovalText(request.origin) : undefined;
  const commandRedacted = shouldRedactUnscreened ? redactApprovalTextWithCount(commandSanitized) : { text: commandSanitized, maskedSpans: 0 };
  const detailRedacted = detailSanitized === undefined
    ? undefined
    : shouldRedactUnscreened ? redactApprovalTextWithCount(detailSanitized) : { text: detailSanitized, maskedSpans: 0 };
  const originRedacted = originSanitized === undefined
    ? undefined
    : shouldRedactUnscreened ? redactApprovalTextWithCount(originSanitized) : { text: originSanitized, maskedSpans: 0 };
  const k1RedactedSpans = request.decisionDisplay?.fields.reduce((total, field) => {
    if (field.redactions.length === 0) return total;
    const added = field.redactions.reduce((sum, redaction) => sum + Math.max(1, countAddedRedactionSpans(field.original, redaction.replacement)), 0);
    return total + added;
  }, 0) ?? 0;
  const maskedSpanCount = Math.max(
    request.maskedSpanCount ?? 0,
    k1RedactedSpans,
    commandRedacted.maskedSpans + (detailRedacted?.maskedSpans ?? 0) + (originRedacted?.maskedSpans ?? 0)
  );
  const displayRequest = {
    ...request,
    command: drawnApprovalText(commandRedacted.text),
    ...(detailRedacted !== undefined ? { detail: drawnApprovalText(detailRedacted.text) } : {})
  };
  const destination = browserLoginTakeover ? browserLoginDestination(request.takeover?.loginUrl) : undefined;
  const takeoverBody = [
    { text: "Omega is paused while you sign in directly in the managed browser.", tone: "main" as const },
    { text: "After you finish, choose resume. Credentials stay out of this terminal.", tone: "muted" as const },
    ...(destination !== undefined ? [{ text: `sign-in page · ${destination}`, tone: "label" as const }] : [])
  ];
  const queueLabel = approvalQueueLabel(pendingCount);
  const transactionLabel = transactionViewAvailable
    ? `review all ${pendingFileEdits.length} pending file changes · press v`
    : undefined;
  // A kind the headline already states is not repeated as a meta line.
  const kindBit = browserLoginTakeover || cardKind !== "command" ? undefined : request.kind;
  // Provenance is persistent chrome, not command bytes or a collapsible detail preview.
  // The same sanitized line is measured and painted in every card tier and pager page.
  const originLine = originRedacted === undefined ? undefined : `from · ${drawnApprovalText(originRedacted.text)}`;
  const executionTargetLine = request.executionTarget === undefined
    ? undefined
    : `on remote workspace ${drawnApprovalText(sanitizeApprovalText(request.executionTarget))}`;
  const queueBits = [originLine, executionTargetLine, kindBit, queueLabel, transactionLabel].filter((value): value is string => typeof value === "string" && value.length > 0);
  let truncation: ReturnType<typeof omegaCommandTruncation>;
  const labelOf = (option: TuiApprovalDecision): string => browserLoginTakeover && option === "once"
    ? "resume"
    : `${approvalOptionLabel(cardKind, option) ?? LABELS[option]}${truncation !== undefined && option !== SAFE_DECISION ? " · runs full command" : ""}`;
  const headline = {
    full: `${browserLoginTakeover ? "⚠ Sign in to continue" : approvalHeadline(cardKind)}${!browserLoginTakeover ? ` · ${approvalFactorSuffix(factor)}` : ""}`,
    short: `${browserLoginTakeover ? "⚠ Sign in to continue" : "Approval required"}${!browserLoginTakeover ? ` · ${approvalFactorSuffix(factor)}` : ""}`
  };
  const displayHeadline = { full: drawnApprovalText(sanitizeApprovalText(headline.full)), short: drawnApprovalText(sanitizeApprovalText(headline.short)) };
  /**
   * Display mirror of {@link strayTextRef}: the digit hints go away when the digits stop working, and the script
   * card's tip names the keys that still work.
   */
  const [strayHint, setStrayHint] = useState(false);
  /** Fallback start for the wait clock when the request has no `requestedAt`. */
  const mountAtRef = useRef(Date.now());
  const mountedRequestRef = useRef(request.id);
  /** A pager key starts a new arming window if the user later takes over the card. */
  const barrierSinceRef = useRef(0);
  /** Display mirror of {@link arrivalBarrierRef}. */
  const [arrivalHint, setArrivalHint] = useState(preempted);
  const [, refreshShortcutHints] = useState(0);
  const cardShownMs = useShownMs(`${request.id} ${panelWidth}`);
  /** Rule 9's time on screen: since the terminal showed this card, or since its keys last went to what is underneath. */
  const shownMs = (): number => Math.min(cardShownMs(), Date.now() - barrierSinceRef.current);
  const shortcutsArmed = mountedRequestRef.current === request.id && !submitting && consentShortcutsArmed({
    shownMs: shownMs(),
    strayText: strayHint,
    arrivalBarrier: arrivalHint
  });
  const [reviewAllowed, setReviewAllowed] = useState(true);
  const isScriptCard = cardKind === "orchestration-script";
  const tipText = browserLoginTakeover
    ? undefined
    : !reviewAllowed && !isScriptCard
      ? "tip: press v or ctrl-o and page through hidden lines with Space to unlock approve"
      : approvalTip(cardKind, opts.includes("always"), shortcutsArmed && reviewAllowed && opts.includes("session"), strayHint);
  const pillOf = (opt: TuiApprovalDecision, shown: { readonly digits: boolean; readonly esc: boolean }): string => {
    const optionKey = approvalOptionKey(opt, shown);
    return optionKey !== undefined ? ` ${optionKey} ${labelOf(opt)} ` : ` ${labelOf(opt)} `;
  };
  const glossOf = (option: TuiApprovalDecision): string => browserLoginTakeover && option === "once"
    ? "resume: continue only after you completed the browser sign-in"
    : `${labelOf(option)}: ${truncation !== undefined && option !== SAFE_DECISION ? `runs the full ${truncation.totalBytes.toLocaleString("en-US")}-byte command, the ${truncation.hiddenBytes.toLocaleString("en-US")} bytes not shown included · ` : ""}${approvalKindGloss(cardKind, option) ?? APPROVAL_OPTION_GLOSS[option]}`;
  /**
   * Open on the tiered default: `once` for an edit inside the workspace, `deny` for everything else. The
   * destructive options always cost a deliberate navigation gesture. X06 — and an edit card that cannot
   * show every changed line opens on `deny`, whatever its tier: you approve only what you can see. That
   * includes a change longer than the gate's preview and a terminal too short for the smallest card.
   */
  // One display/chrome budget feeds both opening consent and the rendered card. In particular,
  // warning rows must never be present in one plan but absent from the other.
  const layoutInput = {
    request: displayRequest, columns: panelWidth, rows, takeover: browserLoginTakeover, takeoverBody,
    headline: displayHeadline, metaLines: queueBits.length, meta: queueBits.map((bit) => drawnApprovalText(sanitizeApprovalText(bit))),
    ...(() => {
      const warningLines = [
        ...(hidden ? [APPROVAL_HIDDEN_TEXT_WARNING] : []),
        ...(maskedSpanCount > 0 ? [formatApprovalMaskedNotice(maskedSpanCount)] : [])
      ];
      return warningLines.length > 0 ? { warning: warningLines.join("\n") } : {};
    })(),
    ...(tipText !== undefined ? { tip: tipText } : {}),
    previewLines: PREVIEW_LINES
  };
  const openingIndex = (): number => {
    const tiered = approvalOpeningIndex(opts, request);
    if (!isEdit || opts[tiered] === SAFE_DECISION) return tiered;
    const landing = opts[tiered]!;
    const shown = { digits: !preempted, esc: !preempted };
    const opening = planApprovalCard({
      ...layoutInput,
      pills: opts.map((opt) => pillOf(opt, shown)),
      gloss: { text: glossOf(landing), notice: false },
      footer: { full: approvalFooterHint(labelOf(landing), false), tight: approvalTightFooterHint(labelOf(landing), false) },
      viewKey: !preempted
    });
    return opening.hidesChanges || !opening.warningVisible ? approvalDefaultIndex(opts) : tiered;
  };
  const [sel, setSel] = useState(openingIndex);
  /**
   * T4b — which option Enter would decide. A REF for the same staleness reason as {@link typedRef}:
   * `useInput` closes over React state, so a navigation key and the Enter that follows it inside one
   * commit window are both judged against the PREVIOUS highlight. With options ordered by escalating
   * permission that means Enter can land on a different option than the one the user is looking at.
   * The state above is the render mirror; this ref is what the decision reads.
   */
  const selRef = useRef(sel);
  /**
   * Did the PERSON put the highlight where it is (an arrow, Tab, a digit)? False while the card still
   * sits on its opening default. An untouched grant highlight takes an armed Enter, and stray text puts
   * an untouched highlight back on `deny` (see {@link demoteUntouchedDefault}). A REF, like selRef.
   */
  const chosenRef = useRef(false);
  const decisionPending = useRef(false);
  /**
   * T4 — has the user typed at this prompt since it opened / since they last navigated? Enter cannot
   * decide while this is set, which is what stops "ok do this instead⏎" from approving.
   *
   * A REF, deliberately: React state is one commit behind, so a character followed immediately by
   * Enter would be judged against a stale `false` and decide after all — the same staleness that made
   * the composer drop characters (T1). The ref is written synchronously per keypress.
   */
  const typedRef = useRef(false);
  /** The arrival barrier (a ref for the same staleness reason as {@link typedRef}). */
  const arrivalBarrierRef = useRef(preempted);
  /** The transcript pager is (or was, for this card) underneath: printable keys are pager keys. */
  const pagerUnderRef = useRef(coversPager);
  if (coversPager) { pagerUnderRef.current = true; }
  /**
   * F24 · rule 9 — has ANY stray text reached this card since it appeared — typing, or a paste (even
   * one whose markers are all that arrive)? Unlike {@link typedRef} a navigation key never clears it:
   * once the person has typed or pasted here, digits stay text for this card.
   */
  const strayTextRef = useRef(false);
  /** Display mirror of {@link typedRef} — never read for the security decision. */
  const [typedHint, setTypedHint] = useState(false);
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  /**
   * T4b · rule 8 — the persisted decision holding its second Enter. A REF for the same reason as
   * {@link typedRef}: two Enters can arrive inside one commit window, and reading React state would
   * judge the second against a stale `undefined` and ask again forever.
   */
  const awaitingConfirmRef = useRef<TuiApprovalDecision | undefined>(undefined);
  /** Display mirror of {@link awaitingConfirmRef} — never read for the security decision. */
  const [confirmHint, setConfirmHint] = useState<
    { readonly decision: TuiApprovalDecision; readonly viaShortcut: boolean } | undefined
  >(undefined);
  const [now, setNow] = useState(() => mountAtRef.current);
  /**
   * X06 — the first row of the whole command and diff while `v` has them open inside the card, else
   * undefined (the choice is shown). A REF for the same staleness reason as {@link typedRef}.
   */
  const [viewTop, setViewTop] = useState<number | undefined>(undefined);
  const viewTopRef = useRef<number | undefined>(undefined);
  const [viewScope, setViewScope] = useState<"request" | "transaction">("request");
  const viewScopeRef = useRef<"request" | "transaction">("request");
  /** Written on each render: the card hides something `v` can show, and the full view's size. */
  const fullViewAvailableRef = useRef(false);
  const fullViewSizeRef = useRef({ total: 0, page: 1 });
  // Only committed on-screen rows count as reviewed, never a keypress or an unpainted scroll target.
  const editReviewRef = useRef({ key: "", seen: new Set<number>(), allowed: false });
  /** The full view's page in the last drawn frame. */
  const drawnViewRef = useRef<{ readonly top: number; readonly rows: number } | undefined>(undefined);
  const warningVisibleRef = useRef(false);
  const paintFitsRef = useRef(false);

  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, onTick: () => setNow(Date.now()) }),
    [motion]
  );

  useEffect(() => {
    const landing = openingIndex();
    selRef.current = landing;
    setSel(landing);
    chosenRef.current = false;
    decisionPending.current = false;
    typedRef.current = false;
    arrivalBarrierRef.current = preempted;
    setArrivalHint(preempted);
    pagerUnderRef.current = coversPager;
    barrierSinceRef.current = 0;
    strayTextRef.current = false;
    setStrayHint(false);
    setTypedHint(false);
    setRefusal(undefined);
    awaitingConfirmRef.current = undefined;
    setConfirmHint(undefined);
    mountedRequestRef.current = request.id;
    mountAtRef.current = Date.now();
    setNow(mountAtRef.current);
    viewTopRef.current = undefined;
    setViewTop(undefined);
    viewScopeRef.current = "request";
    setViewScope("request");
    // Keyed on the id, not the object: a re-created request object for the SAME approval must not
    // clear the typing barrier mid-sentence (that would hand Enter back its power).
  }, [request.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (arrivalHint || strayHint) return;
    const remaining = Math.max(1, CONSENT_SHORTCUT_ARM_MS - shownMs());
    // A single repaint is needed when the input affordance becomes live, even with motion off.
    const cancel = subscribeMotion({ level: "full", baseMs: remaining, onTick: () => {
      cancel();
      refreshShortcutHints((revision) => revision + 1);
    } });
    return cancel;
  }, [request.id, arrivalHint, strayHint, panelWidth, rows]); // eslint-disable-line react-hooks/exhaustive-deps

  useApprovalAutoDeny({
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    browserLoginTakeover,
    canDeny: opts.includes(SAFE_DECISION),
    requestId: request.id,
    requestedAt: request.requestedAt,
    mountAtRef,
    decisionPending,
    onDeny: () => {
      // The clock decided, not a key — say so (the transcript receipt is the only visible trace when
      // /motion off has frozen the countdown). Then deny through the exact same path Esc uses.
      onAutoDeny?.();
      onDecide(SAFE_DECISION, "timed_out");
    }
  });

  // A FAILED submission re-opens the decision. `decisionPending` exists so the auto-deny timer and a
  // keystroke cannot both settle one card, and it is otherwise cleared only when a NEW request arrives.
  // But a submission that fails keeps the SAME request on screen, under copy that explicitly invites the
  // operator to "Choose again to retry." — so without this, the retry keystroke was swallowed by a latch
  // set during the attempt that failed, and the card became unanswerable. Measured: `resolveApproval` was
  // called once where the test (and the on-screen instruction) expect twice.
  useEffect(() => {
    if (error !== undefined && !submitting) {
      decisionPending.current = false;
    }
  }, [error, submitting]);

  /**
   * Stray text (typed or pasted) reached the card while the highlight is still the untouched opening
   * default: put it back on the safe option. Enter after typing is already refused, and the first
   * navigation key after it only disarms (rule 6) — so without this, "a sentence, one reflex key, Enter"
   * would commit the `once` the card opened on. A highlight the person chose is left where they put it.
   */
  const demoteUntouchedDefault = (): void => {
    if (chosenRef.current || opts[selRef.current] === SAFE_DECISION) return;
    const safe = approvalDefaultIndex(opts);
    selRef.current = safe;
    setSel(safe);
  };

  /** Ctrl-C at the card: deny it and stop the turn (see {@link ApprovalOverlayProps.onInterrupt}). */
  const interruptCard = (): void => {
    // Latch only when a deny actually goes out. A card that offers no deny is refused by the host
    // (or stopped with its turn), and a latch set for a refusal whose copy does not change — the
    // second Ctrl-C — was never cleared, which left every key at the card dead.
    decisionPending.current = opts.includes(SAFE_DECISION);
    if (onInterrupt !== undefined) {
      onInterrupt();
    } else {
      onDecide(SAFE_DECISION, "interrupted");
    }
  };

  const closeReview = (): void => {
    viewTopRef.current = undefined;
    setViewTop(undefined);
    viewScopeRef.current = "request";
    setViewScope("request");
  };

  useInput((ch, inkKey) => { const key = asConsentKey(inkKey); // a split Esc's held key stays Alt+key: it never decides
    // F24 review — a PASTE is never a keystroke. Ink hands this card a pasted `1` as three events
    // (`[200~`, `1`, `[201~`), and the marker-only event sanitizes to nothing below — so it is caught
    // here, before anything can return early: from the first marker on, digits are text for this card's
    // life, exactly as after typing. (It does NOT arm the Enter barrier: a marker is not a sentence.)
    // Measured on a real PTY before this: pasting `1` at an armed card ran the command once.
    if (carriesPasteMarker(ch)) {
      strayTextRef.current = true;
      setStrayHint(true);
      demoteUntouchedDefault();
    }
    if (submitting || decisionPending.current) {
      // P0 — the decision is out; every OTHER key stays inert so nothing can decide twice. But the two
      // escape keys must still work, or a controller that never acknowledges traps the user: Ctrl-C
      // stops the turn, and Esc (while submitting) stops waiting and hands the card back.
      if (key.ctrl === true && ch === "c") {
        onInterrupt?.();
      } else if (submitting && key.escape === true) {
        onAbandonSubmit?.();
      }
      return;
    }
    if (viewTopRef.current !== undefined) {
      // X06 — the whole command and diff are open in the card: keys scroll them, and v, q or Esc go back
      // to the choice. Nothing here decides except Ctrl-C (deny + stop the turn), as everywhere on the card.
      if (key.ctrl === true && ch === "c") {
        interruptCard();
        return;
      }
      // The script card's letters work inside the full view too (same arming): d denies, a approves once every
      // row was on screen. Either closes the view and decides through the path below. Digits stay viewer keys here:
      // the card's warning is not on screen in the full view, so a grant is only taken from the card itself.
      const viewLetter = isScriptCard && (ch === "a" || ch === "d") && key.meta !== true
        && consentShortcutsArmed({ shownMs: shownMs(), strayText: strayTextRef.current, arrivalBarrier: arrivalBarrierRef.current })
        && (ch === "d" || editReviewRef.current.allowed);
      if (viewLetter) {
        closeReview();
      } else {
        const { total, page } = fullViewSizeRef.current;
        const last = Math.max(0, total - page);
        const at = Math.min(viewTopRef.current, last); // the lines can have become fewer
        const step = Math.max(1, page - 1);
        const closes = key.escape === true || ch === "q" || ch === "v" || (key.ctrl === true && ch === "o");
        if (closes) {
          closeReview();
        } else {
          const next = key.upArrow === true || ch === "k" ? Math.max(0, at - 1)
            : key.downArrow === true || ch === "j" ? Math.min(last, at + 1)
              : key.pageUp === true || ch === "b" ? Math.max(0, at - step)
                : key.pageDown === true || ch === " " || ch === "f" ? Math.min(last, at + step)
                  : ch === "g" ? 0
                    : ch === "G" ? last
                      : at;
          // On a slow screen a second key can come before the page of the first one is drawn. Scrolling on from there
          // would leave rows out that were never on screen, so the key does nothing until that page is drawn.
          const drawn = drawnViewRef.current;
          if (next !== undefined && ch !== "g" && ch !== "G"
            && (drawn === undefined || Math.abs(next - drawn.top) > drawn.rows)) return;
          viewTopRef.current = next;
          setViewTop(next);
        }
        return;
      }
    }
    // Rule 9's arming state is read HERE, at the keypress: refs, and the clock — never the `now` render
    // mirror, which lags a commit and is frozen entirely at /motion off. Measured from when this card
    // appeared (not `requestedAt`: a queued card's request is old and would arm the instant it showed).
    const arm = {
      shownMs: shownMs(),
      strayText: strayTextRef.current,
      arrivalBarrier: arrivalBarrierRef.current
    };
    // X06 — `v` opens the command and the previewed diff, under the digits' arming (rule 9): before the card is
    // armed, after typing, or over the pager, `v` is text (or a pager key) exactly as before.
    if (ch === "v" && key.ctrl !== true && key.meta !== true && fullViewAvailableRef.current && !pagerUnderRef.current && consentShortcutsArmed(arm)) {
      // Leaving the choice drops a pending second Enter (rule 8): it is asked again after.
      awaitingConfirmRef.current = undefined;
      setConfirmHint(undefined);
      setRefusal(undefined);
      const scope = transactionViewAvailable ? "transaction" : "request";
      viewScopeRef.current = scope;
      setViewScope(scope);
      viewTopRef.current = 0;
      setViewTop(0);
      return;
    }
    // X07 — on a file-edit card Shift+Tab is "allow edits this session" (its digit `2`, same arming).
    const action = approvalAction(ch, key, selRef.current, opts, typedRef.current, awaitingConfirmRef.current, arm, chosenRef.current, isEdit, isScriptCard);
    if (isScriptCard && action.kind === "decide" && action.decision === "once" && ch === "a" && !editReviewRef.current.allowed) {
      // The compact card does not show every row: the first `a` opens the whole script, a second one approves.
      awaitingConfirmRef.current = undefined;
      setConfirmHint(undefined);
      setRefusal(undefined);
      viewTopRef.current = 0;
      setViewTop(0);
      return;
    }
    if (action.kind === "handover") {
      // The key was aimed at the overlay underneath: hand the keys to this card (and lift the typing
      // barrier with it — one gesture, not two). Nothing is decided, and a highlight the person did
      // not put there goes back to `deny`: the NEXT key in flight was aimed at that overlay too (the
      // second ⏎ of a ⏎⏎ meant for the /model picker), and before the tiered default it could only
      // ever decide `deny`. Without this, an edit card that took the screen from a picker approved
      // on ⏎⏎ once it had been up for the arming window.
      demoteUntouchedDefault();
      arrivalBarrierRef.current = false;
      setArrivalHint(false);
      typedRef.current = false;
      setTypedHint(false);
      setRefusal(APPROVAL_ARRIVAL_NOTICE);
      return;
    }
    if (action.kind === "expand") {
      // Ctrl-O only views; it neither clears an arrival/typing barrier nor carries a saved confirmation.
      awaitingConfirmRef.current = undefined;
      setConfirmHint(undefined);
      if (fullViewAvailableRef.current && !browserLoginTakeover) {
        viewScopeRef.current = "request";
        setViewScope("request");
        viewTopRef.current = 0;
        setViewTop(0);
      }
      return;
    }
    if (action.kind === "interrupt") {
      interruptCard();
      return;
    }
    // Rule 8 — anything that is not the confirming Enter disarms the pending confirmation, so a second
    // Enter can never be inherited by a keystroke aimed at something else.
    if (action.kind !== "confirm" && action.kind !== "decide" && awaitingConfirmRef.current !== undefined) {
      awaitingConfirmRef.current = undefined;
      setConfirmHint(undefined);
    }
    if ((action.kind === "decide" || action.kind === "confirm") && action.decision !== SAFE_DECISION
      && (!warningVisibleRef.current || !paintFitsRef.current || !editReviewRef.current.allowed)) {
      // Digits, arrows+Enter, Shift-Tab and persisted confirmations share the same visibility floor.
      // M10K-003 — never render pager-only `v, q or esc back to the choice` copy on the choice screen,
      // where `esc` actually denies. Tell the user how to review hidden lines instead.
      awaitingConfirmRef.current = undefined;
      setConfirmHint(undefined);
      selRef.current = approvalDefaultIndex(opts);
      setSel(selRef.current);
      setRefusal(browserLoginTakeover ? APPROVAL_UNREVIEWABLE_HINT : !paintFitsRef.current ? APPROVAL_WINDOW_TOO_SMALL
        : fullViewAvailableRef.current ? APPROVAL_REVIEW_REQUIRED_HINT : APPROVAL_UNREVIEWABLE_HINT);
      return;
    }
    if (action.kind === "decide" || action.kind === "confirm") {
      // The highlight follows the choice, so a digit (or Esc) reads back as what was chosen — the
      // "Submitting …" line names the highlighted option — and so the Enter that confirms a digit-asked
      // `always` lands on `always`, not on whatever the arrows had highlighted.
      const at = opts.indexOf(action.decision);
      if (at >= 0 && at !== selRef.current) {
        selRef.current = at;
        setSel(at);
      }
      chosenRef.current = true;
    }
    if (action.kind === "decide") {
      decisionPending.current = true;
      onDecide(action.decision);
    } else if (action.kind === "confirm") {
      // Asked, NOT decided: a saved rule outlives this run, so it costs a second, explicit Enter.
      awaitingConfirmRef.current = action.decision;
      setConfirmHint({ decision: action.decision, viaShortcut: action.viaShortcut === true });
      setRefusal(undefined);
    } else if (action.kind === "disarm") {
      // T4b · rule 6 — the user was typing and pressed a navigation key. Spend it on handing the
      // keyboard back to the prompt and move NOTHING: clearing the barrier and moving the highlight
      // used to be the same keystroke, which is how one Tab reached `always`.
      typedRef.current = false;
      setTypedHint(false);
      setRefusal(CONSENT_DISARM_NOTICE);
    } else if (action.kind === "move") {
      // A deliberate navigation gesture with the keyboard already the prompt's: move the highlight.
      typedRef.current = false;
      setTypedHint(false);
      setRefusal(undefined);
      const next = Math.min(Math.max(0, selRef.current + action.delta), opts.length - 1);
      selRef.current = next;
      setSel(next);
      chosenRef.current = true;
    } else if (action.kind === "text") {
      // T4 — hand the user's sentence back rather than swallowing it, and arm the Enter barrier.
      // W5-01 — but hand back what the user SAID. This overlay replaces the composer, so a paste that
      // lands while it is up is delivered here, and the overlay has no paste decoder: the bracketed-
      // paste markers arrive as ordinary printable chunks (Ink strips the ESC, leaving `[200~`).
      // Measured on this component before the fix, pasting `pasted sentence` at a parked `rm -rf`
      // handed the composer `[200~pasted sentence[201~`. A chunk that is nothing BUT markers or escape
      // bytes is not typing at all, so it also must not arm the Enter barrier.
      // P2 — and a terminal mouse report is not the user's text either. The host turns mouse mode off
      // while this card is shown, but a wheel event already in flight arrives here with its ESC
      // stripped (`[<65;10;5M`) and used to land in the draft that goes to the model.
      const spoken = sanitizeStrayPromptText(action.text.replace(NAKED_SGR_MOUSE_REPORT, ""));
      if (spoken === undefined) {
        return;
      }
      if (pagerUnderRef.current) {
        // flow-pager-approval-race — a letter at a card over the pager is a PAGER key: not the draft,
        // not a decision, and proof the person is still aiming at the pager, so the card goes back
        // behind its arrival barrier with a fresh window (approval-covered-pager.ts).
        const routed = coveredPagerKey(spoken);
        arrivalBarrierRef.current = true;
        setArrivalHint(true);
        barrierSinceRef.current = Date.now();
        setRefusal(routed.notice);
        if (routed.closesPager) { onClosePager?.(); }
        return;
      }
      typedRef.current = true;
      setTypedHint(true);
      // Rule 9 — and the digits stop being keys for the rest of this card's life.
      strayTextRef.current = true;
      setStrayHint(true);
      demoteUntouchedDefault();
      setRefusal(undefined);
      onStrayInput?.(spoken);
    } else if (action.kind === "refuse") {
      // Never silent: tell the user why their Enter did not decide.
      setRefusal(action.reason);
    }
  });

  const selected = opts[Math.min(sel, opts.length - 1)] ?? "deny";
  // D4 — past the arrival window Esc denies even before the hand-over (`approvalArrivalWindowPassed`,
  // read from the clock at each keypress); the digits still wait for the hand-over. The `esc` pill
  // follows the window on the motion tick. Known cosmetic gap: with motion off `now` never ticks, so
  // the pill stays hidden after the window although Esc works.
  const escBeforeHandover = approvalArrivalWindowPassed(now - mountAtRef.current);
  const elapsedMs = approvalWaitMs(request.requestedAt, now, mountAtRef.current);
  const waitLabel = formatApprovalWait(elapsedMs);
  // BLOCKER 4 — show the countdown, not just the elapsed clock (a "waiting Ns" line that never says
  // WHEN the dialog gives up reads as open-ended even once it is not). Piggybacks on waitLabel's own
  // <1s reveal delay and freezes with it when motion is off — same clock, one extra fact.
  const countdownLabel = timeoutMs !== undefined && !browserLoginTakeover && opts.includes(SAFE_DECISION)
    ? formatApprovalCountdown(approvalAutoDenyRemainingMs(elapsedMs, now - mountAtRef.current, timeoutMs))
    : undefined;
  const makePills = () => opts.map((opt) => pillOf(opt, {
    // UXC-7: identical cell shape for active + inactive (only color/inverse differ) so the option
    // widths don't JUMP as you tab through — the active row is just the same `[k] label` pill, highlighted.
    // T4 — no bracketed LETTER: a bare letter never decides, and advertising one that does nothing
    // is worse than showing none. F24 — each pill names the key that answers with it (`esc deny`,
    // `1 once`, `2 session`, `3 always`), in every layout, but only while that key works: no key
    // behind the arrival barrier (but Esc once its window has passed, D4), and no digit once stray
    // text has reached the card or while hidden diff/command lines still require review (M10K-003).
    digits: shortcutsArmed && reviewAllowed,
    esc: !arrivalHint || strayHint || escBeforeHandover
  }));
  // No error excerpt: the same complete sanitized notice is measured and painted.
  const visibleError = error === undefined ? undefined : drawnApprovalText(sanitizeApprovalText(error)).replace(/\s+/g, " ").trim();
  // The line under the pills: a notice when there is one (kept in every tier), else the gloss.
  const notice = submitting
    ? `Submitting ${labelOf(selected)}... · esc stop waiting · ctrl-c stop the turn`
    : visibleError !== undefined
      ? `Submission failed: ${visibleError} Choose again to retry.`
      : confirmHint !== undefined
        ? consentConfirmNotice(LABELS[confirmHint.decision], confirmHint.viaShortcut)
        : refusal;
  // `v` (X06) is a key only while the digits are: the card has the keys and nothing was typed at it.
  const viewKey = !browserLoginTakeover && !arrivalHint && !strayHint;
  const commandTruncation = (shown: readonly string[]) => omegaCommandTruncation(
    shownCommandBytes(request.command, shown), Buffer.byteLength(request.command, "utf8")
  );
  const commandHiddenLine = (shown: readonly string[], overflow: number): string => {
    const cut = commandTruncation(shown);
    return `… +${overflow} more line${overflow === 1 ? "" : "s"}${cut !== undefined ? ` · ${cut.notice} · ctrl-o shows the whole command` : viewKey ? " — v to view" : ""}`;
  };
  const makePlan = () => planApprovalCard({
    ...layoutInput,
    pills: makePills(),
    ...(waitLabel !== undefined ? { waitLine: countdownLabel !== undefined ? `${waitLabel} · ${countdownLabel}` : waitLabel } : {}),
    gloss: { text: notice ?? glossOf(selected), notice: notice !== undefined },
    footer: isScriptCard
      ? { full: approvalScriptFooterHint(labelOf(selected), shortcutsArmed, typedHint), tight: approvalScriptFooterHint(labelOf(selected), shortcutsArmed, typedHint) }
      : { full: approvalFooterHint(labelOf(selected), typedHint), tight: approvalTightFooterHint(labelOf(selected), typedHint) },
    ...(!isEdit && !browserLoginTakeover ? { commandHiddenLine } : {}),
    viewKey
  });
  let plan = makePlan();
  // Count the longer labels/gloss as well as the byte notice. Each pass can only shorten the preview;
  // there are at most PREVIEW_LINES rows to remove, so this remains bounded without relaxing the budget.
  if (!isEdit && !browserLoginTakeover && plan.overflow > 0) {
    for (let pass = 0; pass <= PREVIEW_LINES; pass += 1) {
      truncation = commandTruncation(plan.shown);
      const next = makePlan();
      const settled = next.shown.length === plan.shown.length;
      plan = next;
      if (settled) break;
    }
    truncation = commandTruncation(plan.shown);
  }
  const pillCells = makePills();
  const inner = plan.inner;
  const toneColor = (tone: ApprovalDetailTone): string => tone === "add"
    ? theme.success
    : tone === "del"
      ? theme.danger
      : tone === "hunk"
        ? theme.dim
        : tone === "note"
          ? theme.warn
          : theme.muted;
  const requestViewRows: ReadonlyArray<ApprovalDetailRow & { readonly main?: true }> = [
    { text: approvalBodyLabel(cardKind), tone: "hunk" },
    ...displayRequest.command.split("\n").flatMap((l) => wrapWords(l, plan.bodyWidth)).map((text) => ({ text, tone: "plain" as const, main: true as const })),
    ...(displayRequest.detail !== undefined
      ? [{ text: approvalDetailLabel(cardKind), tone: "hunk" as const }, ...layoutDetailRows(displayRequest.detail, plan.bodyWidth, isEdit, cardKind === "orchestration-script")]
      : [])
  ];
  const pendingRows = otherPendingFileEdits.flatMap((pending) => {
    const pendingCommand = sanitizeApprovalText(pending.command);
    const pendingDetail = pending.detail === undefined ? undefined : sanitizeApprovalText(pending.detail);
    const command = pending.maskedSpanCount === undefined && pending.kind !== "orchestration-script"
      ? redactApprovalTextWithCount(pendingCommand).text
      : pendingCommand;
    const detail = pendingDetail === undefined
      ? undefined
      : pending.maskedSpanCount === undefined && pending.kind !== "orchestration-script"
        ? redactApprovalTextWithCount(pendingDetail).text
        : pendingDetail;
    return [
      { text: `next pending file · ${drawnApprovalText(command)}`, tone: "hunk" as const },
      ...(detail === undefined ? [] : layoutDetailRows(drawnApprovalText(detail), plan.bodyWidth, true, false))
    ];
  });
  // `v` normally opens the active request. When other file edits are already parked, it opens the
  // held transaction instead, keeping every write behind its approval while showing the full set.
  const transactionRows: ReadonlyArray<ApprovalDetailRow & { readonly main?: true }> = transactionViewAvailable
    ? [...requestViewRows, { text: "— more pending file changes —", tone: "hunk" as const }, ...pendingRows]
    : requestViewRows;
  const transactionViewOpen = viewScope === "transaction" && transactionViewAvailable;
  fullViewAvailableRef.current = (transactionViewAvailable || plan.anythingHidden || !plan.warningVisible) && !browserLoginTakeover;
  const fullViewRows = transactionViewOpen ? transactionRows : requestViewRows;
  // Measure the exact page (including its actual position string), not a maximum
  // digit-count estimate. Every entry below is painted as its own Text node.
  const viewHeadline = transactionViewOpen ? "Review all pending file changes" : plan.chrome.headline;
  const viewHint = isScriptCard && shortcutsArmed ? `a approve · d deny · ${APPROVAL_FULL_VIEW_HINT}` : APPROVAL_FULL_VIEW_HINT;
  const viewLabel = transactionViewOpen
    ? "pending file changes"
    : isEdit ? (plan.notPreviewed > 0 ? "the change as previewed" : "the whole change") : "the whole request";
  const page = (count: number) => {
    const start = viewTop === undefined ? 0 : Math.max(0, Math.min(viewTop, Math.max(0, fullViewRows.length - count)));
    const position = `${viewLabel} · lines ${start + 1}–${Math.min(fullViewRows.length, start + count)} of ${fullViewRows.length}`;
    const chrome = [viewHeadline, ...(hidden ? [APPROVAL_HIDDEN_TEXT_WARNING] : []),
      ...(maskedSpanCount > 0 ? [formatApprovalMaskedNotice(maskedSpanCount)] : []),
      ...(originLine !== undefined ? [originLine] : []), ...(executionTargetLine !== undefined ? [executionTargetLine] : []), position, viewHint];
    const body = fullViewRows.slice(start, start + count);
    const fits = panelWidth >= 7 && 2 + chrome.reduce((sum, text) => sum + wrappedRows(text, inner), 0)
      + body.reduce((sum, row) => sum + wrappedRows(row.text || " ", plan.bodyWidth), 0) <= approvalCardRowBudget(rows)
      && chrome.every((text) => wrapApprovalText(text, inner).every((row) => approvalCellWidth(row) <= inner))
      && body.every((row) => wrapApprovalText(row.text || " ", plan.bodyWidth).every((text) => approvalCellWidth(text) <= plan.bodyWidth));
    return { start, position, fits };
  };
  let viewRows = Math.min(fullViewRows.length, approvalCardRowBudget(rows));
  while (viewRows > 0 && !page(viewRows).fits) viewRows -= 1;
  const viewPage = page(viewRows);
  const viewStart = viewPage.start;
  fullViewSizeRef.current = { total: fullViewRows.length, page: viewRows };
  // Row identities are positional. Same-looking additions and revisits never
  // stand in for an unseen continuation. Authority and width changes reset them.
  const reviewKey = JSON.stringify([request.id, request.command, request.origin, request.detail, request.takeover, plan.bodyWidth]);
  if (editReviewRef.current.key !== reviewKey) {
    editReviewRef.current = { key: reviewKey, seen: new Set<number>(), allowed: false };
  }
  const review = editReviewRef.current;
  const requiredRows = requestViewRows.flatMap((row, index) => !isEdit || row.main === true
    || row.tone === "add" || row.tone === "del" || row.tone === "note" ? [index] : []);
  // What a key decides on is on the terminal first: the highlight, a pending second Enter, and the rows the
  // review below counts as seen. Frames wait their turn on a slow screen; these do not.
  const { paintPending } = useStdout();
  const shownRows = viewTop === undefined ? plan.body.map((row) => row.text).join("\n") : `${viewStart}+${viewRows}`;
  useLayoutEffect(() => paintPending(), [paintPending, reviewKey, shownRows, sel, confirmHint]);
  useLayoutEffect(() => {
    drawnViewRef.current = viewTop === undefined ? undefined : { top: viewStart, rows: viewRows };
    paintFitsRef.current = viewTop === undefined ? plan.paintFits : viewPage.fits;
    warningVisibleRef.current = (!hidden && maskedSpanCount === 0) || paintFitsRef.current;
    if (viewTop !== undefined && viewPage.fits) {
      for (const index of requiredRows) {
        if (index >= viewStart && index < viewStart + viewRows) review.seen.add(index);
      }
    } else if (viewTop === undefined && plan.paintFits) {
      if (isEdit) {
        for (const index of requiredRows) {
          if (fullViewRows[index]!.main === true ? plan.overflow === 0 : !plan.hidesChanges) review.seen.add(index);
        }
      } else if (!plan.anythingHidden) {
        for (const index of requiredRows) review.seen.add(index);
      }
    }
    review.allowed = browserLoginTakeover ? plan.paintFits : plan.reviewable && plan.notPreviewed === 0
      && requiredRows.every((index) => review.seen.has(index));
    setReviewAllowed((prev) => (prev === review.allowed ? prev : review.allowed));
    if (!review.allowed && opts[selRef.current] !== SAFE_DECISION) {
      selRef.current = approvalDefaultIndex(opts);
      setSel(selRef.current);
      awaitingConfirmRef.current = undefined;
      setConfirmHint(undefined);
    }
  });

  if (viewTop !== undefined) {
    return (
      <Box width={panelWidth} borderStyle="double" borderColor={theme.warn} backgroundColor={theme.panel} flexDirection="column" paddingX={1} flexShrink={0}>
        <Box width={inner} flexShrink={0}>
          <Text wrap="wrap"><Text bold color={theme.warn}>{wrapApprovalText(viewHeadline, inner).join("\n")}</Text></Text>
        </Box>
        {hidden ? <Box width={inner} flexShrink={0}><Text color={theme.warn} wrap="wrap">{wrapApprovalText(APPROVAL_HIDDEN_TEXT_WARNING, inner).join("\n")}</Text></Box> : null}
        {maskedSpanCount > 0 ? <Box width={inner} flexShrink={0}><Text color={theme.warn} wrap="wrap">{wrapApprovalText(formatApprovalMaskedNotice(maskedSpanCount), inner).join("\n")}</Text></Box> : null}
        {originLine !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(originLine, inner).join("\n")}</Text></Box> : null}
        {executionTargetLine !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(executionTargetLine, inner).join("\n")}</Text></Box> : null}
        <Box width={inner} flexShrink={0}>
          <Text color={theme.dim}>{wrapApprovalText(viewPage.position, inner).join("\n")}</Text>
        </Box>
        <Box flexDirection="column" paddingLeft={1} width={inner} flexShrink={0}>
          {fullViewRows.slice(viewStart, viewStart + viewRows).map((row, i) => (
            <Text key={`view-${viewStart + i}`} color={row.main === true ? theme.text : toneColor(row.tone)}>{wrapApprovalText(row.text || " ", plan.bodyWidth).join("\n")}</Text>
          ))}
        </Box>
        <Box width={inner} flexShrink={0}>
          <Text color={theme.dim} wrap="wrap">{wrapApprovalText(viewHint, inner).join("\n")}</Text>
        </Box>
      </Box>
    );
  }

  const chrome = plan.chrome;
  const paintColor = (tone: (typeof plan.body)[number]["tone"]): string => tone === "main" ? theme.text
    : tone === "label" ? theme.dim : tone === "muted" ? theme.muted : tone === "warning" ? theme.warn : toneColor(tone);
  return (
    <Box width={panelWidth} borderStyle="double" borderColor={theme.warn} backgroundColor={theme.panel} flexDirection="column" paddingX={1} flexShrink={0}>
      <Box width={inner} flexShrink={0}><Text bold color={theme.warn} wrap="wrap">{wrapApprovalText(chrome.headline, inner).join("\n")}</Text></Box>
      {chrome.warning !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.warn} wrap="wrap">{wrapApprovalText(chrome.warning, inner).join("\n")}</Text></Box> : null}
      <Box width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(chrome.wait, inner).join("\n")}</Text></Box>
      {chrome.meta.map((line, i) => <Box key={`meta-${i}`} width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(line, inner).join("\n")}</Text></Box>)}
      <Box flexDirection="column" paddingLeft={1} marginTop={chrome.margin} width={inner} flexShrink={0}>
        {plan.body.map((row, i) => <Text key={`body-${i}`} color={paintColor(row.tone)}>{wrapApprovalText(row.text || " ", plan.bodyWidth).join("\n")}</Text>)}
      </Box>
      <Box marginTop={chrome.margin} flexDirection="column" width={inner} flexShrink={0}>
        {chrome.pillGroups.map((group, groupIndex) => (
          <Box key={`pills-${groupIndex}`} width={inner} flexShrink={0}>
            <Text>{group.map((index) => <Text key={opts[index]} color={sel === index ? theme.warn : theme.muted} inverse={sel === index} bold={sel === index}>{wrapApprovalText(pillCells[index]!, inner).join("\n")}</Text>)}</Text>
          </Box>
        ))}
      </Box>
      {chrome.gloss !== undefined ? <Box width={inner} flexShrink={0}>
        <Text color={visibleError !== undefined ? theme.danger : notice !== undefined ? theme.warn : theme.muted} wrap="wrap">{wrapApprovalText(chrome.gloss, inner).join("\n")}</Text>
      </Box> : null}
      <Box marginTop={chrome.margin} flexDirection="column" width={inner} flexShrink={0}>
        <Box width={inner} flexShrink={0}><Text color={theme.dim} wrap="wrap">{wrapApprovalText(chrome.footer, inner).join("\n")}</Text></Box>
        {chrome.tip !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.dim} wrap="wrap">{wrapApprovalText(chrome.tip, inner).join("\n")}</Text></Box> : null}
      </Box>
    </Box>
  );
}

/** Display only origin + path so OAuth query parameters and fragments never enter terminal scrollback. */
export function browserLoginDestination(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") ? sanitizeExternalTerminalText(`${url.origin}${url.pathname}`) : undefined;
  } catch {
    return undefined;
  }
}

import { approvalScriptFooterHint } from "./approval-script-compact.js";
import { asConsentKey } from "../terminal-input-guard.js";
import { useShownMs } from "./use-shown-ms.js";
