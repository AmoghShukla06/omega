/**
 * What Enter, Tab and 1-9 mean while a slash menu is open. One concern: turning (typed text, highlighted
 * row, which key, did the user navigate) into an outcome. The Composer only applies the answer, and the
 * hint line under the composer names the same answer before the key is pressed.
 *
 * The contract is the one every keyboard picker teaches: Tab completes, Enter runs, Esc closes.
 *
 * History, so nobody re-learns it:
 *  - OMEGA-QA-041 — the menu also lists rows that only match through their description, so a token the
 *    user typed in full can leave a DIFFERENT command highlighted (`/connectors` highlights `/connect`).
 *    Enter used to overwrite the composer with that neighbour. Enter still runs exactly what was typed
 *    on such a row.
 *  - Enter on a prefix (`/mo` against `/model`) used to complete the name and need a second Enter. Two
 *    presses for one command was the main thing that made the picker feel sticky; the highlighted row is
 *    on screen and the hint line says `⏎ run /model`, so Enter now runs it. Commands that end the session,
 *    discard work or stop a turn are the exception: from a partial query Enter only fills their name.
 */

/** The menu row Enter landed on (structural — avoids importing the TUI's command info type). */
export interface SlashMenuCandidate {
  readonly name: string;
  readonly aliases?: readonly string[];
  /**
   * How the typed query matched this row (`filterSlashEntries`). Absent ⇒ inferred: a row the typed text
   * is a strict prefix of counts as a prefix match, anything else as a description-only (`semantic`) match.
   */
  readonly matchKind?: "exact" | "prefix" | "alias" | "fuzzy" | "semantic" | "browse";
  /**
   * What running it does (`command-only`, `model-turn`, `model-workflow`). From a partial name Enter runs
   * only an instant command; one that asks the AI or starts a workflow is filled in and waits.
   */
  readonly turnEffect?: string;
}

export type SlashMenuEnterOutcome =
  /** Submit `text` verbatim — it is what the user typed, or the command they picked. */
  | { readonly kind: "run"; readonly text: string }
  /** Put `${name} ` in the composer and wait; the user picked this row but has not run it. */
  | { readonly kind: "complete"; readonly name: string };

export interface SlashMenuEnterInput {
  /** The composer's current text (untrimmed is fine). */
  readonly typed: string;
  /** The highlighted row. */
  readonly picked: SlashMenuCandidate;
  /** True when this came from Enter; false for Tab and 1-9 quick-pick, which complete. */
  readonly fromEnter: boolean;
  /** True once the user has moved the highlight with ↑/↓ for the current query (a group tab does not count). */
  readonly navigated: boolean;
  /**
   * F15 — every command name and alias the composer knows (lowercase), INCLUDING the alias stubs the
   * menu never lists. A token the user typed in full is a command in its own right even when the menu
   * highlights a longer one it happens to prefix.
   */
  readonly knownTokens?: ReadonlySet<string>;
  /**
   * The picked command needs something after it before it can do its job: a required argument
   * (`/background <agent> <task>`), or a value list the composer offers next (`/effort`). Enter then
   * fills `/name ` and opens that step instead of running the command bare.
   */
  readonly wantsArgument?: boolean;
}

/**
 * Instant commands Enter never runs from a PARTIAL query: they end the session, throw away or rewrite work,
 * memory or the session, stop or restart a turn, or run a shell command. `/e` must not quit, `/t` must not
 * run the tests, `/co` must not re-run a cancelled turn (`/continue`). Typed in full, or reached with the
 * arrows, they run; from a partial query Enter fills the name. (AI and workflow commands: by `turnEffect`.)
 */
export const SLASH_ENTER_GUARDED: ReadonlySet<string> = new Set([
  "/exit",
  "/quit",
  "/q",
  "/logout",
  "/signout",
  "/stop",
  "/cancel",
  "/cancel-task",
  "/continue",
  "/clear",
  "/cls",
  "/new",
  "/reset",
  "/delete",
  "/forget",
  "/archive",
  "/rewind",
  "/checkpoint",
  "/undo",
  "/redo",
  "/rollback",
  "/test",
  "/lint",
  "/dream",
  "/init",
  "/fork",
]);

/**
 * What Enter (or Tab, or a 1-9 quick-pick) does on the open command menu. Tab completes, Enter runs:
 *
 *  - Tab and 1-9 put the highlighted command in the composer and wait (they never run anything);
 *  - Enter on a command typed in full runs it — the name, one of its aliases, or (F15) any known token;
 *  - Enter on a row the user reached — by typing a prefix of it, by its letters (`/mdl` → `/model`), or
 *    by moving the highlight — runs THAT row, which the hint line names (`⏎ run /model`). It fills the
 *    name instead when the command needs an argument first, and, from a partial query only, when the
 *    command is one of the {@link SLASH_ENTER_GUARDED} or asks the AI or starts a workflow — a few
 *    letters must not quit the chat or spend a model turn;
 *  - on a bare `/`, nothing is typed yet: Enter fills the highlighted row unless the arrows chose it;
 *  - Enter on a row that only matched through its description runs what was typed (OMEGA-QA-041:
 *    `/connectors` is a whole word the user meant, not a request for `/connect`). An unregistered token
 *    then gets the honest "unknown command" answer with a suggestion.
 */
export function resolveSlashMenuEnter(input: SlashMenuEnterInput): SlashMenuEnterOutcome {
  const typed = input.typed.trim();
  const complete: SlashMenuEnterOutcome = { kind: "complete", name: input.picked.name };
  if (!input.fromEnter || typed.length === 0) {
    return complete;
  }
  if (equalsCommand(typed, input.picked.name)) {
    // Normalize to the registered spelling (the typed token may differ only in case).
    return { kind: "run", text: input.picked.name };
  }
  if ((input.picked.aliases ?? []).some((alias) => equalsCommand(typed, alias))) {
    // An alias the user typed dispatches on its own; running it keeps their wording.
    return { kind: "run", text: typed };
  }
  // F15 — `/cancel` highlights `/cancel-task`, `/todo` highlights `/todos`: a complete command name is
  // never "half-typed", whatever the menu ranks first.
  if (!input.navigated && input.knownTokens?.has(typed.toLowerCase()) === true) {
    return { kind: "run", text: typed };
  }
  const kind =
    input.picked.matchKind ?? (isPrefixOfCommand(typed, input.picked) ? "prefix" : "semantic");
  if (!input.navigated && kind === "browse") {
    return complete;
  }
  const reached = input.navigated || (kind !== "semantic" && kind !== "exact");
  if (!reached) {
    return { kind: "run", text: typed };
  }
  if (input.wantsArgument === true) {
    return complete;
  }
  const instant =
    input.picked.turnEffect === undefined || input.picked.turnEffect === "command-only";
  if (!input.navigated && (!instant || SLASH_ENTER_GUARDED.has(input.picked.name.toLowerCase()))) {
    return complete;
  }
  return { kind: "run", text: input.picked.name };
}

/** What the hint line under the composer says Enter will do on this row (same rule as above). */
export function describeSlashMenuEnter(input: Omit<SlashMenuEnterInput, "fromEnter">): string {
  const outcome = resolveSlashMenuEnter({ ...input, fromEnter: true });
  if (outcome.kind === "complete") {
    return input.wantsArgument === true
      ? `⏎ add arguments to ${outcome.name}`
      : `⏎ fill ${outcome.name}`;
  }
  return equalsCommand(outcome.text, input.typed.trim()) &&
    !equalsCommand(outcome.text, input.picked.name)
    ? "⏎ run typed"
    : `⏎ run ${outcome.text}`;
}

function equalsCommand(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * Is `typed` an unfinished spelling of this command? Only a strict prefix counts: `/mo` is on its
 * way to `/model`, while `/connectors` is a complete word that merely SHARES a prefix with
 * `/connect` — the operator finished typing it and meant it.
 */
function isPrefixOfCommand(typed: string, picked: SlashMenuCandidate): boolean {
  const needle = typed.toLowerCase();
  return [picked.name, ...(picked.aliases ?? [])]
    .map((name) => name.toLowerCase())
    .some((name) => name.length > needle.length && name.startsWith(needle));
}

// ── The NO-MATCH panel ───────────────────────────────────────────────────────
// GATE-TUI-001/002/003/004 — the same rule, for the panel the rule above did NOT cover.
//
// When the typed token matches nothing in the menu's entry list, the composer shows
// `No command /x — did you mean:` with fuzzy suggestions. Enter there APPLIED the highlighted
// suggestion: it rewrote the composer to `${name} ` — with a trailing space, so the composer sat in
// ARGUMENT mode. The command the user typed never ran, and the next thing they typed was submitted
// as an argument to a command they never chose. Measured in a PTY: typing `/changelog`, Enter,
// `/remote`, Enter submitted the single line `/channels /remote`. Two commands lost, a third
// executed unasked.
//
// A.2 left this branch alone on the reasoning that the substitution "is visible and consented to".
// That reasoning does not survive the frame. Enter is the SEND key; nobody types `/changelog`
// intending `/channels`, nothing on screen says the text is about to be replaced rather than run,
// and the trailing space that follows silently captures the next line as an argument.
//
// The deeper reason to run the typed token: the menu's entry list is not the registry. Every one of
// the twelve names in the Gate re-run — `/changelog`, `/offload`, `/remote` and the nine hosted
// compatibility commands — is absent from the list but ANSWERS when it reaches dispatch: three run,
// nine return an honest "needs hosted backend support" refusal. The only thing separating a command
// that refused honestly from one that was silently replaced was whether a lookalike happened to
// exist. Running what was typed hands every one of them to the layer that can answer.
//
// Suggestions are not removed — they are moved to the gestures that mean "I chose this": Tab, a
// 1-9 quick-pick, or Enter after moving the highlight.

export interface SlashNoMatchEnterInput {
  /** The composer's current text. */
  readonly typed: string;
  /** The highlighted suggestion, if the panel offered any. */
  readonly suggestion: SlashMenuCandidate | undefined;
  /** True when this came from Enter; false for Tab and 1-9, which are explicit picks. */
  readonly fromEnter: boolean;
  /** True once the user moved the highlight for the current query. */
  readonly navigated: boolean;
}

/**
 * What Enter (or Tab, or a quick-pick) means on the no-match panel. Same two outcomes as the menu
 * rule above, so both panels answer in one vocabulary.
 */
export function resolveSlashNoMatchEnter(input: SlashNoMatchEnterInput): SlashMenuEnterOutcome {
  const typed = input.typed.trim();
  // Nothing to suggest, or nothing typed to run: fall back to whichever is actually available.
  if (input.suggestion === undefined) {
    return { kind: "run", text: typed };
  }
  if (typed.length === 0) {
    return { kind: "complete", name: input.suggestion.name };
  }
  // An EXPLICIT pick applies the suggestion. A bare Enter runs what the operator typed.
  return !input.fromEnter || input.navigated
    ? { kind: "complete", name: input.suggestion.name }
    : { kind: "run", text: typed };
}

// ── The ARGUMENT picker ──────────────────────────────────────────────────────
// The value dropdown (`/effort <value>`, `/mode <value>`, `/model <id>`) opens with row 0 highlighted.
// Enter used to APPLY AND SUBMIT that row whatever the user had done, so `/eff` + Enter + Enter sent
// `/effort low`: a settings change nobody chose. An untouched Enter on an EMPTY value therefore runs the
// bare command (which reports the current setting), never row 0. Once the user has typed part of a value
// or moved the highlight, the highlighted value is their choice and Enter runs it; Tab fills it and waits.

export interface SlashArgEnterInput {
  /** The command owning the picker, e.g. `/effort`. */
  readonly command: string;
  /** What the user has typed after the command (may be empty). */
  readonly partial: string;
  /** The highlighted value. */
  readonly picked: string;
  /** Which key asked: Enter, Tab, or a 1-9 quick-pick digit. */
  readonly via: "enter" | "tab" | "digit";
  /** True once the user moved the highlight for the current value query. */
  readonly navigated: boolean;
  /** The value needs more after it (`/permissions revoke <id>`): choosing it fills instead of running. */
  readonly pickedTakesMore?: boolean;
  /**
   * The value widens what Omega may do or discards something (`/mode full-access`, `/trust reset`): from a
   * partial value Enter fills it first, and runs it once it is typed in full or chosen with the arrows.
   */
  readonly pickedFillFirst?: boolean;
  /**
   * The list is a suggestion, not the whole set (`/model` takes any id, alias or shorthand): Enter runs what
   * was typed, and only the arrows or Tab put a listed value in its place.
   */
  readonly openSet?: boolean;
}

export type SlashArgEnterOutcome =
  /** Submit `text` — the command with the value the user typed or chose. */
  | { readonly kind: "run"; readonly text: string }
  /** Put `text` in the composer and wait for the user to send it. */
  | { readonly kind: "fill"; readonly text: string };

/**
 * Tab fills the highlighted value and waits. Enter runs: the highlighted value once the user has typed
 * part of it (the list only holds values that match what was typed, so the highlighted one is the match
 * the hint line names) or moved to it; on an untouched, empty value it runs the bare command, which
 * reports the current setting — never row 0 by default. A 1-9 quick-pick runs its row. Three cases fill
 * instead: a value that needs more after it (with a trailing space), and, from a partial value or a digit,
 * one that widens what Omega may do or discards something. In an open list (`/model`), un-navigated Enter runs
 * exactly what was typed.
 */
export function resolveSlashArgEnter(input: SlashArgEnterInput): SlashArgEnterOutcome {
  const chosen = `${input.command} ${input.picked}`;
  const fillChosen: SlashArgEnterOutcome = {
    kind: "fill",
    text: input.pickedTakesMore === true ? `${chosen} ` : chosen,
  };
  if (input.via === "tab" || (input.via === "digit" && input.pickedFillFirst === true)) {
    return fillChosen;
  }
  const partial = input.partial.trim();
  if (input.via === "enter" && !input.navigated) {
    if (partial.length === 0) {
      return { kind: "run", text: input.command };
    }
    if (input.openSet === true) {
      return { kind: "run", text: `${input.command} ${partial}` };
    }
    if (input.pickedFillFirst === true && !equalsCommand(partial, input.picked)) {
      return fillChosen;
    }
  }
  return input.pickedTakesMore === true ? fillChosen : { kind: "run", text: chosen };
}

/** What the hint line says Enter will do in the value picker (same rule as {@link resolveSlashArgEnter}). */
export function describeSlashArgEnter(input: Omit<SlashArgEnterInput, "via">): string {
  const outcome = resolveSlashArgEnter({ ...input, via: "enter" });
  return outcome.kind === "run" ? `⏎ run ${outcome.text}` : `⏎ fill ${outcome.text.trim()}`;
}
