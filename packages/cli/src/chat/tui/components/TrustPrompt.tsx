import { Box, Text, measureElement, useInput, useStdout, type DOMElement } from "ink";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { drawnApprovalText, hasUnseenText, sanitizeApprovalText } from "../../approval-visible-text.js";
import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText } from "../../terminal-text-sanitizer.js";
import { wrapWords } from "./approval-card-text.js";
import type { WithTheme } from "../types.js";
import type { DirectoryTrustDecision, DirectoryTrustResolution, TrustCeremonyModel } from "../../directory-trust.js";
import { describeDirectoryTrustNow, trustResolutionAllowsRelaxations } from "../../directory-trust.js";
import { directoryTrustPreview } from "../../directory-trust-preview.js";
import {
  CONSENT_DISARM_NOTICE,
  CONSENT_SHORTCUT_ARM_MS,
  type ConsentKey,
  consentGesture,
  consentShortcutsArmed,
  safeDefaultIndex,
  isNavigationKey
} from "../consent-gesture.js";
import { carriesPasteMarker, sanitizeStrayPromptText } from "../terminal-input.js";
import { useShownMs } from "./use-shown-ms.js";

/**
 * W3-05 — the directory trust card: shown the first time the full-screen chat opens in a directory, and again on
 * `/trust`. A THIN shell over the pure {@link TrustCeremonyModel} (built + copy owned by `directory-trust.ts`): it
 * names the threat model, shows what stays in force either way, and takes ONE decision.
 *
 * ── THE LAUNCH CARD BLOCKS · AN UNDECIDED DIRECTORY IS REDUCED ──────────────────────────────────
 *
 * A directory with no verified decision is reduced (`directoryTrustAllowsRelaxations`, the one trust predicate), and
 * the launch card is shown before any of its content loads: App does not start the controller, which reads the
 * instruction files, `.omega/agents` specs, stored skills and the project config, before the card is answered. The
 * card offers two decision rows: "trust this directory" and "run reduced". `p` opens a one-time preview that lists
 * the files and settings by name ({@link directoryTrustPreview}) and decides nothing. A card that is dismissed (Esc,
 * Ctrl-C, a closed window) leaves the directory undecided, which is reduced.
 *
 * ── TUI-B08 (X15, X16) · ONE ENTER, AND ESC DECIDES NOTHING ─────────────────────────────────────
 *
 * Measured at e32fc375 (TUI audit FR-06, FR-07): Esc RECORDED `reduced`, so a reflex key made every later session
 * in the directory drop its AGENTS.md with no line saying so, while the session that pressed it still followed the
 * file. Trusting took Tab, Enter, Enter, and that second Enter was the one the user meant for their message. Now:
 *
 *   - ONE Enter decides the highlighted option, for this session only: it saves nothing, so the next launch asks
 *     again (or uses the choice already saved).
 *   - Where the card opens is {@link trustCardOpensOn} (lead rulings 270 and 307). A card opens on "run reduced"
 *     wherever this session runs reduced, so one reflexive Enter on "trust" (a double Enter after `/trust`) cannot
 *     widen it. An undecided directory is reduced (`directoryTrustAllowsRelaxations` is false for it), so that is
 *     every launch card, and every `/trust` card except one in a session the predicate trusts with nothing saved
 *     `reduced`, which opens on "trust this directory". From "run reduced", trusting is one aimed ↑ and then Enter.
 *   - Saving is the separate, explicit "remember" toggle: Space, and only while the card is ARMED — it has been on
 *     screen for `CONSENT_SHORTCUT_ARM_MS` (600 ms, consent rule 9) and nothing typed or pasted has reached it since
 *     it appeared. With remember on, the same single Enter records the choice with a receipt. This replaces consent
 *     rule 8's second Enter for this card: the extra deliberate act is the toggle, never another Enter.
 *   - Esc (and Ctrl-C) is "decide later": at launch, nothing is decided, held or saved, so the directory stays
 *     undecided and the session runs reduced; on `/trust`, no change. It can only choose the recoverable side.
 *
 * ── T4 / T4b · PROSE STILL NEVER DECIDES ─────────────────────────────────────────────────────────
 *
 * This card owns the keyboard while mounted, so the user's next sentence reaches it. It used to bind bare `t`/`r`,
 * and "stop, run the tests first" fired SEVEN decisions and settled on trusted. It takes the shared gesture of every
 * Omega security prompt ({@link consentGesture}): letters are inert and paused with a visible explanation, Enter is
 * refused (visibly) once the user has typed, and the first navigation key after typing disarms and moves nothing.
 * Two rules keep the T4b guarantee ("a typed sentence plus one reflex key plus Enter takes the safe outcome") on a
 * card that may open on "trust":
 *
 *   - Typing at the card moves the highlight to "run reduced" and turns remember off, so after prose the option
 *     under the cursor is the safe one and only a deliberate ↑ reaches "trust". The text goes to the composer and waits
 *     there for the next message; Backspace and Delete edit that same text, and nothing on this card ever sends it.
 *   - Once anything was typed or pasted here, Space is text for the card's lifetime, so prose can never save a choice.
 *
 * Keys: Enter confirm · ↑/↓ or Tab select · Space remember · p preview · Esc decide later. While mounted this overlay owns
 * the keyboard (App stands its global handler down), exactly like every other overlay.
 */
export interface TrustPromptProps extends WithTheme {
  readonly ceremony: TrustCeremonyModel;
  /** Terminal width — caps the card so it doesn't stretch into a full-width empty band. */
  readonly columns?: number;
  readonly rows?: number;
  readonly onDecide: (choice: TrustPromptChoice) => void;
  /** T4: text typed or pasted while this card is up. The card REPLACES the composer, so without this the sentence the
   *  user was writing is lost. `onStrayErase` is Backspace or Delete: it drops the last character of that same text.
   *  Absent ⇒ stray typing is inert. */
  readonly onStrayInput?: (text: string) => void;
  readonly onStrayErase?: () => void;
  /** What the card's keys do now, so the footer row under the card ({@link trustCardFooterKeysForWidth}) says the same. */
  readonly onKeyState?: (state: TrustCardKeyState) => void;
  /**
   * `/trust` mid-session: one line saying what applies now. Present ⇒ the card was opened on purpose, its title says
   * so, and Esc keeps what applies. Absent ⇒ the launch card, where Esc is "decide later".
   */
  readonly current?: string;
  /** Clock seam for the remember toggle's arming (ms). Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * The card replaces a screen that was already taking keys (the first chat screen): a key that
   * arrives within {@link CONSENT_SHORTCUT_ARM_MS} was pressed for that screen, so it answers nothing.
   */
  readonly keysWereTaken?: boolean;
  /** The option the card opens on, from {@link trustCardOpensOn} (lead rulings 270, 307), read once. Absent ⇒ `trusted`. */
  readonly opensOn?: DirectoryTrustDecision;
  /** `/trust`: the SAVED decision (`savedDirectoryTrustDecision`), which the remember row names. Absent ⇒ none saved. */
  readonly saved?: DirectoryTrustDecision | undefined;
  /**
   * What the folder brings (`buildDirectoryTrustInventory`): its instruction files, skills, MCP servers, hooks and
   * approval settings by name, grouped and counted, wrapped at the card's width. Absent ⇒ the card shows no list.
   * `maxInventoryRows` caps its rows, so a long list cannot push the choices off a short screen.
   */
  readonly inventory?: DirectoryTrustInventory | undefined; readonly maxInventoryRows?: number | undefined;
}

/** What the card hands back: a decision (saved only when `remember`), or nothing decided (Esc, Ctrl-C). */
export type TrustPromptChoice =
  | { readonly kind: "later" }
  | { readonly kind: "decide"; readonly decision: DirectoryTrustDecision; readonly remember: boolean; /** The models.json providers a `trusted` answer covers. */ readonly providers?: readonly ProjectProviderEntry[] };

/**
 * The two decision rows in menu order. Preview is deliberately not a row: `p` opens it without competing with the
 * safe choice, so the card can stay a standard two-choice confirmation while keeping the preview reachable.
 */
export const TRUST_OPTIONS: readonly DirectoryTrustDecision[] = ["trusted", "reduced"] as const;

/** A decision row on the card. The read-only preview is opened with `p` and is not a decision. */
export type TrustCardOption = DirectoryTrustDecision;

/** The outcome typing falls back to: the recoverable one. */
const SAFE_TRUST_DECISION: DirectoryTrustDecision = "reduced";

export const TRUST_LABELS: Record<TrustCardOption, string> = {
  trusted: "trust this directory",
  reduced: "run reduced"
};

/** Plain-language gloss for the highlighted option. */
export const TRUST_OPTION_GLOSS: Record<TrustCardOption, string> = {
  trusted: "its AGENTS.md and saved approvals apply",
  reduced: "its AGENTS.md stays out and saved approvals ask again"
};

export type TrustPromptAction =
  | { readonly kind: "decide"; readonly decision: DirectoryTrustDecision }
  /** `p`: show (or hide) the one-time preview. Decides nothing. */
  | { readonly kind: "preview" }
  /** Esc / Ctrl-C: nothing decided ("decide later" at launch, "no change" on `/trust`). */
  | { readonly kind: "later" }
  /** Space while the card is armed: flip "remember". Decides nothing. */
  | { readonly kind: "toggleRemember" }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  /** T4b · rule 6 — the first navigation key after typing: lifts the Enter barrier, moves nothing. */
  | { readonly kind: "disarm" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "refuse"; readonly reason: string }
  | { readonly kind: "noop" };

/** Index the card opens on: `opensOn` (from {@link trustCardOpensOn}), `trusted` when absent. */
export function trustDefaultIndex(opensOn: DirectoryTrustDecision = "trusted"): number {
  return safeDefaultIndex(TRUST_OPTIONS, opensOn);
}

/** The card being opened, and the facts about the directory that decide where it opens (lead rulings 270 and 307). */
export type TrustCard =
  /** The launch card: it opens only on a directory with no verified decision, which is reduced. */
  | { readonly card: "launch" }
  /** The `/trust` card. `saved`: the SAVED decision (`savedDirectoryTrustDecision`); `now`: this session's (`resolveDirectoryTrust`). */
  | { readonly card: "command"; readonly saved: DirectoryTrustDecision | undefined; readonly now: Pick<DirectoryTrustResolution, "chainOk" | "decision"> };

/**
 * Lead rulings 270 and 307 — the option a trust card opens on. `reduced` wherever this session runs reduced (the
 * trust predicate, {@link trustResolutionAllowsRelaxations}, is false: undecided, decided `reduced`, or a log that
 * fails verification), so one reflexive Enter (a double Enter after `/trust`) keeps it reduced. That is every launch
 * card, since the launch card only opens on a directory with no verified decision. The `/trust` card also opens on
 * `reduced` over a SAVED `reduced`. `trusted` only for `/trust` in a trusted session with nothing saved `reduced`.
 */
export function trustCardOpensOn(card: TrustCard): DirectoryTrustDecision {
  const enterOnTrustWouldWiden = card.card === "command" ? card.saved === "reduced" || !trustResolutionAllowsRelaxations(card.now) : true;
  return enterOnTrustWouldWiden ? SAFE_TRUST_DECISION : "trusted";
}

/** What the `/trust` card shows on its `now` line, the option it opens on, and the saved decision its remember row names. */
export interface TrustCommandCard {
  readonly current: string;
  readonly opensOn: DirectoryTrustDecision;
  readonly saved: DirectoryTrustDecision | undefined;
}

/**
 * The `/trust` card, read once when `/trust` opens it: its `now` line (`describeDirectoryTrustNow`), its opening
 * ({@link trustCardOpensOn}, from `saved` and this session's `resolution`) and `saved`, which the remember row names.
 */
export function trustCommandCard(resolution: DirectoryTrustResolution, saved: DirectoryTrustDecision | undefined): TrustCommandCard {
  return { current: describeDirectoryTrustNow(resolution, saved), opensOn: trustCardOpensOn({ card: "command", saved, now: resolution }), saved };
}

/** Index typing moves the highlight to: `reduced`. */
export function trustSafeIndex(): number {
  return safeDefaultIndex(TRUST_OPTIONS, SAFE_TRUST_DECISION);
}

/**
 * Pure key → action mapping (exported so the keystroke contract is testable without Ink stdin).
 *
 * @param typed whether the user has typed since the card opened or since their last navigation gesture. Callers
 *   MUST track this in a ref, not React state — see {@link consentGesture}.
 * @param rememberArmed whether Space may flip "remember" now: the card has been on screen for
 *   `CONSENT_SHORTCUT_ARM_MS` (600 ms, consent rule 9) and nothing typed or pasted has reached it since it appeared.
 */
export function trustPromptAction(
  ch: string,
  key: ConsentKey,
  sel: number,
  typed = false,
  rememberArmed = false
): TrustPromptAction {
  if (ch === " " && key.escape !== true && key.return !== true && key.meta !== true && !typed && rememberArmed) {
    return { kind: "toggleRemember" };
  }
  // Preview is information only, so it can have a shortcut without weakening the consent gesture. Once the user has
  // started typing, keep `p` as their text just like every other letter.
  if (!typed && key.meta !== true && ch.toLowerCase() === "p") {
    return { kind: "preview" };
  }
  const gesture = consentGesture(ch, key, sel, TRUST_OPTIONS, typed);
  switch (gesture.kind) {
    case "cancel":
      return { kind: "later" };
    case "commit":
      return { kind: "decide", decision: gesture.option };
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

/** The "remember" row in the card's current state. `saved` (`/trust`): what the next launch uses, with remember off. */
export function trustRememberLine(state: { readonly remember: boolean; readonly locked: boolean; readonly saved?: DirectoryTrustDecision | undefined }, compact = false): string {
  if (state.locked) {
    return compact
      ? "remember: off after typing · /trust saves later"
      : "remember is off after typing here: this session only (/trust saves later)";
  }
  if (state.remember) {
    return compact
      ? "[x] remember (space) · saved, /trust changes it"
      : "[x] remember (space) — saved with a receipt; /trust changes it later";
  }
  const nextLaunch = state.saved === undefined ? "asked again next launch" : `next launch: saved ${state.saved}`;
  return compact
    ? "[ ] remember (space) · off: this session only"
    : `[ ] remember (space) — off: this session only; ${nextLaunch}`;
}

/** Shown when typing arrives before the trust choice: Enter is not a silent no-op, and the text is not lost. */
export const TRUST_TYPING_PAUSED = "Enter is paused; your typing is kept for your next message";
/** The same line at 60 columns or fewer; it fits the 40-column short card on one row. */
export const TRUST_TYPING_PAUSED_COMPACT = "Enter paused; text kept for next message";
/** Letters that follow a `p` this soon make it the start of a sentence ("please ..."), not the preview key. */
export const PREVIEW_KEY_PROSE_MS = 1_000;
/** A Space right after a `p` may be text, so it never saves "trust this directory": the person presses it again. */
export const TRUST_REMEMBER_UNSURE = "remember is off; press space to save";

/** Shown when a key pressed before the card could be read was not used. */
export const TRUST_CARD_JUST_OPENED = "this card just opened, so that key was not used — press it again to choose";

export function TrustPrompt({ theme, ceremony, columns, rows, onDecide, onStrayInput, onStrayErase, onKeyState, current, now = Date.now, opensOn, saved, inventory, maxInventoryRows, keysWereTaken = false }: TrustPromptProps) {
  const [sel, setSel] = useState(() => trustDefaultIndex(opensOn));
  /**
   * Which option Enter would confirm. A REF for the same staleness reason as {@link typedRef}: `useInput` closes
   * over React state, so a move and the Enter that follows it inside one commit window would be judged against the
   * PREVIOUS highlight. The state above is the render mirror; this ref is what the decision reads. Both start on the
   * same opening index (the ref keeps the first render's `sel`).
   */
  const selRef = useRef(sel);
  const decisionPending = useRef(false);
  /** The card does not show the folder with the question ({@link TRUST_REFUSED_SMALL}). True until the first layout is measured. */
  const refusedRef = useRef(rows !== undefined);
  /** The window's size in which a row that was added (Remember, the preview) took trust back: until the next key the card says why. */
  const [takenBack, setTakenBack] = useState<string | undefined>(undefined);
  /**
   * T4 — has the user typed at this card since it opened or since their last navigation key? Enter cannot decide
   * while this is set. A REF, deliberately: React state is a commit behind.
   */
  const typedRef = useRef(false);
  /** Display mirror of {@link typedRef} — never read for the decision. */
  const [typedHint, setTypedHint] = useState(false);
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  /** "remember" — a REF for the decision, mirrored in state for the render. */
  const rememberRef = useRef(false);
  const [remember, setRemember] = useState(false);
  /** "remember" was turned on by a Space right after a `p`: enough to save `reduced`, never enough to save trust. */
  const rememberUnsureRef = useRef(false);
  /** Anything typed or pasted has reached the card: Space is text for its lifetime (prose never saves). */
  const strayRef = useRef(false);
  /** Between a paste's start and end markers, where no key is a shortcut. */
  const pastingRef = useRef(false);
  const [locked, setLocked] = useState(false);
  /**
   * True once a key can be an answer: {@link CONSENT_SHORTCUT_ARM_MS} after the card appeared, and after one more read of
   * the keyboard. Timers run before waiting input is read, so on a busy start the timer alone would let an old key through.
   * Two turns, because Ink holds a lone Esc back for one.
   */
  const answerableRef = useRef(!keysWereTaken);
  useEffect(() => {
    if (answerableRef.current) return;
    let afterInput: NodeJS.Immediate | undefined;
    const timer = setTimeout(() => {
      afterInput = setImmediate(() => {
        afterInput = setImmediate(() => {
          answerableRef.current = true;
        });
      });
    }, CONSENT_SHORTCUT_ARM_MS);
    return () => {
      clearTimeout(timer);
      if (afterInput !== undefined) clearImmediate(afterInput);
    };
  }, []);
  /** The one-time preview's lines while it is open (names only, read when asked); undefined when closed. */
  const [preview, setPreview] = useState<readonly string[] | undefined>(undefined);
  /** The `p` keys that just drove the preview: kept text if a sentence follows them ({@link PREVIEW_KEY_PROSE_MS}). */
  const previewKeysRef = useRef<{ readonly text: string; readonly at: number } | undefined>(undefined);
  useEffect(() => () => onKeyState?.("ready"), [onKeyState]); // off screen (answered, or a tool approval took its place): the next card starts fresh, so the footer must too
  const decide = (choice: TrustPromptChoice): void => {
    decisionPending.current = true;
    const providers = choice.kind === "decide" && choice.decision === "trusted" ? providersOnScreen() : []; onDecide(providers.length > 0 ? { ...choice, providers } as TrustPromptChoice : choice);
  };
  const markStray = (): void => {
    strayRef.current = true;
    setLocked(true);
    rememberRef.current = false;
    setRemember(false);
    // A paste's end marker arrives after its text, while Enter is still refused: the footer must keep saying "paused".
    onKeyState?.(typedRef.current ? "paused" : "unlocked");
  };

  useInput((input, inkKey) => { const key = asConsentKey(inkKey); // a split Esc's held key stays Alt+key: it never decides
    if (decisionPending.current) {
      return;
    }
    setTakenBack(undefined);
    // A chord is never text and never a choice.
    // BUG-007: Ctrl-C on the trust check must NOT silently decide trust ("decide later" -> reduced mode
    // + opening Onboarding Wizard). Keep the card open with an exit warning so a second Ctrl-C exits
    // cleanly via the terminal input guard, while Esc remains the explicit "decide later" / "no change" key.
    if (key.ctrl) {
      if (input === "c") {
        setRefusal(current !== undefined
          ? "press Ctrl-C again to exit · esc leaves trust unchanged"
          : "press Ctrl-C again to exit · esc decides later");
      }
      return;
    }
    const previewKeys = previewKeysRef.current;
    previewKeysRef.current = undefined;
    const heldText = previewKeys !== undefined && now() - previewKeys.at < PREVIEW_KEY_PROSE_MS ? previewKeys.text : "";
    // Backspace and Delete edit the kept text. They decide nothing and never lift the pause, even once it is empty.
    if ((inkKey.backspace || inkKey.delete) && key.meta !== true) {
      onStrayErase?.();
      return;
    }
    // A paste is never a keystroke: its marker alone locks the remember toggle (a pasted space must not save).
    if (carriesPasteMarker(input)) {
      pastingRef.current = input.lastIndexOf("[200~") > input.lastIndexOf("[201~");
      markStray();
    }
    if (!answerableRef.current && (key.return === true || key.escape === true || isNavigationKey(key))) {
      setRefusal(TRUST_CARD_JUST_OPENED);
      return;
    }
    // Consent rule 9's arming, shared with the approval card's digit shortcuts: a cue that saves needs the same.
    const armed = answerableRef.current && consentShortcutsArmed({ shownMs: shownMs(), strayText: strayRef.current, arrivalBarrier: false });
    const action = trustPromptAction(input, key as ConsentKey, selRef.current, typedRef.current || pastingRef.current, armed);
    if (action.kind === "decide") {
      if (action.decision === "trusted" && (!shownInThisSize() || refusedRef.current)) return; // the card says why, or is being drawn again
      decide({ kind: "decide", decision: action.decision, remember: rememberRef.current });
    } else if (action.kind === "preview") {
      setPreview((open) => (open === undefined ? directoryTrustPreview(ceremony.directory) : undefined));
      previewKeysRef.current = { text: heldText + input, at: now() };
      setRefusal(undefined);
    } else if (action.kind === "later") {
      decide({ kind: "later" });
    } else if (action.kind === "toggleRemember") {
      const unsure = heldText !== "" && !heldText.endsWith(" ");
      // "p value is wrong": this Space may be the one after a first word "p", so letters that follow bring both back.
      if (heldText !== "") previewKeysRef.current = { text: heldText + input, at: now() };
      if (unsure && !rememberRef.current && TRUST_OPTIONS[selRef.current] === "trusted") {
        setRefusal(TRUST_REMEMBER_UNSURE);
        return;
      }
      rememberRef.current = !rememberRef.current;
      rememberUnsureRef.current = unsure && rememberRef.current;
      setRemember(rememberRef.current);
      setRefusal(undefined);
    } else if (action.kind === "disarm") {
      // T4b · rule 6 — spend this key on handing the keyboard back; the highlight does NOT move.
      typedRef.current = false; pastingRef.current = false; onKeyState?.("unlocked");
      setTypedHint(false);
      setRefusal(CONSENT_DISARM_NOTICE);
    } else if (action.kind === "move") {
      typedRef.current = false;
      setTypedHint(false);
      setRefusal(undefined);
      const next = Math.min(Math.max(0, selRef.current + action.delta), TRUST_OPTIONS.length - 1);
      if (TRUST_OPTIONS[next] === "trusted" && refusedRef.current) return;
      selRef.current = next;
      setSel(next);
      if (rememberUnsureRef.current && TRUST_OPTIONS[next] === "trusted") {
        rememberUnsureRef.current = false;
        rememberRef.current = false;
        setRemember(false);
        setRefusal(TRUST_REMEMBER_UNSURE);
      }
    } else if (action.kind === "text") {
      // Hand back what the user SAID, not what the terminal wrapped it in: a chunk of nothing but paste markers or
      // escape bytes is not typing, so it is never kept and never pauses Enter.
      const spoken = sanitizeStrayPromptText(action.text);
      if (spoken === undefined) {
        // A paste's start marker comes before its text: "p " typed just before the paste still belongs to it.
        if (heldText !== "") previewKeysRef.current = { text: heldText, at: now() };
        return;
      }
      typedRef.current = true;
      setTypedHint(true);
      markStray();
      setRefusal(TRUST_TYPING_PAUSED);
      // After prose the option under the cursor is the safe one: only a deliberate ↑ reaches "trust".
      selRef.current = trustSafeIndex();
      setSel(trustSafeIndex());
      if (heldText !== "") setPreview(undefined); // that `p` began this sentence, so it never asked for the preview
      onStrayInput?.(heldText + spoken);
    } else if (action.kind === "refuse") {
      setRefusal(typedRef.current ? TRUST_TYPING_PAUSED : action.reason);
    }
  });

  const width = columns !== undefined ? Math.min(columns, 88) : undefined;
  const short = rows !== undefined && rows <= 17;
  const compact = columns !== undefined && columns <= 60;
  const { escalation } = ceremony;
  const inner = width !== undefined ? (short ? width : width - 4) : undefined;
  const shown = (text: string): string => cardText(text, inner);
  const selected = TRUST_OPTIONS[Math.min(sel, TRUST_OPTIONS.length - 1)] ?? SAFE_TRUST_DECISION;
  const escWord = current !== undefined ? "esc no change" : "esc decide later";
  const texts = [ceremony.directory, current, escalation.scopeNote, escalation.reason, ...(inventory?.groups.flatMap((entry) => entry.items) ?? []), ...(preview ?? [])];
  const hidden = texts.some((text) => text !== undefined && (hasHiddenApprovalText(text) || hasUnseenText(text)));
  const notice = compact && refusal === TRUST_TYPING_PAUSED ? TRUST_TYPING_PAUSED_COMPACT : refusal;

  const actionHint = compact
    ? `Enter · ↑↓ · p preview${locked ? "" : " · space"}`
    : `Enter confirm · ↑↓ move · p preview${locked ? "" : " · space remember"}`;
  const choiceHint = `${trustKeysLine(selected, compact)} · p preview${locked ? "" : " · space remember"}`;
  const risk = compact
    ? "Files here can steer the model."
    : "Omega can read, edit and run files here. Only trust folders you know.";

  // The parts that can be shortened share the rows that the rest of the card, and what is drawn around it, leave free.
  // The list comes first: a provider that is not on the screen is not approved. A path of any length has a fixed limit.
  const across = inner ?? Infinity;
  const listLines = (most?: number): string[] => short || inventory === undefined ? [] : trustCardInventoryLines(inventory, width, compact, most);
  const previewLines = short || preview === undefined ? [] : preview.flatMap((line) => wrapOutside(cardText(`  ${line}`, undefined), across).split("\n"));
  const rowsOf = (text: string | undefined): number => text === undefined || text === "" ? 0 : shown(text).split("\n").length;
  const nowText = current !== undefined && !short ? `now ${current}` : "";
  const reasonText = short ? escalation.reason ?? escalation.scopeNote : escalation.escalated && escalation.reason !== undefined ? cardName(`▲ ${escalation.reason}`) : "";
  const warning = hidden ? APPROVAL_HIDDEN_TEXT_WARNING : "";
  const [above, setAbove] = useState(0);
  const room = useRowsLeft(rows === undefined ? undefined : rows - above);
  // Kept between draws: the path is cut again only for another width or another number of rows.
  const path = useMemo(() => pathRowsOf(ceremony.directory, across), [ceremony.directory, across]);
  const allPathRows = Math.min(path.all, TRUST_PATH_ROWS);
  const shareWith = (noticeRows: number) => shareRows(room.left, [
    [noticeRows, noticeRows],
    [0, rowsOf(notice)],
    [2, listLines(maxInventoryRows).length],
    [1, allPathRows],
    [1, 1],
    [1, rowsOf(risk)],
    [1, short || reasonText === "" ? 0 : outsideRows(reasonText, across)],
    [1, rowsOf(nowText)],
    [1, rowsOf(warning)],
    [2, previewLines.length]
  ]);
  const shortWith = (small: boolean, forTrust = true) => shortCardRows(room.left, { small, forTrust, notice: notice !== undefined, wider: escalation.reason !== undefined, path: allPathRows, risk: rowsOf(risk), warning: rowsOf(warning), remember });
  const approvable = (share: ReturnType<typeof shareRows>): readonly ProjectProviderEntry[] =>
    short || share.short || inventory === undefined ? [] : trustCardShownProviders(inventory, width, compact, share.rows[2]);
  const wanted = inventory?.providers?.length ?? 0;
  const roomy = shareWith(0);
  const tooSmall = approvable(roomy).length < wanted;
  /** The rows of the path, and whether a part that must be on the screen for a yes has no row. */
  const pathWith = (small: boolean): { readonly rows: number; readonly short: boolean } => {
    if (short) { const { path: most, short: none } = shortWith(small); return { rows: most, short: none }; }
    const wide = shareWith(small ? 1 : 0);
    return { rows: wide.rows[3]!, short: wide.short };
  };
  const holds = (small: boolean): boolean => { const most = pathWith(small); return !most.short && path.within(most.rows) !== undefined; };
  const size = `${columns}x${rows}`;
  const small = tooSmall || takenBack === size || !holds(false);
  const share = small ? shareWith(1) : roomy;
  const drawnProviders = approvable(share);
  const [, noticeRows = 1, listRows = 2, , , riskRows = 1, reasonRows = 1, nowRows = 1, warningRows = 1, previewRows = 2] = share.rows;
  const reason = short || reasonText === "" ? reasonText : textInRows(reasonText, across, reasonRows);
  /** The title, the folder's name (both of its ends at least), the risk or the choices have no row: trust cannot be chosen. */
  const refused = !holds(small) || reason === undefined;
  const shortRows = shortWith(small, !refused);
  const pathRows = short ? shortRows.path : pathWith(small).rows;
  const folder = path.within(pathRows);
  const hint = typedHint
    ? (compact
      ? `↑↓ unlocks Enter · ${escWord}`
      : `The first ↑, ↓ or tab only unlocks it, then choose · ${escWord}`)
    : trustHintLine(!refused && choiceHint.length + escWord.length + 3 <= (width ?? Number.POSITIVE_INFINITY) - 4 ? choiceHint : actionHint, escWord, width !== undefined ? width - 4 : undefined);
  // Consent rule 9: the clock starts again when the folder is drawn in other rows.
  const shownMs = useShownMs(`trust ${pathRows} ${reasonRows}`, now);
  const { stdout } = useStdout();
  /** What the last layout drew, and in which size: the only providers an answer may cover. */
  const drawnRef = useRef<{ readonly providers: readonly ProjectProviderEntry[]; readonly columns: number | undefined; readonly rows: number | undefined }>({ providers: [], columns: stdout?.columns, rows: stdout?.rows });
  const resizedRef = useRef(false);
  useEffect(() => {
    const resized = (): void => { resizedRef.current = true; };
    stdout?.on("resize", resized);
    return () => { stdout?.off("resize", resized); };
  }, [stdout]);
  /**
   * Whether the card may be answered with trust in the window's present size: after a resize, only once the frame of
   * the new size has been written for {@link RESIZE_PAINTED_MS}.
   */
  function shownInThisSize(): boolean {
    return shownMs() >= (resizedRef.current ? RESIZE_PAINTED_MS : 0);
  }
  useLayoutEffect(() => {
    const nextAbove = rowsAbove(room.card.current);
    const again = room.measure() || nextAbove !== above; // drawn again at once with the rows just measured
    if (nextAbove !== above) setAbove(nextAbove);
    if (stdout?.columns !== drawnRef.current.columns || stdout?.rows !== drawnRef.current.rows) resizedRef.current = true;
    drawnRef.current = { providers: again ? [] : drawnProviders, columns: stdout?.columns, rows: stdout?.rows };
    refusedRef.current = again || refused;
    if (again || !refused || TRUST_OPTIONS[selRef.current] !== "trusted") return;
    selRef.current = trustSafeIndex();
    setSel(trustSafeIndex());
    setTakenBack(size);
    rememberRef.current = false;
    setRemember(false);
  });
  /** Read at the key press: the window may have been made smaller after the card was drawn, or be about to be drawn again, and then no provider counts as shown. */
  function providersOnScreen(): readonly ProjectProviderEntry[] {
    const windowRows = Math.min(rows ?? Infinity, stdout?.rows ?? Infinity);
    const group = room.card.current?.parentNode;
    const fits = group !== undefined && inFlowBottom(group) + rowsAbove(room.card.current) <= liveRegionRowLimit(windowRows);
    return fits && stdout?.columns === drawnRef.current.columns && stdout?.rows === drawnRef.current.rows && shownInThisSize() ? drawnRef.current.providers : [];
  }
  const directory = folder ?? DOES_NOT_FIT;
  const tooSmallText = refused || takenBack === size
    ? [...(preview !== undefined ? [`${TRUST_REFUSED_SMALL} or close the preview`] : []), ...TRUST_REFUSED_SMALL_ROWS].find((line) => line.length <= across) ?? "Too small"
    : compact ? TRUST_TOO_SMALL_COMPACT : TRUST_TOO_SMALL;
  const smallNotice = <Box ref={room.part(0)}>{small ? <Text color={theme.warn} bold>{cardLine(tooSmallText, inner)}</Text> : null}</Box>;

  if (short) {
    // The list is not drawn here, so the card says which key shows it, on a row it already has.
    const choices = "Trust · Run reduced";
    const choicesWithPreview = `${choices} · p: what it loads`;
    return (
      <Box ref={room.card} flexDirection="column" {...(width !== undefined ? { width } : {})}>
        <Box ref={room.part(1)}>{shortRows.title > 0 ? <Text bold color={theme.warn}>{cardLine("Directory trust check", inner)}</Text> : null}</Box>
        <Box ref={room.part(2)}><Text color={theme.text}>{directory}</Text></Box>
        <Box ref={room.part(3)}>{shortRows.reason > 0 ? <Text color={theme.warn}>{cardLine(reasonText, inner)}</Text> : null}</Box>
        <Box ref={room.part(4)}>{hidden ? <Text color={theme.warn}>{startInRows(warning, inner, shortRows.warning)}</Text> : null}</Box>
        <Box ref={room.part(5)}>{shortRows.risk > 0 ? <Text color={theme.warn}>{startInRows(risk, inner, shortRows.risk)}</Text> : null}</Box>
        <Text color={theme.muted}>{typedHint || (inner !== undefined && choicesWithPreview.length > inner) ? choices : choicesWithPreview}</Text>
        <Text color={theme.text} bold wrap="truncate-end">{`Selected: ${TRUST_LABELS[selected]}`}</Text>
        <Box ref={room.part(6)}>{shortRows.remember > 0 ? <Text color={theme.muted} wrap="truncate-end">{locked ? "Remember: off after typing" : `Remember: ${remember ? "on" : "off"} (space)`}</Text> : null}</Box>
        <Box ref={room.part(8)}>{notice !== undefined && shortRows.notice > 0 ? <Text color={theme.warn} wrap="truncate-end">{notice}</Text> : null}</Box>
        {preview && <Text wrap="truncate-end">{cardLine(preview.join(", ") || "No files to load", inner)}</Text>}
        {smallNotice}
        <Box ref={room.part(7)}>{shortRows.keys > 0 ? <Text color={theme.muted} wrap="truncate-end">{typedHint ? `↑↓ unlocks Enter · ${escWord}` : `↑↓ select · Enter · ${escWord}`}</Text> : null}</Box>
      </Box>
    );
  }
  return (
    <Box
      ref={room.card}
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.warn}
      paddingX={1}
      {...(theme.panel !== undefined ? { backgroundColor: theme.panel } : {})}
      {...(width !== undefined ? { width } : {})}
    >
      <Box>
        <Text color={theme.warn} bold>{"⚠ "}</Text>
        <Text color={theme.text} bold>{current !== undefined ? "Directory trust check" : "Trust check: do you trust this folder?"}</Text>
      </Box>
      <Box ref={room.part(1)} flexDirection="column">
        <Text color={theme.text}>{directory}</Text>
        {hidden ? <Text color={theme.warn}>{startInRows(warning, inner, warningRows)}</Text> : null}
        {nowText !== "" ? <Text color={theme.muted}>{startInRows(nowText, inner, nowRows)}</Text> : null}
        <Text color={theme.muted}>{startInRows(risk, inner, riskRows)}</Text>
        {reasonText !== "" ? <Text color={theme.warn}>{wrapOutside(reason ?? DOES_NOT_FIT, across)}</Text> : null}
        {listLines(listRows).map((line, index) => (
          <Text key={`inventory-${index}`} color={theme.muted}>{line}</Text>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {TRUST_OPTIONS.map((option, i) => (
          <Text key={option} {...(sel === i ? { color: theme.warn, bold: true } : { color: theme.muted })}>
            {`${sel === i ? "❯" : " "} ${TRUST_LABELS[option]}`}
            {sel === i && !compact ? <Text color={theme.muted} bold={false}>{`: ${TRUST_OPTION_GLOSS[option]}`}</Text> : null}
          </Text>
        ))}
      </Box>
      {preview !== undefined ? (
        <Box flexDirection="column">
          <Text color={theme.text}>{"would load if trusted (names only; nothing runs):"}</Text>
          <Box ref={room.part(2)} flexDirection="column">
            {firstRows(previewLines, inner, previewRows).map((line, index) => <Text key={`preview-${index}`} color={theme.muted}>{line}</Text>)}
          </Box>
        </Box>
      ) : null}
      <Box ref={room.part(3)}>{notice !== undefined && noticeRows > 0 ? <Text color={theme.warn}>{startInRows(notice, inner, noticeRows)}</Text> : null}</Box>
      {smallNotice}
      <Text color={theme.muted}>{hint}</Text>
      {remember || locked || saved !== undefined ? <Text color={theme.warn}>{trustRememberLine({ remember, locked, saved }, compact)}</Text> : null}
    </Box>
  );
}

/** The last row of a list cut to the card's row budget: how many rows it left out, and where the whole list is. */
export function trustCardInventoryMoreLine(hidden: number): string {
  return `  +${hidden} more ${hidden === 1 ? "row" : "rows"} · omega permissions trust-directory status`;
}

/**
 * The inventory rows of the card: wrapped inside its border and padding (two columns each side), so a long list of
 * names keeps to the card's width. At a compact width the empty groups are dropped and each group keeps to one row,
 * cut with an ellipsis. `maxRows` caps the rows (at least two): the last row then says how many were left out.
 */
export function trustCardInventoryLines(inventory: DirectoryTrustInventory, width: number | undefined, compact: boolean, maxRows?: number): string[] {
  const inner = width !== undefined ? width - 4 : undefined;
  // The card answers "what is in this folder?", not "which six loaders exist?". Keep the total for the heading but
  // omit empty groups at every width; an entirely empty folder falls through to the inventory's one-line notice.
  const visibleInventory = inventory.groups.every((group) => group.items.length > 0)
    ? inventory
    : { ...inventory, groups: inventory.groups.filter((group) => group.items.length > 0) };
  const whole = directoryTrustInventoryLines(visibleInventory, { compact });
  const lines = compact ? whole.map((line) => cardLine(line, inner))
    : whole.flatMap((line, index) => hangingRows(line, inner, index === 0 ? "  " : "    "));
  return firstRows(lines, inner, maxRows);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { directoryTrustInventoryLines, printableText, type DirectoryTrustInventory } from "../../directory-trust-inventory.js";
import { projectProviderLine, type ProjectProviderEntry } from "../../../connect/project-provider-boundary.js";

/**
 * The folder's models.json providers whose whole line (address and variables) is on the card. A `trusted` answer
 * confirms only these: one cut at a narrow width or left out for want of rows was not asked about.
 */
export function trustCardShownProviders(inventory: DirectoryTrustInventory, width: number | undefined, compact: boolean, maxRows?: number): readonly ProjectProviderEntry[] {
  const packed = (text: string): string => text.replace(/\s/gu, "");
  const shown = packed(trustCardInventoryLines(inventory, width, compact, maxRows).join(""));
  return (inventory.providers ?? []).filter((entry) => shown.includes(packed(printableText(projectProviderLine(entry)))));
}

/** `text` in rows no terminal draws wider than `width`, with hidden characters written out, as on an approval card. */
function cardText(text: string, width: number | undefined): string {
  const drawn = drawnApprovalText(sanitizeApprovalText(text));
  return width === undefined ? drawn : drawn.split("\n").flatMap((line) => wrapWords(line, width)).join("\n");
}

/** The first of `lines`, at most `maxRows` (at least two): the last row then says how many were left out. */
function firstRows(lines: string[], width: number | undefined, maxRows?: number): string[] {
  const budget = maxRows !== undefined ? Math.max(2, Math.floor(maxRows)) : undefined;
  if (budget === undefined || lines.length <= budget) return lines;
  const kept = lines.slice(0, budget - 1);
  return [...kept, cardLine(trustCardInventoryMoreLine(lines.length - kept.length), width)];
}

/** `text` in at most `most` rows: what does not fit is cut at its end, and an ellipsis says so. */
function startInRows(text: string, width: number | undefined, most: number): string {
  const lines = cardText(text, width).split("\n");
  return lines.length <= most ? lines.join("\n") : [...lines.slice(0, most - 1), cardLine(lines.slice(most - 1).join(" "), width)].join("\n");
}

/** The rows the App draws above the group that holds the card and cannot shorten (its other boxes). */
function rowsAbove(card: DOMElement | null): number {
  const group = card?.parentNode;
  return (group?.parentNode?.childNodes ?? []).reduce((sum, node) =>
    node === group || node.nodeName === "#text" || node.style.position === "absolute" || node.style.flexShrink !== 0 ? sum : sum + measureElement(node).height, 0);
}

/**
 * The rows of the short card's parts. `forTrust`: the title, the folder and the risk have one each, or trust is refused
 * (`short`). Once it is refused, the title and the risk give way too. The two rows of the choices are always drawn. The card's own keys are the first to be left out: the footer under the
 * card names them too. Remember keeps its row while it is on. A scope `wider` than the folder comes before more of the path.
 */
function shortCardRows(
  left: number | undefined,
  all: { readonly small: boolean; readonly forTrust: boolean; readonly notice: boolean; readonly wider: boolean; readonly path: number; readonly risk: number; readonly warning: number; readonly remember: boolean }
) {
  const share = shareRows(left, [
    [1, all.small ? 1 : 0],
    [1, 1],
    [all.forTrust ? 1 : 0, 1],
    [all.forTrust ? 1 : 0, 1],
    [0, all.notice ? 1 : 0],
    [0, all.wider ? 1 : 0],
    [0, Math.min(all.path, 2) - 1],
    [all.remember ? 1 : 0, 1],
    [0, all.risk - 1],
    [0, all.wider ? 0 : 1],
    [1, all.warning],
    [0, 1],
    [0, Math.max(0, all.path - 2)]
  ]);
  const [, path = 1, title = 1, risk = 1, notice = 1, wider = 1, morePath = 0, remember = 1, moreRisk = 0, scope = 1, warning = 1, keys = 1, restOfPath = 0] = share.rows;
  return { short: share.short, path: path + morePath + restOfPath, title, risk: risk + moreRisk, notice, reason: wider + scope, remember, warning, keys };
}

/** An outside name or path on this card: printable (`printableName`), and a space or a blank no terminal shows as one is a code too. */
function cardName(text: string): string {
  return printableName(drawnApprovalText(printableLine(maskForDisplay(text))));
}

/** The rows the folder's path takes whole, and the path within a number of rows (`undefined`: not even its name's two ends fit). */
function pathRowsOf(directory: string, columns: number): { readonly all: number; readonly within: (rows: number) => string | undefined } {
  const cut = new Map<number, string | undefined>();
  return {
    all: outsideRows(cardName(directory), columns),
    within: (rows) => {
      if (!cut.has(rows)) {
        const text = folderInRows(directory, columns, rows, cardName);
        cut.set(rows, text === undefined ? undefined : wrapOutside(text, columns));
      }
      return cut.get(rows);
    }
  };
}

/** Shown while the window cannot hold the title, the folder, the risk and the choices together. Trust cannot be chosen then. */
export const TRUST_REFUSED_SMALL = "Window too small to trust: enlarge it";
/** The same for ever narrower windows: the first that fits is shown. */
const TRUST_REFUSED_SMALL_ROWS = [TRUST_REFUSED_SMALL, "Too small: enlarge it", "Too small to trust"];
/** In place of a path or a reason that the rows cannot hold, with both of its ends, at all. */
const DOES_NOT_FIT = "… (does not fit)";
/** The most rows the folder's path takes, however long it is. */
const TRUST_PATH_ROWS = 8;
/** After a resize the card must have been on the screen for this long before it can be answered with trust. */
const RESIZE_PAINTED_MS = 250;
/** The answer does not cover a provider that the window cannot show: the card says so. */
export const TRUST_TOO_SMALL = "Window too small to show every provider: one not shown is not approved";
/** The same at 60 columns or fewer. */
export const TRUST_TOO_SMALL_COMPACT = "Window too small for all providers";

/** The same as {@link cardText} on one row: what does not fit is cut, and an ellipsis says so. */
function cardLine(text: string, width: number | undefined): string {
  const line = cardText(text, undefined).replaceAll("\n", " ");
  const fits = width === undefined || wrapWords(line, width).length === 1;
  return fits ? line : `${wrapWords(line, Math.max(1, width - 2))[0]}…`;
}

/** The same with `indent` before each row after the first. */
function hangingRows(text: string, width: number | undefined, indent: string): string[] {
  const drawn = drawnApprovalText(sanitizeApprovalText(text));
  if (width === undefined) return [drawn];
  const first = wrapWords(drawn, width)[0] ?? "";
  const rest = drawn.slice(first.length).trimStart();
  return [first, ...(rest.length > 0 ? wrapWords(rest, Math.max(1, width - indent.length)).map((row) => `${indent}${row}`) : [])];
}

/**
 * What each key does on the card, for the highlighted row: Enter does what the row says, and one arrow key then Enter
 * reaches the other choice. The card opens on "run reduced", so a plain Enter runs reduced; trusting is a deliberate
 * choice that takes the arrow first.
 */
export function trustKeysLine(selected: TrustCardOption, compact = false): string {
  if (selected === "reduced") return compact ? "Enter: run reduced · ↑ Enter: trust" : "Enter: run reduced · ↑ then Enter: trust this directory";
  if (selected === "trusted") return compact ? "Enter: trust · ↓ Enter: run reduced" : "Enter: trust this directory · ↓ then Enter: run reduced";
  return compact ? "Enter confirm" : "Enter confirm the highlighted choice";
}

/**
 * What the card's keys do: `ready` (Enter confirms, Space remembers), `paused` (something was typed: Enter is refused
 * and the first arrow or Tab only unlocks), `unlocked` (Enter confirms again, but remember stays off for this card).
 */
export type TrustCardKeyState = "ready" | "paused" | "unlocked";

export interface TrustCardFooterOptions {
  readonly current?: string | undefined;
  readonly compact?: boolean;
  /** Absent ⇒ `ready`. */
  readonly state?: TrustCardKeyState;
}

/** The footer row under the card (the status bar's place): the card's real keys, in place of the model name. While paused it also says the text is kept. */
export function trustCardFooterKeys(options: TrustCardFooterOptions): string {
  const esc = options.current !== undefined ? "esc no change" : "esc decide later";
  if (options.state === "paused") {
    return options.compact === true ? `Enter paused · text kept · ↑↓ unlocks · ${esc}` : `trust card · Enter is paused, text kept for your next message · ↑/↓ or tab unlocks · ${esc}`;
  }
  const remember = options.state === "unlocked" ? "" : "space remember · ";
  return options.compact === true ? `Enter confirm · ↑↓ · ${esc}` : `trust card · Enter confirm the highlighted row · ↑/↓ or tab move · ${remember}${esc}`;
}

/** The card's key row: the keys, then the Esc word where the row has room for it (the footer row always names Esc). */
export function trustHintLine(keys: string, escWord: string, innerWidth: number | undefined): string {
  const full = `${keys} · ${escWord}`;
  return innerWidth === undefined || full.length <= innerWidth ? full : keys;
}

/** Width-fitted footer keys under the trust card: above 60 columns it drops only non-key words so every key stays on one row; at 60 columns or fewer App passes `compact`, which returns the compact footer. */
export function trustCardFooterKeysForWidth(
  columns: number | undefined,
  options: TrustCardFooterOptions = {}
): string {
  const base = trustCardFooterKeys(options);
  if (options.compact === true && options.state === "paused" && columns !== undefined && base.length > columns) {
    return "Enter paused · text kept · ↑↓ unlocks"; // no room for Esc: the card's own key row names it
  }
  if (options.compact === true || columns === undefined || base.length <= columns) return base;
  const esc = options.current !== undefined ? "esc no change" : "esc decide later";
  if (options.state === "paused") {
    const kept = `Enter is paused · text kept for your next message · ↑/↓/tab unlocks · ${esc}`;
    return kept.length <= columns ? kept : `Enter paused · text kept · ↑/↓/tab unlocks · ${esc}`;
  }
  const remember = options.state === "unlocked" ? "" : "space remember · ";
  const fitted = `trust card · Enter confirm · ↑/↓/tab move · ${remember}${esc}`;
  if (fitted.length <= columns) return fitted;
  const short = `Enter confirm · ↑/↓/tab move · ${remember}${esc}`;
  if (short.length <= columns) return short;
  return `Enter confirm · ↑/↓/tab · ${remember}${esc}`;
}
import { asConsentKey } from "../terminal-input-guard.js";
import { folderInRows, outsideRows, printableName, textInRows, wrapOutside } from "../../../consent-text.js";
import { maskForDisplay } from "../../../display-cut.js";
import { printableLine } from "../../terminal-text-sanitizer.js";
import { inFlowBottom } from "../live-region-cap.js";
import { liveRegionRowLimit } from "../live-viewport.js";
import { shareRows, useRowsLeft } from "../trust-card-rows.js";
