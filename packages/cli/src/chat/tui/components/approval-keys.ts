import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import {
  type ConsentGesture,
  type ConsentKey,
  type ConsentShortcutArm,
  consentGesture,
  consentShortcutsArmed,
  safeDefaultIndex
} from "../consent-gesture.js";
import { approvalEnterDefault, type ApprovalTierInput } from "./approval-default-tier.js";
import { formatSteerAtApprovalNotice } from "../busy-input-policy.js";

/**
 * What each key means at an approval card — one concern, no Ink and no React: the option menu and its
 * order (T4b rule 7), the digit shortcuts (F24, consent rule 9), and the pure key reducer
 * {@link approvalAction} that `ApprovalOverlay` routes every keystroke through. Kept apart from the
 * component so the whole key matrix is testable without mounting a terminal; `ApprovalOverlay.tsx`
 * re-exports every public name here, so existing importers are unchanged.
 */

/**
 * T4b · rule 7 — HOW MUCH each decision grants, and therefore the menu order. This record is the single
 * source of truth: the option lists below are DERIVED from it by sorting, so the menu is ordered
 * least-permissive first by construction and a future edit to the literal cannot silently re-order it.
 *
 * That ordering is load-bearing, not cosmetic. The prompt opens on the safe option (`deny`, rank 0), so
 * with escalating ranks the most permissive option is the FARTHEST from where the prompt opens and no
 * key moves from the opening index toward a grant. The old order (`once · session · always · deny`) put
 * `always` immediately beside the opening index, which is how one Tab reached a SAVED always-allow.
 */
export const APPROVAL_PERMISSION_RANK = {
  deny: 0,
  once: 1,
  session: 2,
  always: 3
} as const satisfies Record<TuiApprovalDecision, number>;

/** Options whose grant OUTLIVES this run — rule 8 makes each take a second, explicit Enter. */
export const PERSISTED_DECISIONS: readonly TuiApprovalDecision[] = ["always"] as const;

/** Sort any subset into menu order: least permissive first. */
function byPermission(opts: readonly TuiApprovalDecision[]): readonly TuiApprovalDecision[] {
  return [...opts].sort((a, b) => APPROVAL_PERMISSION_RANK[a] - APPROVAL_PERMISSION_RANK[b]);
}

const ALL_OPTS: readonly TuiApprovalDecision[] = byPermission(
  Object.keys(APPROVAL_PERMISSION_RANK) as readonly TuiApprovalDecision[]
);
const OPTS_NO_ALWAYS: readonly TuiApprovalDecision[] = ALL_OPTS.filter((option) => option !== "always");
const BROWSER_LOGIN_OPTS: readonly TuiApprovalDecision[] = byPermission(["once", "deny"]);

/**
 * F24 · consent rule 9 — the one-key answers, like Claude Code and Codex: `1` once, `2` session, `3`
 * always (which still takes Enter to confirm, rule 8). FIXED per decision, never positional, so a
 * digit means the same grant on every card — renumbering a subset would let `2` mean `always` on a
 * card that does not offer `session`. A digit whose decision the card does not offer is not a key at
 * all (it stays text). `deny` has no digit: Esc is its key.
 */
export const APPROVAL_SHORTCUT_DIGITS: Readonly<Partial<Record<TuiApprovalDecision, string>>> = {
  once: "1",
  session: "2",
  always: "3"
};

/** {@link APPROVAL_SHORTCUT_DIGITS} inverted: the digit → decision map the consent gesture reads. */
const APPROVAL_SHORTCUT_KEYS: Readonly<Record<string, TuiApprovalDecision>> = Object.fromEntries(
  Object.entries(APPROVAL_SHORTCUT_DIGITS).map(([decision, digit]) => [digit, decision as TuiApprovalDecision])
);

/** The key a card advertises on an option's pill, or undefined when that key would not work now. */
export function approvalOptionKey(
  option: TuiApprovalDecision,
  shown: { readonly digits: boolean; readonly esc: boolean }
): string | undefined {
  if (option === SAFE_DECISION) {
    return shown.esc ? "esc" : undefined;
  }
  return shown.digits ? APPROVAL_SHORTCUT_DIGITS[option] : undefined;
}

export function approvalOptionsForRequest(request: TuiApprovalRequest): readonly TuiApprovalDecision[] {
  if (request.takeover?.kind === "browser_login_takeover") {
    return BROWSER_LOGIN_OPTS;
  }
  if (request.allowedDecisions !== undefined) {
    const allowed = new Set(request.allowedDecisions);
    // Filtered out of ALL_OPTS, never out of the caller's array: the menu order is OURS (rule 7), so a
    // request that lists its decisions most-permissive-first cannot re-create the one-keystroke trap.
    const options = ALL_OPTS.filter((decision) => allowed.has(decision));
    return options.length > 0 ? options : ["deny"];
  }
  return request.allowPermanent === false ? OPTS_NO_ALWAYS : ALL_OPTS;
}

/**
 * The consent keys plus Ctrl. Ink delivers Ctrl-C as `c` with `key.ctrl` (the app runs with
 * `exitOnCtrlC: false`), so without the flag a Ctrl-C at this card was the LETTER c: appended to the
 * draft, arming the Enter barrier, and stopping nothing.
 */
type ApprovalKey = ConsentKey & { readonly ctrl?: boolean; readonly shift?: boolean };

export type ApprovalAction =
  | { readonly kind: "decide"; readonly decision: TuiApprovalDecision }
  /**
   * Ctrl-C — "stop": deny this card (the safe outcome, like Esc) AND interrupt the turn. Esc only
   * answers the card, so the model carries on and may ask again; Ctrl-C is the one key that stops a
   * turn which is blocked on an approval, because the global Ctrl-C handler is inactive while the card
   * owns the keyboard.
   */
  | { readonly kind: "interrupt" }
  /**
   * Ctrl-O — show the whole command on a card that shows only part of it, or fold it again. It decides
   * nothing, so no barrier holds it.
   */
  | { readonly kind: "expand" }
  /**
   * T4b · rule 8 — a PERSISTED grant (`always`) asking for its second Enter. Nothing is decided yet;
   * the overlay arms the confirmation and says so. A saved rule survives the session, so it does not
   * get to ride the same single keystroke that runs a command once.
   */
  | { readonly kind: "confirm"; readonly decision: TuiApprovalDecision; readonly viaShortcut?: true }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  /**
   * The card took the keyboard from another overlay and this is the first non-text key since: it was
   * aimed at THAT overlay, so it is spent handing the keys to the card and decides nothing (see
   * ApprovalOverlay's `preempted` prop).
   */
  | { readonly kind: "handover" }
  /**
   * T4b · rule 6 — the first navigation key after typing. It lifts the Enter barrier and moves NOTHING,
   * so a typed sentence plus one reflex keystroke leaves the highlight on the safe option.
   */
  | { readonly kind: "disarm" }
  /**
   * T4 — printable input that is NOT a decision. The overlay keeps it so the sentence the user was
   * typing survives the approval instead of being eaten by it.
   */
  | { readonly kind: "text"; readonly text: string }
  /**
   * T4 — a gesture the gate REFUSES, with the reason to show the user. Today: Enter arriving after
   * the user has been typing at the prompt. Never silent — a barrier the user cannot see is a barrier
   * they will fight rather than learn.
   */
  | { readonly kind: "refuse"; readonly reason: string }
  | { readonly kind: "noop" };

/** The decision this gate falls back to — the recoverable one. Esc chooses it, and it is what the
 *  overlay opens highlighted, so a decision made without reading can only ever be the safe one. */
const SAFE_DECISION: TuiApprovalDecision = "deny";

/** Index of the SAFE option: `deny` when offered, else the FIRST (least permissive) option — the
 *  menu is ordered by {@link APPROVAL_PERMISSION_RANK}, so the grants are always farther away. It is
 *  where a card goes back to when stray text reaches an untouched default (see ApprovalOverlay). */
export function approvalDefaultIndex(opts: readonly TuiApprovalDecision[]): number {
  return safeDefaultIndex(opts, SAFE_DECISION);
}

/**
 * Index the overlay OPENS on — the tiered default (`approval-default-tier.ts`): `once` for a reversible,
 * workspace-contained action, the safe option for everything else. Falls back to the safe index when the
 * tier's pick is not on the menu, so no card can open on a grant it does not offer.
 */
export function approvalOpeningIndex(opts: readonly TuiApprovalDecision[], request: ApprovalTierInput): number {
  const at = opts.indexOf(approvalEnterDefault(request));
  return at >= 0 ? at : approvalDefaultIndex(opts);
}

/**
 * Shown when an Enter lands on an untouched `once` highlight before the card is armed (consent rule 9's
 * window, an arrival barrier, or stray text): the card may have appeared under an Enter meant for the
 * composer, so that Enter is not consent. Nothing was decided; the next Enter is.
 */
export function approvalUnarmedEnterNotice(label: string): string {
  return `this card just opened, so that Enter did not decide — press enter again for “${label}”, or esc to deny`;
}

/**
 * Pure key dispatch for the approval overlay — exported so the keystroke matrix
 * (Esc, Enter, arrows, stray typing) is testable without mounting Ink + a fake stdin.
 *
 * ── T4 · WHY BARE LETTERS NO LONGER DECIDE ──────────────────────────────────────────────────────
 *
 * This overlay used to bind bare `o`/`s`/`a`/`d` to run / allow-for-session / allow-always / deny,
 * with no barrier between the prompt and the keyboard. An approval appears ASYNCHRONOUSLY, so it
 * routinely lands while the user is mid-sentence — and the next thing they type makes the security
 * decision for them. Reproduced against a real parked `rm -rf`:
 *
 *   "ok do this instead"          → the leading `o` APPROVED and ran it
 *   "stop, run the tests first"   → the `s` approved it for the whole session
 *   "actually never mind …"       → the `d` in "mind" silently DENIED
 *
 * In the first case the file survived only because `rm` happens to sit on the sandbox denylist — a
 * backstop that does not exist for the many other commands this gate is here to protect. A letter
 * inside a sentence is not consent, so letters are now inert: the decision requires navigation plus
 * Enter, or Esc to deny. This is the model codex and Claude Code both use for their approval lists.
 *
 * Stray printable input is returned as `text` rather than dropped, so the user's actual message is
 * handed back to the composer once the approval clears (see ApprovalOverlay's `onStrayInput` prop).
 *
 * Making letters inert is only HALF the fix, and shipping only that half left the gate open: "type a
 * sentence, press Enter" is how you send a message, so a bare Enter still let prose decide. Measured
 * with letters already inert, against a real parked `rm -rf`: typing "ok do this instead" and pressing
 * Enter APPROVED AND RAN IT. So Enter is refused while `typed` is set — see {@link consentGesture},
 * which owns the rule for every security prompt.
 *
 * ── T4b · AND WHY ONE REFLEX KEY NO LONGER REACHES `always` ─────────────────────────────────────
 *
 * That fix left a bigger hole than the one it closed. The barrier could be cleared by any navigation
 * key, and that same key ALSO moved the highlight — off `deny` (the last option) and, because Tab
 * wrapped where the arrows clamped, onto `always`. Measured on the real binary against a parked
 * `chmod -R 777`: type a sentence, Tab, Enter → approved as `always` (a SAVED rule) and the victim
 * file went 0o600 → 0o777. Tab is the completion key and ↑ is the history key of the composer this
 * overlay replaces, so that is a gesture users produce by reflex.
 *
 * Now: the menu is ordered least-permissive first (`deny · once · session · always`, derived from
 * {@link APPROVAL_PERMISSION_RANK}), Tab clamps like every other key, the first navigation key after
 * typing is spent DISARMING and moves nothing, and `always` — the only grant that outlives the run —
 * takes a second, explicit Enter.
 *
 * ── F24 · AND WHY AN ARMED DIGIT NOW DOES DECIDE ───────────────────────────────────────────────
 *
 * All of that made the card safe and, measured in a persona simulation, hard to answer: people pressed
 * → without Enter, typed "once", pressed Tab, and the card sat until it timed out. `1`/`2`/`3` now
 * answer in one key ({@link APPROVAL_SHORTCUT_DIGITS}) — but only when the card is ARMED (consent rule
 * 9): on screen for 600 ms, no stray text since it appeared, and past any arrival barrier. None of the
 * sentences above contains a digit, and a digit that ends one ("run step 1") arrives inside the window
 * or after other typing, where it is still text. `3` (always) only asks; Enter confirms it.
 *
 * And Esc passes the arrival barrier once the person has typed at the card (F20): the typing proves
 * the card has their attention, and spending that Esc left the card up looking stuck. Esc's outcome is
 * deny, the safe side, so letting it through can never grant anything. For the same reason a deny (Esc,
 * or Enter with deny highlighted) passes once the card has been up past {@link APPROVAL_ARRIVAL_BARRIER_MS}
 * (D4); every other key still waits for the hand-over.
 *
 * @param typed whether the user has typed since this prompt opened or since their last navigation
 *   gesture. Callers MUST track this in a ref, not React state (state lags a commit, so a character
 *   followed immediately by Enter would be judged against a stale `false`).
 * @param awaitingConfirm the persisted decision currently holding its second Enter, if any.
 * ── TIERED DEFAULT · AN UNTOUCHED GRANT HIGHLIGHT NEEDS AN ARMED ENTER ───────────────────────────
 *
 * A card may now OPEN on `once` (approval-default-tier.ts: an edit inside the workspace). That makes a
 * bare Enter a grant, so an Enter on a highlight the person never moved decides only when the card is
 * ARMED — the same test rule 9 applies to digits: on screen for 600 ms, no stray text, no arrival
 * barrier. Earlier, it is refused visibly and decides nothing. A highlight the person moved (or a
 * digit chose) is theirs, and Enter commits it as before.
 *
 * @param arm rule 9's arming state for THIS keystroke (read from refs and the clock at the keypress).
 *   Omitted ⇒ no digit shortcuts and no arrival barrier: every digit is text, as before F24.
 * @param highlightChosen whether the person put the highlight where it is (moved it, or a digit chose).
 *   False on a card still sitting on its opening default. Default true (callers without a tiered
 *   default: Enter commits the highlight, as before).
 * @param sessionChord X07 — Shift+Tab answers `session` on this card (a file-edit card, where `session`
 *   is "allow edits this session", the switch Shift+Tab flips over the composer). It is that option's key
 *   exactly like its digit `2`, under the same arming (rule 9); an unarmed Shift+Tab navigates as before.
 */
export function approvalAction(
  ch: string,
  key: ApprovalKey,
  sel: number,
  opts: readonly TuiApprovalDecision[],
  typed = false,
  awaitingConfirm?: TuiApprovalDecision,
  arm?: ConsentShortcutArm,
  highlightChosen = true,
  sessionChord = false,
  scriptLetters = false
): ApprovalAction {
  // A control chord is never the user's text and never a consent gesture: Ctrl-C stops, every other
  // chord (Ctrl-T pager, …) is inert here rather than a letter in the draft; Ctrl-S only says it cannot steer. Ctrl-C is
  // NOT held by the arrival barrier: its outcome is deny + stop, the safe direction whatever it was
  // aimed at, and making "stop" take two presses is the trap the barrier exists to avoid.
  if (key.ctrl === true) {
    if (ch === "s") {
      // OMEGA-QA-003 — every ⌃S outcome is visible: say why nothing was steered.
      return { kind: "refuse", reason: formatSteerAtApprovalNotice() };
    }
    return ch === "c" ? { kind: "interrupt" } : ch === "o" ? { kind: "expand" } : { kind: "noop" };
  }
  if (sessionChord && key.tab === true && key.shift === true && opts.includes("session")) {
    const asDigit = approvalAction(APPROVAL_SHORTCUT_DIGITS.session!, {}, sel, opts, typed, awaitingConfirm, arm, highlightChosen);
    if (asDigit.kind === "decide") {
      return asDigit;
    }
  }
  const letter = scriptLetters ? scriptLetterDecision(ch, key, opts, typed, arm) : undefined;
  if (letter !== undefined) return { kind: "decide", decision: letter };
  const gesture = consentGesture(ch, key, sel, opts, typed, {
    persisted: PERSISTED_DECISIONS,
    ...(awaitingConfirm !== undefined ? { awaiting: awaitingConfirm } : {})
  }, { keys: APPROVAL_SHORTCUT_KEYS, armed: arm !== undefined && consentShortcutsArmed(arm) });
  const action = approvalActionOf(gesture);
  // The first non-text key after a preempting arrival was aimed at the overlay underneath: spend it on
  // handing the keys to this card. Typing still reaches the draft (and never decides). Only a DENY gets
  // past the barrier, and only when the card already has the person's attention: Esc after typing at it
  // (F20), or — once the arrival window has passed — Esc, or Enter on the highlighted deny (D4).
  const escAfterTyping = key.escape === true && arm?.strayText === true;
  if (arm?.arrivalBarrier === true && action.kind !== "text" && action.kind !== "noop" && !escAfterTyping
    && !(approvalArrivalWindowPassed(arm.shownMs) && isSafeDecision(action))) {
    return { kind: "handover" };
  }
  // Tiered default — an Enter that would GRANT the untouched opening highlight must come from an armed
  // card. (Deny needs no arming: a stray Enter that denies is the recoverable outcome, as ever.)
  const grantsByEnter = key.return === true
    && (action.kind === "decide" || action.kind === "confirm")
    && action.decision !== SAFE_DECISION;
  if (grantsByEnter && !highlightChosen && !(arm !== undefined && consentShortcutsArmed(arm))) {
    return { kind: "refuse", reason: approvalUnarmedEnterNotice(action.decision) };
  }
  return action;
}

/**
 * D4 — how long, from when a preempting card appeared, even a DENY is held by its arrival barrier. The
 * barrier exists for keys already in flight when the card took the keyboard (↓↓⏎ aimed at a picker, an
 * Esc aimed at the pager): a planned burst plus the reaction to an unexpected overlay fits inside it.
 * An Esc that arrives later was aimed at the card the person has been looking at — spending it left a
 * card that had been up for two minutes answering its first Esc with "that key was not used".
 *
 * The window lets ONLY the deny direction through. Arrows, Tab and Enter on any other option stay
 * hand-over keys, and digits stay text, until the first hand-over, however long the card has been up:
 * the model and session pickers use 1-9 as quick-pick keys, so a digit that lands two seconds after a
 * card took over a picker may still have been aimed at the picker, and letting it through turned one
 * such `2` into a session-scope grant (review of the stuck-states lane, PTY spec digitpick: lane 3/3).
 * Deny is the recoverable outcome, so a late deny can never grant anything.
 */
export const APPROVAL_ARRIVAL_BARRIER_MS = 1_500;

/**
 * Has THIS keystroke arrived after the arrival window (so a deny may pass the barrier)? `shownMs` is
 * read from the clock at the keypress, like rule 9's arming. A clock that cannot be read says no (the
 * safe side: one spent key).
 */
export function approvalArrivalWindowPassed(shownMs: number): boolean {
  return Number.isFinite(shownMs) && shownMs >= APPROVAL_ARRIVAL_BARRIER_MS;
}

/** A decision in the safe direction: the card's deny (Esc, or Enter with deny highlighted). */
function isSafeDecision(action: ApprovalAction): boolean {
  return action.kind === "decide" && action.decision === SAFE_DECISION;
}

/** A consent gesture in this card's vocabulary. */
function approvalActionOf(gesture: ConsentGesture<TuiApprovalDecision>): ApprovalAction {
  switch (gesture.kind) {
    // Esc denies — the safe outcome, and a control key no sentence can produce.
    case "cancel":
      return { kind: "decide", decision: SAFE_DECISION };
    case "commit":
      return { kind: "decide", decision: gesture.option };
    case "confirm":
      return gesture.viaShortcut === true
        ? { kind: "confirm", decision: gesture.option, viaShortcut: true }
        : { kind: "confirm", decision: gesture.option };
    case "move":
      return { kind: "move", delta: gesture.delta };
    case "disarm":
      return { kind: "disarm" };
    case "text":
      return { kind: "text", text: gesture.text };
    case "refuse":
      return { kind: "refuse", reason: gesture.reason };
    default:
      return { kind: "noop" };
  }
}

/** The option Esc chooses and the card opens on — exported for the overlay's own rendering. */
export { SAFE_DECISION as APPROVAL_SAFE_DECISION };

/**
 * The one-key letters of an orchestration-script card: `a` approves once and `d` denies. They follow the arming of
 * the digits exactly (consent rule 9, see {@link consentShortcutsArmed}): on screen for the arming window, no text
 * typed or pasted at the card, no arrival barrier. Anywhere else they are text, so a sentence that starts with
 * `a` or `d` does not decide.
 */
function scriptLetterDecision(
  ch: string,
  key: ApprovalKey,
  opts: readonly TuiApprovalDecision[],
  typed: boolean,
  arm: ConsentShortcutArm | undefined
): TuiApprovalDecision | undefined {
  if (arm === undefined || !consentShortcutsArmed(arm) || typed || key.meta === true) return undefined;
  const decision = ch === "a" ? "once" : ch === "d" ? SAFE_DECISION : undefined;
  return decision !== undefined && opts.includes(decision) ? decision : undefined;
}
