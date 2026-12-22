import { Box, Text, useInput } from "ink";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import type { DirectoryTrustDecision, DirectoryTrustResolution, TrustCeremonyModel } from "../../directory-trust.js";
import { describeDirectoryTrustNow, trustResolutionAllowsRelaxations } from "../../directory-trust.js";
import { directoryTrustPreview } from "../../directory-trust-preview.js";
import {
  CONSENT_DISARM_NOTICE,
  type ConsentKey,
  consentGesture,
  consentShortcutsArmed,
  safeDefaultIndex
} from "../consent-gesture.js";
import { pasteMarkerEdge, sanitizeStrayPromptText } from "../terminal-input.js";
import { PASTE_STALE_MS } from "../terminal-input-guard.js";
import { applyComposerKey } from "./Composer.js";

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
 * card offers three rows: "trust this directory", "run reduced", and "preview what would load", a one-time preview
 * that lists those files and settings by name ({@link directoryTrustPreview}) and decides nothing. A card that is
 * dismissed (Esc, Ctrl-C, a closed window) leaves the directory undecided, which is reduced.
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
 * Omega security prompt ({@link consentGesture}): letters are inert and kept for the composer, Enter is refused
 * (visibly) once the user has typed, and the first navigation key after typing disarms and moves nothing. Two rules
 * keep the T4b guarantee ("a typed sentence plus one reflex key plus Enter takes the safe outcome") on a card that
 * may open on "trust":
 *
 *   - Typing at the card moves the highlight to "run reduced" and turns remember off, so after prose the option
 *     under the cursor is the safe one and only a deliberate ↑ reaches "trust".
 *   - Once anything was typed or pasted here, Space is text for the card's lifetime, so prose can never save a choice.
 *
 * Keys: Enter confirm (on the preview row: show or hide the preview) · ↑/↓ or Tab/Shift-Tab select · Space remember ·
 * Backspace edits the kept text · Esc decide later. While mounted this overlay owns the
 * keyboard (App stands its global handler down), exactly like every other overlay.
 */
export interface TrustPromptProps extends WithTheme {
  readonly ceremony: TrustCeremonyModel;
  /** Terminal width — caps the card so it doesn't stretch into a full-width empty band. */
  readonly columns?: number;
  readonly rows?: number;
  readonly onDecide: (choice: TrustPromptChoice) => void;
  /**
   * T4 — text the user typed while this card was up. The overlay REPLACES the composer, so without this the
   * sentence they were writing is destroyed by the prompt that interrupted them. Absent ⇒ stray typing is inert.
   */
  readonly onStrayInput?: (text: string) => void;
  /** Backspace at the card: remove the last character of the kept draft ({@link trustCardEraseDraft}). */
  readonly onStrayErase?: () => void;
  /**
   * `/trust` mid-session: one line saying what applies now. Present ⇒ the card was opened on purpose, its title says
   * so, and Esc keeps what applies. Absent ⇒ the launch card, where Esc is "decide later".
   */
  readonly current?: string;
  /** Clock seam for the remember toggle's arming (ms). Defaults to `Date.now`. */
  readonly now?: () => number;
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
  /** Rows the card may take (the terminal less the rows App draws under it): the card cuts its least needed rows to fit. */
  readonly maxRows?: number | undefined;
  /** Where the trust log lives, for display ({@link trustCardStoreDir}). Absent ⇒ the default `~/.omega/directory-trust`. */
  readonly storeDir?: string | undefined;
  /** Reports whether typing has taken Enter or remember off the card, so the footer row under it can say so. */
  readonly onKeyStateChange?: ((state: TrustCardKeyState) => void) | undefined;
}

/** What the card hands back: a decision (saved only when `remember`), or nothing decided (Esc, Ctrl-C). */
export type TrustPromptChoice =
  | { readonly kind: "later" }
  | { readonly kind: "decide"; readonly decision: DirectoryTrustDecision; readonly remember: boolean };

/**
 * Options in menu order: "trust this directory", then "run reduced". From `trusted` every key moves toward `reduced`;
 * from `reduced` only ↑ or ← reaches `trusted`, one aimed key. Where the card OPENS is {@link trustCardOpensOn} (lead
 * rulings 270 and 307): on `reduced` wherever this session runs reduced (an undecided directory included), so one
 * Enter on `trusted` cannot widen it, and on the `/trust` card over a saved `reduced`; on `trusted` only on a `/trust`
 * card in a trusted session. After typing, the highlight is put on `reduced` (see the class comment).
 */
export const TRUST_OPTIONS: readonly TrustCardOption[] = ["trusted", "reduced", "preview"] as const;

/** A row of the card: one of the two decisions, or the one-time preview, which decides nothing. */
export type TrustCardOption = DirectoryTrustDecision | "preview";

/** The outcome typing falls back to: the recoverable one. */
const SAFE_TRUST_DECISION: DirectoryTrustDecision = "reduced";

export const TRUST_LABELS: Record<TrustCardOption, string> = {
  trusted: "trust this directory",
  reduced: "run reduced",
  preview: "preview what would load"
};

/** Plain-language gloss for the highlighted option. */
export const TRUST_OPTION_GLOSS: Record<TrustCardOption, string> = {
  trusted: "its AGENTS.md and saved approvals apply",
  reduced: "its AGENTS.md stays out and saved approvals ask again",
  preview: "lists the files and settings trust would load, by name; decides nothing"
};

export type TrustPromptAction =
  | { readonly kind: "decide"; readonly decision: DirectoryTrustDecision }
  /** Enter on "preview what would load": show (or hide) the one-time preview. Decides nothing. */
  | { readonly kind: "preview" }
  /** Esc / Ctrl-C: nothing decided ("decide later" at launch, "no change" on `/trust`). */
  | { readonly kind: "later" }
  /** Backspace / Delete: erase from the kept draft. Decides nothing and leaves the Enter barrier as it is. */
  | { readonly kind: "erase" }
  /** Space while the card is armed: flip "remember". Decides nothing. */
  | { readonly kind: "toggleRemember" }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  /** T4b · rule 6 — the first navigation key after typing: lifts the Enter barrier, moves nothing. */
  | { readonly kind: "disarm" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "refuse"; readonly reason: string }
  /** An Alt chord (input guard rule 6 keeps a merged ESC + key whole here): types nothing, but Enter waits for a navigation key. */
  | { readonly kind: "chord" }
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

/** The card's keys: the consent keys plus Shift (for Shift-Tab) and the two that erase. */
export interface TrustKey extends ConsentKey {
  readonly shift?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
}

/** The draft after text typed at the card: whitespace alone never starts a draft (it would be invisible). */
export function trustCardKeptDraft(draft: string, text: string): string {
  return draft.length === 0 && text.trim().length === 0 ? draft : draft + text;
}

const BACKSPACE_KEY = {
  return: false, shift: false, backspace: true, delete: false, upArrow: false, downArrow: false,
  leftArrow: false, rightArrow: false, ctrl: false, meta: false, tab: false, escape: false
} as const;

/** The draft after Backspace at the card: the composer's own erase at the end (a paste token goes as one unit). */
export function trustCardEraseDraft(draft: string): string {
  return applyComposerKey({ value: draft, historyIndex: 0 }, "", BACKSPACE_KEY, []).value;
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
  key: TrustKey,
  sel: number,
  typed = false,
  rememberArmed = false
): TrustPromptAction {
  if (key.backspace === true || key.delete === true) {
    return { kind: "erase" };
  }
  if (ch === " " && key.escape !== true && key.return !== true && key.meta !== true && !typed && rememberArmed) {
    return { kind: "toggleRemember" };
  }
  // Shift-Tab moves back like ↑ (toward "trust", which ↑ already reaches); after typing it only disarms, as ↑ does.
  const gestureKey: ConsentKey = key.tab === true && key.shift === true ? { upArrow: true } : key;
  const gesture = consentGesture(ch, gestureKey, sel, TRUST_OPTIONS, typed);
  switch (gesture.kind) {
    case "cancel":
      return { kind: "later" };
    case "commit":
      return gesture.option === "preview" ? { kind: "preview" } : { kind: "decide", decision: gesture.option };
    case "move":
      return { kind: "move", delta: gesture.delta };
    case "disarm":
      return { kind: "disarm" };
    case "text":
      // An Alt chord is a chord, never text (Esc, which Ink also flags as meta, was handled above). It may be a real
      // Esc merged with the next key, so it still holds Enter back as typing does.
      return key.meta === true ? { kind: "chord" } : { kind: "text", text: gesture.text };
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

export function TrustPrompt({ theme, ceremony, columns, rows, onDecide, onStrayInput, onStrayErase, current, now = Date.now, opensOn, saved, inventory, maxInventoryRows, maxRows, storeDir = DEFAULT_TRUST_STORE_DIR, onKeyStateChange }: TrustPromptProps) {
  const [sel, setSel] = useState(() => trustDefaultIndex(opensOn));
  /**
   * Which option Enter would confirm. A REF for the same staleness reason as {@link typedRef}: `useInput` closes
   * over React state, so a move and the Enter that follows it inside one commit window would be judged against the
   * PREVIOUS highlight. The state above is the render mirror; this ref is what the decision reads. Both start on the
   * same opening index (the ref keeps the first render's `sel`).
   */
  const selRef = useRef(sel);
  const decisionPending = useRef(false);
  /**
   * T4 — has the user typed at this card since it opened or since their last navigation key? Enter cannot decide
   * while this is set. A REF, deliberately: React state is a commit behind.
   */
  const typedRef = useRef(false);
  /**
   * When the last event of an open bracketed paste arrived (undefined: no paste open). Ink splits a paste at every
   * ESC, so its arrows, Tabs and line breaks reach the card as separate keys: between the markers every event is
   * clipboard content, never a gesture. A paste whose end marker is lost closes after `PASTE_STALE_MS` of quiet.
   */
  const pasteAtRef = useRef<number | undefined>(undefined);
  /** Display mirror of {@link typedRef} — never read for the decision. */
  const [typedHint, setTypedHint] = useState(false);
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  /** "remember" — a REF for the decision, mirrored in state for the render. */
  const rememberRef = useRef(false);
  const [remember, setRemember] = useState(false);
  /** Anything typed or pasted has reached the card: Space is text for its lifetime (prose never saves). */
  const strayRef = useRef(false);
  const [locked, setLocked] = useState(false);
  const shownAtRef = useRef<number | undefined>(undefined);
  if (shownAtRef.current === undefined) {
    shownAtRef.current = now();
  }
  /** The one-time preview's lines while it is open (names only, read when asked); undefined when closed. */
  const [preview, setPreview] = useState<readonly string[] | undefined>(undefined);

  useEffect(() => {
    onKeyStateChange?.({ typed: typedHint, locked });
  }, [typedHint, locked, onKeyStateChange]);
  useEffect(() => () => onKeyStateChange?.({ typed: false, locked: false }), [onKeyStateChange]);

  const decide = (choice: TrustPromptChoice): void => {
    decisionPending.current = true;
    onDecide(choice);
  };
  const markStray = (): void => {
    strayRef.current = true;
    setLocked(true);
    rememberRef.current = false;
    setRemember(false);
  };
  /** Enter cannot decide until a navigation key, and the highlight goes to "run reduced". */
  const holdEnter = (): void => {
    typedRef.current = true;
    setTypedHint(true);
    // After prose the option under the cursor is the safe one: only a deliberate ↑ reaches "trust".
    selRef.current = trustSafeIndex();
    setSel(trustSafeIndex());
  };
  /** The user is talking: Enter is held back and remember is off for the card's lifetime. */
  const markTyped = (): void => {
    holdEnter();
    markStray();
  };

  useInput((input, inkKey) => { const key = asConsentKey(inkKey); // a split Esc's held key stays Alt+key: it never decides
    if (decisionPending.current) {
      return;
    }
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
    // A paste is never a keystroke: its markers count as typing, and every event between them is text. A pasted
    // line break is refused like Enter after typing; a pasted arrow, Tab or Esc moves, disarms and decides nothing.
    const at = now();
    const edge = pasteMarkerEdge(input);
    if (edge !== undefined) {
      markTyped();
      pasteAtRef.current = edge === "start" ? at : undefined;
    }
    const pasting = edge === undefined && pasteAtRef.current !== undefined && at - pasteAtRef.current <= PASTE_STALE_MS;
    pasteAtRef.current = pasting || edge === "start" ? at : undefined;
    // Consent rule 9's arming, shared with the approval card's digit shortcuts: a cue that saves needs the same.
    const armed = consentShortcutsArmed({ shownMs: at - (shownAtRef.current ?? 0), strayText: strayRef.current, arrivalBarrier: false });
    const action = trustPromptAction(input, key as TrustKey, selRef.current, typedRef.current || pasting, armed && !pasting);
    if (pasting && action.kind !== "text" && action.kind !== "refuse") {
      return;
    }
    if (action.kind === "decide") {
      decide({ kind: "decide", decision: action.decision, remember: rememberRef.current });
    } else if (action.kind === "preview") {
      setPreview((open) => (open === undefined ? directoryTrustPreview(ceremony.directory) : undefined));
      setRefusal(undefined);
    } else if (action.kind === "later") {
      decide({ kind: "later" });
    } else if (action.kind === "toggleRemember") {
      rememberRef.current = !rememberRef.current;
      setRemember(rememberRef.current);
      setRefusal(undefined);
    } else if (action.kind === "disarm") {
      // T4b · rule 6 — spend this key on handing the keyboard back; the highlight does NOT move.
      typedRef.current = false;
      setTypedHint(false);
      setRefusal(CONSENT_DISARM_NOTICE);
    } else if (action.kind === "move") {
      typedRef.current = false;
      setTypedHint(false);
      setRefusal(undefined);
      const next = Math.min(Math.max(0, selRef.current + action.delta), TRUST_OPTIONS.length - 1);
      selRef.current = next;
      setSel(next);
    } else if (action.kind === "text") {
      // W5-01 — hand back what the user SAID, not what the terminal wrapped it in. A chunk of nothing but escape
      // bytes is not typing (a paste marker already armed the barrier above), so it hands back nothing.
      const spoken = sanitizeStrayPromptText(action.text);
      if (spoken === undefined) {
        return;
      }
      setRefusal(undefined);
      markTyped();
      onStrayInput?.(spoken);
    } else if (action.kind === "chord") {
      setRefusal(undefined);
      holdEnter();
    } else if (action.kind === "erase") {
      onStrayErase?.();
    } else if (action.kind === "refuse") {
      setRefusal(action.reason);
    }
  });

  const width = columns !== undefined ? Math.min(columns, 88) : undefined;
  const inner = width !== undefined ? width - 4 : undefined;
  const compact = columns !== undefined && columns <= 60;
  // A folder name (or a git root, or a relocated Omega home) may hold a newline or an escape sequence: show it as
  // plain printable text so it cannot draw rows of its own.
  const directory = printableText(ceremony.directory);
  const shownStoreDir = printableText(storeDir);
  const shownCurrent = current !== undefined ? printableText(current) : undefined;
  const escalation = {
    ...ceremony.escalation,
    scopeNote: printableText(ceremony.escalation.scopeNote),
    ...(ceremony.escalation.reason !== undefined ? { reason: printableText(ceremony.escalation.reason) } : {})
  };
  const selected = TRUST_OPTIONS[Math.min(sel, TRUST_OPTIONS.length - 1)] ?? SAFE_TRUST_DECISION;
  const escWord = current !== undefined ? "esc no change" : "esc decide later";

  // UXC-7 / T4 — identical cell shape for active + inactive so the option widths don't jump as you move through,
  // and no bracketed letter: a bare letter does not decide, and advertising one that does nothing is worse than none.
  const options = (
    <Box flexWrap="wrap">
      {TRUST_OPTIONS.map((option, i) => {
        const cell = ` ${TRUST_LABELS[option]} `;
        return (
          <Text key={option}>{sel === i ? (
            <Text color={theme.warn} inverse bold>{cell}</Text>
          ) : (
            <Text color={theme.muted}>{cell}</Text>
          )}</Text>
        );
      })}
    </Box>
  );

  const hint = typedHint
    ? (compact
      ? `↑↓/tab hands keys back · ${escWord} · typing kept`
      : `↑/↓ or tab hands the keys back (choice does not move) · ${escWord} · your typing is kept for your next message`)
    : trustHintLine(trustKeysLine(selected, compact), escWord, columns !== undefined ? Math.min(columns, 88) - 4 : undefined);

  const risk = compact
    ? "Risk: prompt injection — files can steer the model."
    : "Risk: prompt injection — files here can steer the model; trusting a repo may widen scope.";
  const always = compact
    ? "Always: risky shell still asks; cannot self-approve."
    : "Always: risky shell and deletes still ask; repo rules cannot self-approve.";
  // The log is OUT of the repo (a clone cannot pre-approve itself); `/trust` changes a saved choice, `/trust reset`
  // forgets it. $OMEGA_HOME relocates the whole Omega home. A compact card names `/trust reset` where its interior (the
  // width less the border and padding) holds the line on one row; a narrower one, such as the 40-column card, keeps the
  // log path and `/trust` so it stays within its 16-line budget with the preview row, and the /help summary of `/trust`
  // names `/trust reset`.
  // The store folder is cut at its `/` separators to keep the row to one line (a relocated $OMEGA_HOME can be long).
  const storeRow = (suffix: string): string => `${inner !== undefined ? trustPathLines(shownStoreDir, Math.max(8, inner - stringWidth(suffix)), 1)[0] : shownStoreDir}${suffix}`;
  const compactStored = `${shownStoreDir} · /trust · /trust reset`;
  const stored = compact
    ? ((inner ?? 0) >= stringWidth(compactStored) ? compactStored : storeRow(" · /trust"))
    : storeRow(" (out-of-repo) · /trust changes it · /trust reset");

  // The full card's rows under `maxRows`: the folder wraps to as many rows as it needs, then to two, then the inventory
  // gives up rows (keeping two); when even that does not fit, the short card is drawn instead.
  const title = current !== undefined ? "Directory trust check" : "New directory — trust check";
  const directoryLines = (maxPathRows?: number): string[] =>
    inner !== undefined
      ? trustPathLines(directory, compact ? inner : inner - TRUST_DIRECTORY_LABEL.length, maxPathRows, inner - TRUST_DIRECTORY_LABEL.length)
      : [directory];
  const inventoryLines = (cap?: number): string[] => (inventory !== undefined ? trustCardInventoryLines(inventory, width, compact, cap) : []);
  const rememberText = trustRememberLine({ remember, locked, saved }, compact);
  const hintText = compact ? hint : trustHintWithVersion(hint, ceremony.contractVersion, inner);
  const plan = trustFullCardPlan({
    rows,
    maxRows,
    inner,
    directoryLines,
    inventoryLines,
    maxInventoryRows,
    texts: [
      `⚠ ${title}`,
      ...(shownCurrent !== undefined ? [`now  ${shownCurrent}`] : []),
      escalation.scopeNote,
      ...(escalation.escalated && escalation.reason !== undefined ? [`▲ ${escalation.reason}`] : []),
      risk,
      always,
      ...(refusal !== undefined ? [refusal] : compact ? [] : [`${TRUST_LABELS[selected]}: ${TRUST_OPTION_GLOSS[selected]}`]),
      ...(preview !== undefined ? ["would load if trusted (names only; nothing runs):", ...preview.map((line) => `  ${line}`)] : []),
      rememberText,
      hintText,
      stored
    ],
    cells: TRUST_OPTIONS.map((option) => ` ${TRUST_LABELS[option]} `)
  });

  if (plan === undefined) {
    // Every row is one terminal row (cut to the width); under `maxRows` the least needed rows go first, and the title,
    // the folder, the highlighted choice and the keys always stay.
    const cut = (key: string, color: string | undefined, text: string, bold = false): ReactNode => (
      <Text key={key} {...(color !== undefined ? { color } : {})} bold={bold} wrap="truncate-end">{text}</Text>
    );
    const rowWidth = width ?? 40;
    const selectedLabel = stringWidth(`Selected: ${TRUST_LABELS[selected]}`) <= rowWidth ? `Selected: ${TRUST_LABELS[selected]}` : `› ${TRUST_LABELS[selected]}`;
    const rowsWanted: readonly TrustShortRow[] = [
      { key: "title", priority: 0 },
      { key: "path", priority: 1 },
      { key: "path2", priority: 5 },
      { key: "reason", priority: 8 },
      { key: "risk", priority: 6 },
      { key: "always", priority: 7 },
      { key: "choices", priority: 3 },
      { key: "selected", priority: 0 },
      { key: "remember", priority: 4 },
      ...(refusal ? [{ key: "refusal", priority: 2 }] : []),
      ...(preview ? [{ key: "preview", priority: 2 }] : []),
      { key: "keys", priority: 0 }
    ];
    const kept = trustShortCardRows(rowsWanted, maxRows ?? rows);
    const pathLines = trustPathLines(directory, rowWidth, kept.has("path2") ? 2 : 1);
    const body: Record<string, () => ReactNode> = {
      title: () => cut("title", theme.warn, "Directory trust check", true),
      path: () => pathLines.map((line, index) => cut(`path-${index}`, theme.text, line)),
      path2: () => null,
      reason: () => cut("reason", theme.warn, escalation.reason ?? escalation.scopeNote),
      risk: () => cut("risk", theme.warn, "Risk: prompt injection"),
      always: () => cut("always", theme.success, "Risky shell still requires approval"),
      choices: () => cut("choices", theme.muted, "Trust · Run reduced · Preview"),
      selected: () => cut("selected", theme.text, selectedLabel, true),
      remember: () => cut("remember", theme.muted, locked ? "Remember: off after typing" : `Remember: ${remember ? "on" : "off"} (space)`),
      refusal: () => cut("refusal", theme.warn, refusal ?? ""),
      preview: () => cut("preview", undefined, preview?.join(", ") || "No files to load"),
      keys: () => cut("keys", theme.muted, typedHint ? `↑↓ hands keys back · ${escWord}` : `↑↓ select · Enter · ${escWord}`)
    };
    return (
      <Box flexDirection="column" {...(width !== undefined ? { width } : {})}>
        {rowsWanted.filter((row) => kept.has(row.key)).map((row) => body[row.key]?.())}
      </Box>
    );
  }
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.warn}
      paddingX={1}
      {...(theme.panel !== undefined ? { backgroundColor: theme.panel } : {})}
      {...(width !== undefined ? { width } : {})}
    >
      <Box>
        <Text color={theme.warn} bold>{"⚠ "}</Text>
        <Text color={theme.text} bold>{title}</Text>
      </Box>
      {plan.directory.map((line, index) => (
        <Text key={`directory-${index}`} color={theme.muted}>{`${index === 0 ? TRUST_DIRECTORY_LABEL : compact ? "" : " ".repeat(TRUST_DIRECTORY_LABEL.length)}${line}`}</Text>
      ))}
      {shownCurrent !== undefined ? <Text color={theme.text}>{`now  ${shownCurrent}`}</Text> : null}
      <Text color={theme.muted}>{escalation.scopeNote}</Text>
      {escalation.escalated && escalation.reason !== undefined ? (
        <Text color={theme.warn}>{`▲ ${escalation.reason}`}</Text>
      ) : null}
      {plan.inventory.map((line, index) => (
        <Text key={`inventory-${index}`} color={index === 0 ? theme.text : theme.muted}>{line}</Text>
      ))}
      <Text color={theme.warn}>{risk}</Text>
      <Text color={theme.success}>{always}</Text>
      {options}
      {refusal !== undefined ? (
        <Text color={theme.warn}>{refusal}</Text>
      ) : compact ? null : (
        <Text color={theme.muted}>{`${TRUST_LABELS[selected]}: ${TRUST_OPTION_GLOSS[selected]}`}</Text>
      )}
      {preview !== undefined ? (
        <Box flexDirection="column">
          <Text color={theme.text}>{"would load if trusted (names only; nothing runs):"}</Text>
          {preview.map((line, index) => <Text key={`preview-${index}`} color={theme.muted}>{`  ${line}`}</Text>)}
        </Box>
      ) : null}
      <Text color={remember ? theme.warn : theme.muted}>{rememberText}</Text>
      <Text color={theme.muted}>{hintText}</Text>
      <Text color={theme.dim}>{stored}</Text>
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
  const lines = compact
    ? directoryTrustInventoryLines(inventory, { compact }).map((line) => (inner !== undefined && line.length > inner ? `${line.slice(0, Math.max(1, inner - 1))}…` : line))
    : directoryTrustInventoryLines(inventory, { ...(inner !== undefined ? { width: inner } : {}), compact });
  const budget = maxRows !== undefined ? Math.max(2, Math.floor(maxRows)) : undefined;
  if (budget === undefined || lines.length <= budget) return lines;
  const kept = lines.slice(0, budget - 1);
  const more = trustCardInventoryMoreLine(lines.length - kept.length);
  return [...kept, inner !== undefined && more.length > inner ? `${more.slice(0, Math.max(1, inner - 1))}…` : more];
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { directoryTrustInventoryLines, type DirectoryTrustInventory } from "../../directory-trust-inventory.js";

/**
 * What each key does on the card, for the highlighted row: Enter does what the row says, and one arrow key then Enter
 * reaches the other choice. The card opens on "run reduced", so a plain Enter runs reduced; trusting is a deliberate
 * choice that takes the arrow first.
 */
export function trustKeysLine(selected: TrustCardOption, compact = false): string {
  if (selected === "reduced") return compact ? "Enter: run reduced · ↑ Enter: trust" : "Enter: run reduced · ↑ then Enter: trust this directory";
  if (selected === "trusted") return compact ? "Enter: trust · ↓ Enter: run reduced" : "Enter: trust this directory · ↓ then Enter: run reduced";
  return compact ? "Enter: preview · ↑ Enter: choose" : "Enter: show or hide the preview · ↑ then Enter: choose a row";
}

/** Whether typing at the card has taken keys away: `typed` (Enter refused until ↑/↓ or Tab) and `locked` (remember off). */
export interface TrustCardKeyState {
  readonly typed: boolean;
  readonly locked: boolean;
}

/** Options for the footer row: the `/trust` card's `current`, a compact width, and what typing has taken off the card. */
export interface TrustCardFooterOptions {
  readonly current?: string | undefined;
  readonly compact?: boolean;
  readonly keyState?: TrustCardKeyState | undefined;
}

/** The footer row under the card (the status bar's place): the card's real keys, in place of the model name. */
export function trustCardFooterKeys(options: TrustCardFooterOptions): string {
  const esc = options.current !== undefined ? "esc no change" : "esc decide later";
  if (options.keyState?.typed === true) {
    return options.compact === true ? `↑↓/tab hands keys back · ${esc}` : `trust card · ↑/↓ or tab hands the keys back · ${esc}`;
  }
  const remember = options.keyState?.locked === true ? "" : " · space remember";
  return options.compact === true ? `Enter confirm · ↑↓ · ${esc}` : `trust card · Enter confirm the highlighted row · ↑/↓ or tab move${remember} · ${esc}`;
}

/** The card's key row: the keys, then the Esc word where the row has room for it (the footer row always names Esc). */
export function trustHintLine(keys: string, escWord: string, innerWidth: number | undefined): string {
  const full = `${keys} · ${escWord}`;
  return innerWidth === undefined || full.length <= innerWidth ? full : keys;
}

/** Width-fitted footer keys under the trust card: above 60 columns it drops only non-key words so every key stays on one row; at 60 columns or fewer App passes `compact`, which returns the compact footer. */
export function trustCardFooterKeysForWidth(columns: number | undefined, options: TrustCardFooterOptions = {}): string {
  const base = trustCardFooterKeys(options);
  if (options.compact === true || columns === undefined || base.length <= columns) return base;
  const esc = options.current !== undefined ? "esc no change" : "esc decide later";
  if (options.keyState?.typed === true) return `↑/↓/tab hands keys back · ${esc}`;
  const remember = options.keyState?.locked === true ? "" : " · space remember";
  const fitted = `trust card · Enter confirm · ↑/↓/tab move${remember} · ${esc}`;
  if (fitted.length <= columns) return fitted;
  const short = `Enter confirm · ↑/↓/tab move${remember} · ${esc}`;
  if (short.length <= columns) return short;
  return `Enter confirm · ↑/↓/tab${remember} · ${esc}`;
}

/** Where the trust log lives, as the card names it: the folder of `directoryTrustStorePath(env)`, with the home as `~`. */
export function trustCardStoreDir(env: NodeJS.ProcessEnv = process.env): string {
  return homeRelativeDisplayPath(path.dirname(directoryTrustStorePath(env)));
}

/** The store folder the card names when App passes none: the default Omega home. */
export const DEFAULT_TRUST_STORE_DIR = "~/.omega/directory-trust";

/** The label before the folder on the full card's `directory` row. */
const TRUST_DIRECTORY_LABEL = "directory  ";

/** The key row with the trust contract version after it, where the row holds both; otherwise the keys alone. */
export function trustHintWithVersion(hint: string, version: string, innerWidth: number | undefined): string {
  const full = `${hint}  ·  ${version}`;
  return innerWidth === undefined || stringWidth(full) <= innerWidth ? full : hint;
}

/**
 * `directory` as rows of at most `width` columns (`firstWidth` for the first), broken after a `/` (a segment longer
 * than a row is cut). With `maxRows`, leading segments are dropped behind `…/` until the rest fits.
 */
export function trustPathLines(directory: string, width: number, maxRows?: number, firstWidth = width): string[] {
  const rest0 = Math.max(4, Math.floor(width));
  const first = Math.max(4, Math.floor(firstWidth));
  const segments = directory.split(/(?<=\/)/u);
  const wrap = (parts: readonly string[]): string[] => {
    const lines: string[] = [];
    let line = "";
    const room = (): number => (lines.length === 0 ? first : rest0);
    for (const part of parts) {
      if (line.length > 0 && stringWidth(line + part) > room()) {
        lines.push(line);
        line = "";
      }
      let rest = [...part];
      while (stringWidth(line + rest.join("")) > room()) {
        const take = Math.max(1, room() - stringWidth(line));
        lines.push(line + rest.slice(0, take).join(""));
        line = "";
        rest = rest.slice(take);
      }
      line += rest.join("");
    }
    if (line.length > 0 || lines.length === 0) lines.push(line);
    return lines;
  };
  const whole = wrap(segments);
  const limit = maxRows !== undefined ? Math.max(1, Math.floor(maxRows)) : undefined;
  if (limit === undefined || whole.length <= limit) return whole;
  for (let drop = 1; drop < segments.length; drop += 1) {
    const lines = wrap(["…/", ...segments.slice(drop)]);
    if (lines.length <= limit) return lines;
  }
  const last = [...(segments.at(-1) ?? directory)];
  return wrap([`…${last.slice(-(first + rest0 * (limit - 1) - 1)).join("")}`]).slice(-limit);
}

/** What {@link trustFullCardPlan} lays out: the card's rows besides the folder and the inventory, and how to build those two. */
export interface TrustFullCardInput {
  readonly rows: number | undefined;
  readonly maxRows: number | undefined;
  /** The card's interior width (its width less border and padding); undefined when the terminal width is unknown. */
  readonly inner: number | undefined;
  readonly directoryLines: (maxPathRows?: number) => string[];
  readonly inventoryLines: (cap?: number) => string[];
  readonly maxInventoryRows: number | undefined;
  /** Every other text row of the card, each as one `<Text>` that wraps at `inner`. */
  readonly texts: readonly string[];
  /** The option cells of the wrapping choices row. */
  readonly cells: readonly string[];
}

/**
 * The full bordered card's folder and inventory rows, cut so the whole card fits `maxRows`; undefined when the short
 * card must be drawn instead (17 rows or fewer, or a full card that cannot fit even with a two-row folder and a
 * two-row inventory).
 */
export function trustFullCardPlan(input: TrustFullCardInput): { readonly directory: string[]; readonly inventory: string[] } | undefined {
  if (input.rows !== undefined && input.rows <= 17) return undefined;
  const wholeDirectory = input.directoryLines();
  const wholeInventory = input.inventoryLines(input.maxInventoryRows);
  if (input.maxRows === undefined || input.inner === undefined) return { directory: wholeDirectory, inventory: wholeInventory };
  const inner = Math.max(1, input.inner);
  const rowsOf = (lines: readonly string[]): number => lines.reduce((sum, line) => sum + textRowCount(line, inner), 0);
  let choiceRows = 1;
  let used = 0;
  for (const cell of input.cells) {
    const cellWidth = stringWidth(cell);
    if (used > 0 && used + cellWidth > inner) {
      choiceRows += 1;
      used = 0;
    }
    used += cellWidth;
  }
  const fixed = 2 + rowsOf(input.texts) + choiceRows;
  const budget = Math.floor(input.maxRows) - fixed;
  if (rowsOf(wholeDirectory) + rowsOf(wholeInventory) <= budget) return { directory: wholeDirectory, inventory: wholeInventory };
  const directory = wholeDirectory.length > 2 ? input.directoryLines(2) : wholeDirectory;
  const left = budget - rowsOf(directory);
  if (rowsOf(wholeInventory) <= left) return { directory, inventory: wholeInventory };
  for (let cap = Math.min(wholeInventory.length, left); cap >= 2; cap -= 1) {
    const inventory = input.inventoryLines(input.maxInventoryRows !== undefined ? Math.min(input.maxInventoryRows, cap) : cap);
    if (rowsOf(inventory) <= left) return { directory, inventory };
  }
  return undefined;
}

/** A row of the short card and how much it is needed: 0 always stays, a higher number goes first. */
export interface TrustShortRow {
  readonly key: string;
  readonly priority: number;
}

/** The keys of the rows that fit in `maxRows`, taken by priority; with no budget, every row. */
export function trustShortCardRows(rowsWanted: readonly TrustShortRow[], maxRows: number | undefined): ReadonlySet<string> {
  if (maxRows === undefined) return new Set(rowsWanted.map((row) => row.key));
  const essential = rowsWanted.filter((row) => row.priority <= 1).length;
  const budget = Math.max(essential, Math.floor(maxRows));
  const ranked = rowsWanted.map((row, index) => ({ row, index })).sort((a, b) => a.row.priority - b.row.priority || a.index - b.index);
  return new Set(ranked.slice(0, budget).map(({ row }) => row.key));
}

import path from "node:path";
import stringWidth from "string-width";
import { directoryTrustStorePath } from "../../directory-trust.js";
import { homeRelativeDisplayPath } from "../../sandbox-policy.js";
import { printableText } from "../../directory-trust-inventory.js";
import { textRowCount } from "../live-viewport.js";
import { asConsentKey } from "../terminal-input-guard.js";
