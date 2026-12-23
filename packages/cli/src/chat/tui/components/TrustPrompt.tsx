import { Box, Text, useInput } from "ink";
import { useLayoutEffect, useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import type { DirectoryTrustDecision, DirectoryTrustResolution, TrustCeremonyModel } from "../../directory-trust.js";
import { describeDirectoryTrustNow, trustResolutionAllowsRelaxations } from "../../directory-trust.js";
import { directoryTrustPreview, printableName } from "../../directory-trust-preview.js";
import {
  CONSENT_DISARM_NOTICE,
  type ConsentKey,
  consentGesture,
  consentShortcutsArmed,
  safeDefaultIndex
} from "../consent-gesture.js";
import { carriesPasteMarker, sanitizeStrayPromptText } from "../terminal-input.js";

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
 * Keys: Enter confirm (on the preview row: show or hide the preview) · ↑/↓ or Tab select · Space remember · Esc decide
 * later. While mounted this overlay owns the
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
  const gesture = consentGesture(ch, key, sel, TRUST_OPTIONS, typed);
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

export function TrustPrompt({ theme, ceremony, columns, rows, onDecide, onStrayInput, current, now = Date.now, opensOn, saved, inventory, maxInventoryRows }: TrustPromptProps) {
  const [sel, setSel] = useState(() => trustDefaultIndex(opensOn));
  /**
   * Which option Enter would confirm. A REF for the same staleness reason as {@link typedRef}: `useInput` closes
   * over React state, so a move and the Enter that follows it inside one commit window would be judged against the
   * PREVIOUS highlight. The state above is the render mirror; this ref is what the decision reads. Both start on the
   * same opening index (the ref keeps the first render's `sel`).
   */
  const selRef = useRef(sel);
  const decisionPending = useRef(false);
  /** The card does not show the folder with the question ({@link TRUST_TOO_SMALL}). True until the first layout is measured. */
  const tooSmallRef = useRef(rows !== undefined);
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
  /** Anything typed or pasted has reached the card: Space is text for its lifetime (prose never saves). */
  const strayRef = useRef(false);
  const [locked, setLocked] = useState(false);
  const shownAtRef = useRef<number | undefined>(undefined);
  if (shownAtRef.current === undefined) {
    shownAtRef.current = now();
  }
  /** The one-time preview's lines while it is open (names only, read when asked); undefined when closed. */
  const [preview, setPreview] = useState<readonly string[] | undefined>(undefined);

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
    // A paste is never a keystroke: its marker alone locks the remember toggle (a pasted space must not save).
    if (carriesPasteMarker(input)) {
      markStray();
    }
    // Consent rule 9's arming, shared with the approval card's digit shortcuts: a cue that saves needs the same.
    const armed = consentShortcutsArmed({ shownMs: now() - (shownAtRef.current ?? 0), strayText: strayRef.current, arrivalBarrier: false });
    const action = trustPromptAction(input, key as ConsentKey, selRef.current, typedRef.current, armed);
    if (action.kind === "decide") {
      if (action.decision === "trusted" && tooSmallRef.current) return; // the card says why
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
      if (TRUST_OPTIONS[next] === "trusted" && tooSmallRef.current) return;
      selRef.current = next;
      setSel(next);
    } else if (action.kind === "text") {
      // W5-01 — hand back what the user SAID, not what the terminal wrapped it in. A chunk of nothing but paste
      // markers or escape bytes is not typing, so it must not arm the Enter barrier either.
      const spoken = sanitizeStrayPromptText(action.text);
      if (spoken === undefined) {
        return;
      }
      typedRef.current = true;
      setTypedHint(true);
      setRefusal(undefined);
      markStray();
      // After prose the option under the cursor is the safe one: only a deliberate ↑ reaches "trust".
      selRef.current = trustSafeIndex();
      setSel(trustSafeIndex());
      onStrayInput?.(spoken);
    } else if (action.kind === "refuse") {
      setRefusal(action.reason);
    }
  });

  const width = columns !== undefined ? Math.min(columns, 88) : undefined;
  const short = rows !== undefined && rows <= 17;
  const compact = columns !== undefined && columns <= 60;
  const { escalation } = ceremony, inner = width !== undefined ? width - 4 : undefined, noteText = printableName(escalation.scopeNote);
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
  const compactStored = "~/.omega/directory-trust · /trust · /trust reset";
  const stored = compact
    ? (Math.min(columns ?? 0, 88) - 4 >= compactStored.length ? compactStored : "~/.omega/directory-trust · /trust")
    : "~/.omega/directory-trust (out-of-repo) · /trust changes it · /trust reset";

  // The parts that can be shortened share the rows the rest of the card, and what is drawn under it, leave free.
  const across = short ? width ?? 40 : inner ?? Infinity, lead = short ? "" : "directory  ";
  const reasonText = !short && escalation.escalated && escalation.reason !== undefined ? `▲ ${printableName(escalation.reason)}` : "";
  const previewLines = short || preview === undefined ? [] : preview.flatMap((line) => wrapOutside(`  ${line}`, across).split("\n"));
  const inventoryRows = (most?: number): string[] => short || inventory === undefined ? [] : trustCardInventoryLines(inventory, width, compact, most);
  const room = useRowsLeft(rows);
  const share = shareRows(room.left, [
    [1, outsideRows(`${lead}${printableName(ceremony.directory)}`, across)],
    [1, short ? 0 : outsideRows(noteText, across)],
    [1, reasonText === "" ? 0 : outsideRows(reasonText, across)],
    [2, inventoryRows(maxInventoryRows).length],
    [2, previewLines.length]
  ]);
  const [pathRows = 1, noteRows = 1, reasonRows = 1, listRows = 2, previewRows = 2] = share.rows;
  const folder = folderInRows(ceremony.directory, across, pathRows, lead);
  const note = short ? "" : textInRows(noteText, across, noteRows), reason = reasonText === "" ? "" : textInRows(reasonText, across, reasonRows);
  const tooSmall = share.short || folder === undefined || note === undefined || reason === undefined;
  useLayoutEffect(() => {
    if (room.measure()) return; // drawn again at once with the rows just measured
    tooSmallRef.current = tooSmall;
    if (!tooSmall || TRUST_OPTIONS[selRef.current] !== "trusted") return;
    selRef.current = trustSafeIndex();
    setSel(trustSafeIndex());
    rememberRef.current = false;
    setRemember(false);
  });
  const directory = wrapOutside(`${lead}${folder ?? DOES_NOT_FIT}`, across);
  const smallNotice = tooSmall ? <Box ref={room.part(3)}><Text color={theme.warn} bold wrap="truncate-end">{`${TRUST_TOO_SMALL}${preview !== undefined ? " or close the preview" : ""}`}</Text></Box> : null;

  if (short) {
    return (
      <Box ref={room.card} flexDirection="column" {...(width !== undefined ? { width } : {})}>
        <Text bold color={theme.warn}>Directory trust check</Text>
        <Box ref={room.part(0)}><Text color={theme.text}>{directory}</Text></Box>
        <Text color={theme.warn} wrap="truncate-end">{printableName(escalation.reason ?? escalation.scopeNote)}</Text>
        <Text color={theme.warn}>Risk: prompt injection</Text>
        <Text color={theme.success}>Risky shell still requires approval</Text>
        <Text color={theme.muted}>Trust · Run reduced · Preview</Text>
        <Text color={theme.text} bold>{`Selected: ${TRUST_LABELS[selected]}`}</Text>
        <Text color={theme.muted}>{locked ? "Remember: off after typing" : `Remember: ${remember ? "on" : "off"} (space)`}</Text>
        {refusal ? <Text color={theme.warn} wrap="truncate-end">{refusal}</Text> : null}
        {preview && <Text wrap="truncate-end">{preview.join(", ") || "No files to load"}</Text>}
        {smallNotice}
        <Text color={theme.muted}>{`↑↓ select · Enter · ${escWord}`}</Text>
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
        <Text color={theme.text} bold>{current !== undefined ? "Directory trust check" : "New directory — trust check"}</Text>
      </Box>
      <Box ref={room.part(0)}><Text color={theme.muted}>{directory}</Text></Box>
      {current !== undefined ? <Text color={theme.text}>{`now  ${current}`}</Text> : null}
      <Box ref={room.part(1)} flexDirection="column">
        <Text color={theme.muted}>{wrapOutside(note ?? DOES_NOT_FIT, across)}</Text>
        {reasonText !== "" ? <Text color={theme.warn}>{wrapOutside(reason ?? DOES_NOT_FIT, across)}</Text> : null}
        {inventoryRows(listRows).map((line, index) => (
          <Text key={`inventory-${index}`} color={index === 0 ? theme.text : theme.muted}>{line}</Text>
        ))}
      </Box>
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
          <Box ref={room.part(2)} flexDirection="column">
            {trustCardRows(previewLines, across, previewRows).map((line, index) => <Text key={`preview-${index}`} color={theme.muted}>{line}</Text>)}
          </Box>
        </Box>
      ) : null}
      <Text color={remember ? theme.warn : theme.muted}>{trustRememberLine({ remember, locked, saved }, compact)}</Text>
      {smallNotice}
      <Text color={theme.muted}>
        {compact ? hint : `${hint}  ·  ${ceremony.contractVersion}`}
      </Text>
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
  const drawn = compact
    ? directoryTrustInventoryLines(inventory, { compact }).map((line) => (inner !== undefined && line.length > inner ? `${line.slice(0, Math.max(1, inner - 1))}…` : line))
    : directoryTrustInventoryLines(inventory, { ...(inner !== undefined ? { width: inner } : {}), compact });
  return trustCardRows(drawn.flatMap((line) => wrapOutside(line, inner).split("\n")), inner, maxRows);
}

/** `lines` in at most `maxRows` rows (at least two): the last row then says how many were left out. */
function trustCardRows(lines: string[], inner: number | undefined, maxRows?: number): string[] {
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

/** The footer row under the card (the status bar's place): the card's real keys, in place of the model name. */
export function trustCardFooterKeys(options: { readonly current?: string | undefined; readonly compact?: boolean }): string {
  const esc = options.current !== undefined ? "esc no change" : "esc decide later";
  return options.compact === true ? `Enter confirm · ↑↓ · ${esc}` : `trust card · Enter confirm the highlighted row · ↑/↓ or tab move · space remember · ${esc}`;
}

/** The card's key row: the keys, then the Esc word where the row has room for it (the footer row always names Esc). */
export function trustHintLine(keys: string, escWord: string, innerWidth: number | undefined): string {
  const full = `${keys} · ${escWord}`;
  return innerWidth === undefined || full.length <= innerWidth ? full : keys;
}

/** Width-fitted footer keys under the trust card: above 60 columns it drops only non-key words so every key stays on one row; at 60 columns or fewer App passes `compact`, which returns the compact footer. */
export function trustCardFooterKeysForWidth(
  columns: number | undefined,
  options: { readonly current?: string | undefined; readonly compact?: boolean } = {}
): string {
  const base = trustCardFooterKeys(options);
  if (options.compact === true || columns === undefined || base.length <= columns) return base;
  const esc = options.current !== undefined ? "esc no change" : "esc decide later";
  const fitted = `trust card · Enter confirm · ↑/↓/tab move · space remember · ${esc}`;
  if (fitted.length <= columns) return fitted;
  const short = `Enter confirm · ↑/↓/tab move · space remember · ${esc}`;
  if (short.length <= columns) return short;
  return `Enter confirm · ↑/↓/tab · space remember · ${esc}`;
}
import { asConsentKey } from "../terminal-input-guard.js";
import { folderInRows, outsideRows, textInRows, wrapOutside } from "../../../consent-text.js";
import { shareRows, useRowsLeft } from "../trust-card-rows.js";

/** Shown while the window cannot hold the folder and the question together. Trust cannot be chosen then. */
export const TRUST_TOO_SMALL = "Window too small to trust: enlarge it";
/** In place of a path or a scope that the rows cannot hold, with both of its ends, at all. */
const DOES_NOT_FIT = "… (does not fit)";
