/**
 * T4 — what counts as CONSENT at a security prompt.
 *
 * One concern: given a keystroke and the prompt's current state, decide whether the user just made a
 * deliberate choice, moved the highlight, said something to the agent, or did something the prompt
 * must visibly refuse. Both security overlays (the command-approval gate and the first-run directory
 * trust ceremony) route every key through here, so "who is allowed to decide" is defined ONCE instead
 * of being re-invented per overlay — which is how the defect below shipped twice.
 *
 * ── THE DEFECT THIS EXISTS TO PREVENT ───────────────────────────────────────────────────────────
 *
 * These prompts appear ASYNCHRONOUSLY. They land while the user is mid-sentence, and they REPLACE the
 * composer, so whatever the user types next is delivered to the prompt rather than to their message.
 * When a prompt binds bare letters, the user's sentence answers it. Reproduced on the real binary
 * against a parked `rm -rf`:
 *
 *   "ok do this instead"          → the leading `o` APPROVED and ran it
 *   "stop, run the tests first"   → the `s` approved it for the whole session
 *   "actually never mind …"       → the `d` in "mind" silently DENIED
 *   "stop, run the tests first"   → at the trust ceremony, fired SEVEN decisions, settling on trusted
 *
 * Making letters inert is only half the fix. "Type a sentence, press Enter" is how you send a message,
 * so a prompt that decides on a bare Enter still lets prose decide — measured: with letters already
 * inert, "ok do this instead" + Enter approved and ran the `rm -rf`. Consent therefore requires a
 * gesture that typing a message cannot produce:
 *
 *   1. Letters never decide. They are the user talking; they are handed back for the composer.
 *   2. Enter decides ONLY when the user has not been typing at the prompt. Typing arms a barrier that
 *      Enter cannot pass. So no amount of typing — with or without a trailing Enter, however many
 *      times — can produce a decision.
 *   3. The barrier is REFUSED VISIBLY, never silently. The user is told why their Enter did nothing.
 *   4. Esc is always honored, because every caller maps Esc to its SAFE outcome (deny / run reduced).
 *      It is a control key no sentence can produce, and it can only ever choose the recoverable side.
 *   5. Callers open on the SAFE option (see {@link safeDefaultIndex}), so even a decision made without
 *      reading is the recoverable one.
 *
 * ── THE HOLE THAT SURVIVED THAT FIX (T4b) ───────────────────────────────────────────────────────
 *
 * Rules 1–5 shipped, and one reflex keystroke still reached the MOST permissive option. Reproduced on
 * the real binary against a parked `chmod -R 777` (victim file 0o600 → 0o777):
 *
 *   type a sentence, then Tab (or ↑, or ←), then Enter  →  APPROVED as `always` — a SAVED rule
 *
 * Three separate mistakes composed into that:
 *
 *   a. ONE keystroke both cleared the typing barrier AND moved the highlight, so the "I am driving the
 *      prompt now" act and the "choose that option" act were the same act.
 *   b. Tab WRAPPED at the end of the menu (`delta = sel < last ? +1 : -1`) while the arrows clamped, so
 *      from the opening index it stepped BACKWARD into the neighbouring option.
 *   c. The menu was ordered `once · session · always · deny`, so the option neighbouring the safe
 *      opening index was `always` — the durable, saved grant.
 *
 * Tab is the completion key and ↑ is the history key in the composer this prompt REPLACES, so "type,
 * then reflexively Tab/↑, then Enter" is a gesture users produce without deciding anything. Three rules
 * now stand between prose and a grant, and each one alone would have closed the reproduction:
 *
 *   6. DISARM AND MOVE ARE SEPARATE ACTS. While the barrier is armed a navigation key produces
 *      {@link ConsentGesture} `disarm`: it hands the keyboard back to the prompt and moves NOTHING. The
 *      highlight therefore still sits on the safe option the prompt opened on, so a typed sentence plus
 *      any ONE keystroke plus Enter takes the safe outcome. Choosing costs a SECOND, aimed keystroke.
 *   7. CLAMP, NEVER WRAP, AND ORDER THE MENU BY ESCALATING PERMISSION. Tab clamps exactly like ↓/→, and
 *      callers list options least-permissive FIRST (see {@link safeDefaultIndex}), so no key moves from
 *      the opening index toward a grant, and the most permissive option is the FARTHEST one.
 *      THE DIRECTORY TRUST CARD IS THE EXCEPTION to this rule and to rule 5 (TUI-B08, X16; lead rulings 270
 *      and 307). It lists "trust this directory" FIRST, and it opens on "run reduced" wherever this session
 *      runs reduced (`trustCardOpensOn` in TrustPrompt.tsx), so one Enter on the opening option cannot widen
 *      it. An undecided directory is reduced, so every launch card opens there; `/trust` opens on "trust"
 *      only in a session the trust predicate trusts with nothing saved `reduced`, where one Enter on it
 *      grants nothing new. Tab still clamps, typing still moves its highlight to "run reduced", and rule 6
 *      still holds, so the T4b guarantee holds on this card too.
 *   8. A GRANT THAT PERSISTS COSTS A SECOND, EXPLICIT ENTER. `always` outlives the run it was given in,
 *      so Enter on it returns `confirm`, not `commit`; only a second Enter on the same option commits it.
 *      See {@link ConsentConfirmState}. THE DIRECTORY TRUST CARD IS THE EXCEPTION (TUI-B08, X16): it
 *      passes no {@link ConsentConfirmState}, and saving is its separate "remember" toggle (Space, armed
 *      by rule 9; typed or pasted text locks it off) followed by the same single Enter. That second Enter
 *      was the one the user meant for their message.
 *
 * This is the shape codex and Claude Code both use for destructive confirmations: a select list driven
 * by arrows plus an explicit confirm, never a bare letter bound to a verb.
 *
 * ── F24 · ONE-KEY ANSWERS, ONLY ONCE THE PROMPT IS ARMED ────────────────────────────────────────
 *
 * Rules 1–8 made the prompt safe and, measured with a persona simulation, hard to answer: people
 * pressed → without Enter, typed "once", pressed Tab, and the card sat until its timeout. Claude Code
 * and Codex answer with one key. A prompt may now opt into DIGIT shortcuts, under a rule that keeps
 * the T4 guarantee (prose cannot decide):
 *
 *   9. A DIGIT DECIDES ONLY WHEN THE PROMPT IS ARMED ({@link consentShortcutsArmed}): it has been on
 *      screen for {@link CONSENT_SHORTCUT_ARM_MS}, NO stray text has reached it since it appeared, and
 *      no arrival barrier is up. Digits, not letters: "ok do this instead" contains no digit, and a
 *      digit that is the tail of a sentence ("run step 1") lands inside the window or after other
 *      typing — either way it is handed back as text exactly as before. A PASTED digit is not a
 *      keypress either: the caller counts a bracketed-paste marker as stray text, so the lone `1` that
 *      Ink delivers between `[200~` and `[201~` is text. Rule 8 still holds: a digit on a persisted
 *      grant only ASKS; the second step is Enter, never the same digit (a held key repeats).
 *
 * Every rule here is a PURE function so the keystroke contract is testable without driving Ink stdin.
 */

/** The subset of Ink's key flags that can constitute a gesture. */
export interface ConsentKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly tab?: boolean;
  /** Alt/Meta held (Ink strips the ESC of `ESC 1` and reports `1` + meta): never a shortcut. */
  readonly meta?: boolean;
}

/**
 * What a keystroke means at a security prompt.
 *
 * `commit` and `cancel` are the only two outcomes that decide anything; `cancel` is always the caller's
 * safe outcome. `confirm` is a decision ASKED FOR but not yet made (rule 8). `text` is the user talking
 * and must be preserved. `refuse` and `disarm` MUST be surfaced to the user — they are the barrier
 * explaining itself and then standing down.
 */
export type ConsentGesture<T> =
  | { readonly kind: "commit"; readonly option: T }
  /** A persisted grant asking for its second Enter. The caller shows the notice and arms
   *  {@link ConsentConfirmState.awaiting}; it must NOT decide anything yet. `viaShortcut` — a digit
   *  asked (rule 9), so the caller must also move the highlight onto `option` for Enter to confirm it. */
  | { readonly kind: "confirm"; readonly option: T; readonly viaShortcut?: true }
  | { readonly kind: "cancel" }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  /** Rule 6 — the first navigation key after typing: lift the barrier, move NOTHING. */
  | { readonly kind: "disarm" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "refuse"; readonly reason: string }
  | { readonly kind: "noop" };

/** Shown when Enter is blocked because the user has been typing at the prompt. */
export const CONSENT_TYPING_REFUSAL =
  "you were typing, so Enter did not decide — press ↑/↓ once to give this prompt the keys, then choose";

/**
 * Shown when a navigation key is spent lifting the typing barrier (rule 6). It says the highlight did
 * NOT move, because a user who believes their Tab moved the selection is a user who will press Enter
 * on an option they never chose.
 */
export const CONSENT_DISARM_NOTICE =
  "this prompt has the keys now — the choice did NOT move · ↑/↓ to choose, enter to confirm";

/**
 * Shown when a PERSISTED grant asks for its second step (rule 8). `viaShortcut` — the ask came from a
 * digit (rule 9), so no Enter has been pressed yet and "once more" would misdescribe the gesture.
 */
export function consentConfirmNotice(label: string, viaShortcut = false): string {
  // GATE-CT-011 — "would be", not "is": nothing has been saved at this point. A reader who did not
  // read the row must be able to tell from this line alone that they are mid-gesture, not refused.
  const ask = viaShortcut ? "press enter to confirm it" : "press enter once more to confirm it";
  // F24 review — not "any other key to back out": at a prompt with digit shortcuts, `1`/`2` here answer
  // once/session rather than doing nothing. What EVERY other key does is skip the save, so say only that.
  return `“${label}” would be saved and outlive this run — ${ask}, or any other key to skip saving it (nothing is saved yet)`;
}

/** {@link consentConfirmNotice} for a card with one or two rows to spare. */
export function consentConfirmMiniNotice(label: string): string {
  return `⏎ again saves “${label}” · other keys skip`;
}

/**
 * Rule 9 — how long a prompt must have been ON SCREEN before a digit may decide. It is measured from
 * when the prompt appeared (never from when the request was raised: a queued card's request is old, and
 * would be armed the instant it was revealed). Long enough that the tail of a sentence the user was
 * typing when the prompt landed arrives inside it; short against the time it takes to read a card.
 */
export const CONSENT_SHORTCUT_ARM_MS = 600;

/** Rule 9 — everything that decides whether the digit shortcuts are armed. */
export interface ConsentShortcutArm {
  /** Ms the prompt has been on screen, read from the clock AT THE KEYPRESS (not a render mirror). */
  readonly shownMs: number;
  /** Stray text has reached the prompt since it appeared — typed, or PASTED (a paste is never a
   *  keystroke, so its bracketed-paste marker alone sets this). Unlike the Enter barrier, a navigation
   *  key never clears this: once the user has typed at the prompt, digits stay text for its lifetime. */
  readonly strayText: boolean;
  /** The prompt opened over another overlay and has not yet been handed the keys. */
  readonly arrivalBarrier: boolean;
}

/** Rule 9 — are the digit shortcuts live for this keystroke? Pure. */
export function consentShortcutsArmed(arm: ConsentShortcutArm): boolean {
  return Number.isFinite(arm.shownMs)
    && arm.shownMs >= CONSENT_SHORTCUT_ARM_MS
    && !arm.strayText
    && !arm.arrivalBarrier;
}

/** Rule 9 — a prompt's digit shortcuts, and whether they are armed for THIS keystroke. */
export interface ConsentShortcuts<T> {
  /** Single digit → the option it chooses. A digit whose option is not on offer is not a shortcut. */
  readonly keys: Readonly<Record<string, T>>;
  /** From {@link consentShortcutsArmed}. False ⇒ every digit is text, exactly as without shortcuts. */
  readonly armed: boolean;
}

/** The option a keystroke chooses under rule 9, or undefined when it is not an armed shortcut. */
function shortcutOption<T>(
  ch: string,
  key: ConsentKey,
  opts: readonly T[],
  typed: boolean,
  shortcuts: ConsentShortcuts<T> | undefined
): T | undefined {
  if (shortcuts === undefined || !shortcuts.armed || typed || key.meta === true || !/^[0-9]$/u.test(ch)) {
    return undefined;
  }
  const option = Object.prototype.hasOwnProperty.call(shortcuts.keys, ch) ? shortcuts.keys[ch] : undefined;
  return option !== undefined && opts.includes(option) ? option : undefined;
}

/**
 * Rule 8 — which options persist beyond the run they are granted in, plus which one is currently
 * holding its second Enter. Omitted entirely ⇒ no option persists and every Enter commits directly.
 */
export interface ConsentConfirmState<T> {
  /** Options whose grant OUTLIVES this run (`always`): they take a second Enter. The directory trust card passes
   *  none; it saves through its "remember" toggle (rule 8). */
  readonly persisted: readonly T[];
  /** The option whose second Enter is currently armed. The caller sets it from a `confirm` gesture and
   *  MUST clear it on any other gesture, so the confirmation cannot be inherited by a different key. */
  readonly awaiting?: T;
}

/** True for the keys that drive the highlight — the ones rule 6 spends on disarming. */
function isNavigationKey(key: ConsentKey): boolean {
  return key.tab === true
    || key.upArrow === true
    || key.downArrow === true
    || key.leftArrow === true
    || key.rightArrow === true;
}

/**
 * Map one keystroke to a gesture.
 *
 * @param typed whether the user has typed at this prompt since it opened or since their last
 *   navigation gesture. When true, Enter is refused rather than honored — this is the barrier that
 *   stops a typed sentence plus its trailing Enter from deciding — and the next navigation key is
 *   spent lifting the barrier rather than moving the highlight (rule 6). It must be tracked in a REF,
 *   not React state: state is a commit behind, so a character followed immediately by Enter would be
 *   evaluated against a stale `false` and decide after all (the same staleness class as T1).
 * @param confirm rule 8 — the persisted options and the one currently awaiting its second Enter.
 * @param shortcuts rule 9 — the prompt's digit shortcuts and whether they are armed. Omitted ⇒ no
 *   shortcuts: every digit is text, exactly as before rule 9 existed.
 */
export function consentGesture<T>(
  ch: string,
  key: ConsentKey,
  sel: number,
  opts: readonly T[],
  typed: boolean,
  confirm?: ConsentConfirmState<T>,
  shortcuts?: ConsentShortcuts<T>
): ConsentGesture<T> {
  // Esc is always honored: callers map it to their safe outcome, so it can only ever choose the
  // recoverable side, and no sentence can produce it.
  if (key.escape === true) {
    return { kind: "cancel" };
  }

  if (key.return === true) {
    if (typed) {
      return { kind: "refuse", reason: CONSENT_TYPING_REFUSAL };
    }
    const option = opts[sel];
    if (option === undefined) {
      return { kind: "noop" };
    }
    // Rule 8 — a grant that outlives this run is not committed by the same single Enter that runs a
    // command once. The first Enter ASKS; only a second Enter on the same option commits.
    if (confirm !== undefined && confirm.persisted.includes(option) && confirm.awaiting !== option) {
      return { kind: "confirm", option };
    }
    return { kind: "commit", option };
  }

  if (isNavigationKey(key)) {
    // Rule 6 — the barrier is armed: this keystroke buys the prompt the keyboard, nothing else. It is
    // the whole reason "sentence + one reflex key + Enter" can no longer reach a grant.
    if (typed) {
      return { kind: "disarm" };
    }
    // Rule 7 — clamp, never wrap. Tab moves FORWARD like ↓/→ and stops at the end of the menu; the old
    // `sel < last ? +1 : -1` bounce is exactly how one Tab reached the most permissive option.
    if (key.tab === true || key.downArrow === true || key.rightArrow === true) {
      return sel < opts.length - 1 ? { kind: "move", delta: 1 } : { kind: "noop" };
    }
    return sel > 0 ? { kind: "move", delta: -1 } : { kind: "noop" };
  }

  // Rule 9 — an ARMED digit is a deliberate one-key answer. A persisted grant only asks (rule 8), and
  // asking again on a repeat of the same digit never commits: the second step is always Enter.
  const chosen = shortcutOption(ch, key, opts, typed, shortcuts);
  if (chosen !== undefined) {
    return confirm !== undefined && confirm.persisted.includes(chosen)
      ? { kind: "confirm", option: chosen, viaShortcut: true }
      : { kind: "commit", option: chosen };
  }

  // Anything else printable is the user talking, not deciding. Hand it back so their sentence
  // survives the prompt that interrupted it.
  const text = printableRun(ch);
  if (text !== undefined) {
    return { kind: "text", text };
  }

  return { kind: "noop" };
}

/** The escape byte that introduces every terminal control sequence. */
const ESC = "\u001b";

/**
 * The printable content of a raw stdin chunk, or undefined when there is none.
 *
 * A chunk containing ESC is a terminal control sequence (an unmapped key, a mouse report, a
 * bracketed-paste marker), NOT typing: it is rejected outright so sequence garbage like `[200~` can
 * never be typed into the user's draft. Other control bytes are dropped; line breaks are kept as
 * content and normalised, because a coalesced `"text\r"` chunk is a paste — never a submit, and never
 * a decision.
 */
export function printableRun(input: string): string | undefined {
  if (input.length === 0 || input.includes(ESC)) {
    return undefined;
  }
  let out = "";
  for (const c of input) {
    if (c === "\r" || c === "\n") {
      out += "\n";
      continue;
    }
    const code = c.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      continue;
    }
    out += c;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Index of the option a prompt should OPEN on: the caller's safe outcome when it is offered, else the
 * FIRST option.
 *
 * Rule 7 — every caller lists its options least-permissive first, so the fallback is the least
 * permissive one on offer, and the most permissive option is always the FARTHEST from where the prompt
 * opens. (It used to fall back to the LAST option, which was correct only while menus ordered
 * least-destructive last; combined with Tab's wrap, that ordering put `always` one keystroke from the
 * opening index.) Opening on the safe option means the worst a decision made without reading can do is
 * the recoverable thing — every grant costs deliberate, aimed navigation.
 */
export function safeDefaultIndex<T>(opts: readonly T[], safe: T): number {
  const at = opts.indexOf(safe);
  return at >= 0 ? at : 0;
}

/** The Ctrl chords a prompt keeps for itself: Ctrl-C stops, Ctrl-O shows the whole request. */
const PROMPT_CTRL_CHORDS = "co";
/** What a legacy terminal sends for Ctrl-_ (the composer's redo): a control byte Ink reports without `ctrl`. */
const CTRL_UNDERSCORE = "\u001f";

/**
 * Is this key aimed at a message the person is still writing? A prompt that keeps their draft on screen
 * must read it as typing (rule 2): Backspace and then Enter is how that message is fixed and sent, not an
 * answer to the prompt.
 *
 * Every Ctrl chord counts, except the two a prompt answers itself. The composer's chords are many and some can
 * be rebound (paste, history search), so a list of them here would miss the next one. Home, End, a Ctrl- or
 * Alt-arrow (a word at a time) and the newline chords (Shift-Enter, Alt-Enter) count for the same reason.
 * Escape never counts: it only ever chooses the prompt's safe outcome.
 */
export function isDraftEditKey(
  ch: string,
  key: ConsentKey & {
    readonly backspace?: boolean;
    readonly delete?: boolean;
    readonly ctrl?: boolean;
    readonly shift?: boolean;
    readonly home?: boolean;
    readonly end?: boolean;
  }
): boolean {
  if (key.escape === true) return false;
  if (key.backspace === true || key.delete === true || key.home === true || key.end === true || ch === CTRL_UNDERSCORE) return true;
  if (key.ctrl === true) return !PROMPT_CTRL_CHORDS.includes(ch) || ch.length === 0;
  if (key.return === true) return key.shift === true || key.meta === true;
  return key.meta === true && (key.upArrow === true || key.downArrow === true || key.leftArrow === true || key.rightArrow === true);
}
